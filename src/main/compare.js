'use strict';

const dayjs = require('dayjs');
const { compatiblePropertyType, additionalEvidence } = require('./bizlida');
const { refreshBizlidaRecord, refreshKufarRecord } = require('./parsers');
const {
    OBJECT_FIELDS,
    ERROR_TYPES,
    ERROR_SEVERITY,
    extractContractKey,
    extractContractDate,
    normalizeAddressKey,
    cleanLocationText,
    normalizeDealType
} = require('./schema');

const COMPARABLE_FIELDS = OBJECT_FIELDS.filter((f) => f.compare && f.key !== 'contractNumber');
const REPORT_MATCHING_VERSION = 18;

function tokenSet(s) {
    return new Set(String(s || '').split(/\s+/).filter(Boolean));
}

// Один набор токенов полностью «покрывается» другим — считаем, что это
// просто более короткая/более полная запись одного и того же адреса,
// а не расхождение (это типичная ситуация: сайт хранит адрес целиком,
// а ILVO — только улицу и номер дома).
function isSubsetMatch(a, b) {
    if (a.size === 0 || b.size === 0) return false;
    const [small, big] = a.size <= b.size ? [a, b] : [b, a];
    for (const t of small) {
        if (!big.has(t)) return false;
    }
    return true;
}

function isFuzzyAddressSubsetMatch(a, b) {
    if (a.size === 0 || b.size === 0) return false;
    const [small, big] = a.size <= b.size ? [a, b] : [b, a];
    for (const token of small) {
        if ([...big].some((candidate) => candidate === token
            || (token.length === 1 && /^[a-zа-яё]$/iu.test(token) && candidate.startsWith(token)))) {
            continue;
        }
        return false;
    }
    return true;
}

function hasAddressNumber(value) {
    return /\d/.test(String(value || ''));
}

function compactContains(a, b) {
    const compactA = a.replace(/\s+/g, '');
    const compactB = b.replace(/\s+/g, '');
    if (!compactA || !compactB) return false;

    const shorter = compactA.length <= compactB.length ? compactA : compactB;
    const longer = compactA.length <= compactB.length ? compactB : compactA;
    const index = longer.indexOf(shorter);
    if (index < 0) return false;

    // Не допускаем «дом 1» внутри «дом 10» и аналогичные совпадения.
    const word = /[0-9A-Za-zА-Яа-яЁё]/u;
    const before = index === 0 || !word.test(longer[index - 1]);
    const afterIndex = index + shorter.length;
    const after = afterIndex === longer.length || !word.test(longer[afterIndex]);
    return before && after;
}

function addressHouseParts(address) {
    const normalized = cleanLocationText(address);
    const match = normalized.match(/(?:^|\s)(\d+[a-zа-яё]?)(?:\s+к\s*(\d+[a-zа-яё]?))?$/iu);
    if (!match) return null;
    const street = normalized.slice(0, match.index).trim();
    if (!street) return null;
    return { street, house: match[1], corpus: match[2] || null };
}

function hasConflictingHouseNumbering(addressA, addressB) {
    const partsA = addressHouseParts(addressA);
    const partsB = addressHouseParts(addressB);
    if (!partsA || !partsB) return false;

    const streetTokensA = tokenSet(partsA.street);
    const streetTokensB = tokenSet(partsB.street);
    if (!isFuzzyAddressSubsetMatch(streetTokensA, streetTokensB)) return false;

    // Номер дома и корпус — часть идентичности адреса. Пропуск корпуса
    // не должен превращать «60» в «60 корпус 2».
    return partsA.house !== partsB.house || partsA.corpus !== partsB.corpus;
}

function fieldsDiffer(a, b, field) {
    // Отсутствующее поле не является расхождением: его нельзя сравнивать
    // с фактическим значением и нельзя выдавать догадку за ошибку.
    if (!hasRecordValue(a) || !hasRecordValue(b)) return false;
    if (field.numeric) {
        const na = Number(a), nb = Number(b);
        if (!Number.isFinite(na) || !Number.isFinite(nb)) return false;
        // допускаем небольшую погрешность округления (0.5%)
        const tolerance = Math.max(1, Math.abs(na) * 0.005);
        return Math.abs(na - nb) > tolerance;
    }
    if (field.key === 'dealType') {
        return normalizeDealType(a) !== normalizeDealType(b);
    }
    if (field.key === 'address') {
        // Сначала используем тот же канонический ключ, который участвует
        // в сопоставлении записей. Поэтому варианты корпуса «60к2»,
        // «60 к2», «60 к 2» и «60 корпус 2» не считаются расхождением.
        const addressKeyA = normalizeAddressKey(null, a);
        const addressKeyB = normalizeAddressKey(null, b);
        if (addressKeyA && addressKeyA === addressKeyB) return false;
        // Не позволяем короткой записи «дом 6» скрыть иной корпус
        // или отличающийся номер дома при последующем subset-сравнении.
        if (hasConflictingHouseNumbering(a, b)) return true;

        const ca = cleanLocationText(a);
        const cb = cleanLocationText(b);
        const ta = tokenSet(ca);
        const tb = tokenSet(cb);
        if (isFuzzyAddressSubsetMatch(ta, tb)) return false;
        // Тот же адрес, но с иным пробелом внутри номера дома/корпуса
        // (например, "16к2" против "16к 2") — сравниваем без пробелов вовсе.
        if (hasAddressNumber(ca) && hasAddressNumber(cb) && compactContains(ca, cb)) return false;
        return true;
    }
    return String(a).trim().toLowerCase() !== String(b).trim().toLowerCase();
}

const SRC_ORDER = ['site', 'ilvo', 'kufar', 'bizlida', 'realt'];
const SOURCE_LABELS = { site: 'Сайт', ilvo: 'ILVO', kufar: 'Kufar', bizlida: 'Bizlida', realt: 'Realt' };

function recordContractKey(record) {
    return extractContractKey(record && (
        record.contractNumber
        ?? record.number
        ?? record.contractKey
        ?? record.key
        ?? record.matchingContractKey
    ));
}

function recordContractNumber(record) {
    if (!record) return null;
    const value = record.contractNumber ?? record.number ?? record.contractKey ?? record.key;
    return hasRecordValue(value) ? String(value).trim() : null;
}

function contractSourceLabel(records) {
    return Object.entries(records)
        .filter(([, value]) => hasRecordValue(value))
        .map(([source]) => SOURCE_LABELS[source] || source)
        .join(' / ');
}

function contractFormsDescription(records) {
    return Object.entries(records)
        .filter(([, value]) => hasRecordValue(value))
        .map(([source, value]) => {
            const label = SOURCE_LABELS[source] || source;
            return `${label}: ${value}`;
        })
        .join('; ');
}

function contractSeparator(value) {
    const normalizedKey = extractContractKey(value);
    if (!normalizedKey || !normalizedKey.includes('/')) return null;

    // Проверяем только разделитель составного номера, а не префикс,
    // пробелы или дату после номера договора. Дата не попадёт сюда:
    // если в строке нет номера договора, normalizedKey будет null.
    const match = String(value).match(/\d+\s*([/-])\s*[0-9A-Za-zА-Яа-яЁё]+/u);
    return match ? match[1] : null;
}

function normalizedComparableText(value) {
    return String(value || '')
        .normalize('NFKC')
        .toLowerCase()
        .replace(/ё/g, 'е')
        .replace(/[^0-9a-zа-я]+/giu, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function recordAddressKey(record) {
    if (!record) return null;
    return normalizeAddressKey(record.city, record.address) || record.addressKey || null;
}

function recordPrice(record) {
    if (!record) return null;
    const price = Number(record.price);
    if (Number.isFinite(price) && price > 0) return { value: price, currency: 'BYN' };
    const priceUsd = Number(record.priceUsd);
    if (Number.isFinite(priceUsd) && priceUsd > 0) return { value: priceUsd, currency: 'USD' };
    return null;
}

function hasRecordValue(value) {
    return value !== null
        && value !== undefined
        && value !== ''
        && !(typeof value === 'string' && ['-', '—'].includes(value.trim()));
}

function listingStatusPriority(status) {
    return { active: 0, inactive: 1, sold: 2 }[status] || 0;
}

function isSoldSiteRecord(record) {
    return record && (
        record.status === 'sold'
        || (record.status && typeof record.status === 'object' && record.status.type === 'sold')
    );
}

/**
 * Свернуть повторные строки внутри одного источника до сопоставления
 * источников между собой. В выгрузках ILVO один объект может встречаться
 * несколько раз с тем же договором (например, одна строка с датой, другая
 * без даты). Такие строки не должны превращаться в разные объекты.
 */
function collapseSourceDuplicates(records) {
    const result = [];
    const byIdentity = new Map();

    for (const record of records || []) {
        const contractKey = recordContractKey(record);
        const addressKey = recordAddressKey(record);
        // Адрес — запасной ключ только для записей без договора. Адреса
        // с улицей без номера не объединяем: на одной улице могут быть
        // разные объекты.
        const addressHasNumber = addressKey && /\d/.test(addressKey);
        // Объявления Bizlida/Realt различаются только по своему ID; без него
        // записи не сворачиваем.
        const identity = ['bizlida', 'realt'].includes(record.source)
            ? (record.id ? `listing:${record.id}` : null)
            : contractKey
            ? `contract:${contractKey}`
            : (addressHasNumber ? `address:${addressKey}` : null);
        const existingIndex = identity ? byIdentity.get(identity) : undefined;

        if (existingIndex === undefined) {
            const copy = { ...record, _sourceIds: record.id ? [record.id] : [] };
            result.push(copy);
            if (identity) byIdentity.set(identity, result.length - 1);
            continue;
        }

        const existing = result[existingIndex];
        for (const key of OBJECT_FIELDS.map((field) => field.key)) {
            const current = existing[key];
            const incoming = record[key];
            if (!hasRecordValue(current) && hasRecordValue(incoming)) {
                existing[key] = incoming;
            } else if (key === 'title' && String(incoming || '').length > String(current || '').length) {
                existing[key] = incoming;
            } else if (key === 'description' && String(incoming || '').length > String(current || '').length) {
                existing[key] = incoming;
            } else if (key === 'status' && listingStatusPriority(incoming) > listingStatusPriority(current)) {
                existing[key] = incoming;
            }
        }
        if (!hasRecordValue(existing.statusDate) && hasRecordValue(record.statusDate)) {
            existing.statusDate = record.statusDate;
        }
        if (record.id && !existing._sourceIds.includes(record.id)) {
            existing._sourceIds.push(record.id);
        }
    }

    return result;
}

function formatObjectTitle(record) {
    const rawType = String(record.type || '').trim();
    const type = rawType.toLowerCase();
    const rooms = Number(record.rooms);
    let propertyName = rawType || 'Объект недвижимости';

    if (type.includes('квартир')) {
        propertyName = Number.isFinite(rooms) && rooms > 0
            ? `${rooms}-комнатная квартира`
            : 'квартира';
    } else if (type.includes('коммер')) {
        propertyName = 'коммерческая недвижимость';
    } else if (type.includes('участ')) {
        propertyName = 'земельный участок';
    } else if (type.includes('дом') || type.includes('дач')) {
        propertyName = type.includes('дач') ? 'дача' : 'дом';
    } else if (type) {
        propertyName = rawType.charAt(0).toLowerCase() + rawType.slice(1);
    }

    const city = String(record.city || '').trim();
    let cityPhrase = '';
    if (city) {
        cityPhrase = /^(г\.?|город)\s/i.test(city) || /(район|область)$/i.test(city)
            ? `в ${city}`
            : `в г. ${city}`;
    }

    const rawAddress = String(record.address || '').trim().replace(/\s+/g, ' ');
    let addressPhrase = '';
    if (rawAddress) {
        const streetMatch = rawAddress.match(/^(?:ул(?:\.|\s)|улица\s)\s*(.+)$/i);
        const avenueMatch = rawAddress.match(/^(?:пр(?:\.|\s)|пр-т(?:\.|\s)|проспект\s)\s*(.+)$/i);
        if (streetMatch) addressPhrase = `на улице ${streetMatch[1]}`;
        else if (avenueMatch) addressPhrase = `на проспекте ${avenueMatch[1]}`;
        else addressPhrase = `по адресу ${rawAddress}`;
    }

    const title = [propertyName, cityPhrase, addressPhrase].filter(Boolean).join(' ')
        || record.title
        || 'Объект недвижимости';
    return title.charAt(0).toLocaleUpperCase('ru-RU') + title.slice(1);
}

function pricesMatch(a, b) {
    const priceA = recordPrice(a);
    const priceB = recordPrice(b);
    if (!priceA || !priceB || priceA.currency !== priceB.currency) return false;
    const tolerance = Math.max(1, Math.max(priceA.value, priceB.value) * 0.01);
    return Math.abs(priceA.value - priceB.value) <= tolerance;
}

function numericValuesMatch(a, b, tolerance = 0.01) {
    if (a === null || a === undefined || b === null || b === undefined) return false;
    const na = Number(a);
    const nb = Number(b);
    if (!Number.isFinite(na) || !Number.isFinite(nb)) return false;
    return Math.abs(na - nb) <= Math.max(0.5, Math.max(Math.abs(na), Math.abs(nb)) * tolerance);
}

/**
 * В некоторых выгрузках нет договора и отдельного адреса, но остаются
 * цена и базовые характеристики из колонки «Объект»/«Описание». Это
 * достаточно только как консервативный третий вариант: цена должна
 * совпасть вместе минимум с двумя характеристиками, а не сама по себе.
 */
function descriptorMatches(a, b) {
    if (!pricesMatch(a, b)) return false;
    const attributes = [
        {
            available: hasRecordValue(a.type) && hasRecordValue(b.type),
            matches: normalizedComparableText(a.type) === normalizedComparableText(b.type)
        },
        {
            available: hasRecordValue(a.rooms) && hasRecordValue(b.rooms),
            matches: numericValuesMatch(a.rooms, b.rooms, 0)
        },
        {
            available: hasRecordValue(a.totalArea) && hasRecordValue(b.totalArea),
            matches: numericValuesMatch(a.totalArea, b.totalArea, 0.01)
        }
    ];
    // Резервное сопоставление нельзя использовать, если хотя бы один
    // заполненный сильный признак противоречит другому источнику. Иначе
    // два объекта с одной ценой и похожей площадью склеиваются в один.
    if (attributes.some((attribute) => attribute.available && !attribute.matches)) return false;
    const propertyChecks = attributes.filter((attribute) => attribute.available && attribute.matches);
    // Город может быть районом в одном источнике и населённым пунктом в
    // другом, а тип сделки не идентифицирует саму недвижимость. Поэтому
    // они не считаются сильными признаками для объединения.
    return propertyChecks.length >= 2;
}

function addressMatches(a, b) {
    const bizlidaPair = a?.source === 'bizlida' || b?.source === 'bizlida';
    const addressA = recordAddressKey(bizlidaPair ? bizlidaAddressRecord(a) : a);
    const addressB = recordAddressKey(bizlidaPair ? bizlidaAddressRecord(b) : b);
    if (!addressA || !addressB) return false;
    if (addressA === addressB) return true;
    if (hasConflictingHouseNumbering(addressA, addressB)) return false;

    const tokensA = tokenSet(addressA);
    const tokensB = tokenSet(addressB);
    if (isFuzzyAddressSubsetMatch(tokensA, tokensB)) return true;

    // Учитываем варианты вроде «16к2» и «16к 2», а также короткую
    // запись улицы относительно полного адреса.
    const compactA = addressA.replace(/\s+/g, '');
    const compactB = addressB.replace(/\s+/g, '');
    return hasAddressNumber(addressA)
        && hasAddressNumber(addressB)
        && compactContains(addressA, addressB);
}

function bizlidaAddressRecord(record) {
    if (!record) return record;
    return { ...record, address: String(record.address || '')
        .replace(/(\d+)\s*\/\s*(\d+)/gu, '$1 корпус $2')
        // «на улице Аэродромной» и «ул. Аэродромная» — один адрес.
        .replace(/([А-Яа-яЁё]+)(?:ая|ой)(?=$|[\s,.])/gu, '$1ая') };
}

function bizlidaCityMatches(rec, existing) {
    if (!rec.city) return true;
    const city = cleanLocationText(rec.city);
    const fullLocation = cleanLocationText(`${existing.city || ''} ${existing.address || ''} ${existing.title || ''}`);
    return isSubsetMatch(tokenSet(city), tokenSet(fullLocation));
}

function hasSpecificHouseAddress(record) {
    // Число в названии улицы («7 Ноября») само по себе не является домом.
    const address = cleanLocationText(bizlidaAddressRecord(record)?.address);
    return /[a-zа-яё]\s+\d+[a-zа-яё]?(?:\s|$)/iu.test(address);
}

function conflictingBizlidaCharacteristics(a, b) {
    for (const key of ['type', 'dealType', 'rooms', 'totalArea', 'livingArea', 'kitchenArea', 'floor', 'floors']) {
        if (!hasRecordValue(a[key]) || !hasRecordValue(b[key])) continue;
        if (['type', 'dealType'].includes(key)) {
            if (key === 'type' ? !compatiblePropertyType(a, b)
                : normalizedComparableText(a[key]) !== normalizedComparableText(b[key])) return true;
        } else if (!numericValuesMatch(a[key], b[key], key.endsWith('Area') ? 0.01 : 0)) {
            return true;
        }
    }
    return additionalEvidence(a, b).conflicts.some((key) => key !== 'snb');
}

// Улица без номера дома сама объект не определяет: нужна совпадающая
// площадь и ещё комнаты или цена, без противоречий в типе и комнатах.
function partialAddressEvidence(a, b) {
    if (!compatiblePropertyType(a, b)) return false;
    if (hasRecordValue(a.rooms) && hasRecordValue(b.rooms) && !numericValuesMatch(a.rooms, b.rooms, 0)) return false;
    return numericValuesMatch(a.totalArea, b.totalArea)
        && (numericValuesMatch(a.rooms, b.rooms, 0) || pricesMatch(a, b));
}

// Два точных, но разных адреса запрещают связь по одним характеристикам.
// Окончания улиц («Аэродромной»/«Аэродромная») расхождением не считаются.
function hasAddressConflict(group, rec) {
    if (!hasSpecificHouseAddress(rec)) return false;
    return Object.values(group.records).some((existing) => hasSpecificHouseAddress(existing)
        && !addressMatches(bizlidaAddressRecord(rec), bizlidaAddressRecord(existing)));
}

function bizlidaDescriptorEvidence(a, b, locationMatch, streetMatch) {
    if (!compatiblePropertyType(a, b)) return false;
    const evidence = additionalEvidence(a, b);
    if (evidence.conflicts.length) return false;
    const area = hasRecordValue(a.totalArea) && hasRecordValue(b.totalArea)
        && numericValuesMatch(a.totalArea, b.totalArea);
    const rooms = hasRecordValue(a.rooms) && hasRecordValue(b.rooms)
        && numericValuesMatch(a.rooms, b.rooms, 0);
    const floors = hasRecordValue(a.floors) && hasRecordValue(b.floors)
        && numericValuesMatch(a.floors, b.floors, 0);
    if (!pricesMatch(a, b)) {
        // Price is not identity. Permit a stale price only with independent,
        // corroborated property evidence, never with a town/type alone.
        const specificDetails = evidence.matches.filter((key) => ['year', 'plot', 'distance', 'snb'].includes(key));
        return locationMatch && ((area && specificDetails.length >= 2)
            || (streetMatch && area && rooms && floors));
    }
    if (locationMatch) {
        // Улица/деревня с подтверждающей характеристикой. Тип сам по себе
        // не считается характеристикой, год/участок/этажность — считаются.
        return (streetMatch && (rooms || floors)) || area || evidence.matches.length > 0;
    }
    // Без местоположения квартира с той же ценой и комнатами может быть
    // совершенно другой. Нужна площадь, СНБ либо несколько особых признаков.
    return (area && (rooms || (!!a.type && !!b.type)))
        || evidence.matches.includes('snb') && rooms
        || evidence.matches.includes('project') && rooms
        || evidence.matches.filter((key) => ['year', 'plot', 'distance'].includes(key)).length >= 2;
}

/**
 * Сопоставляет записи трёх источников между собой, чтобы понять,
 * что это один и тот же реальный объект. Реальные источники не
 * имеют общего технического ID. Нормализованный номер договора —
 * приоритетный ключ; нормализованный адрес — второй ключ, который
 * объединяет даже записи с разными номерами договора. Это позволяет
 * показать расхождение договора как проблему внутри одного объекта,
 * а не создать два разных объекта.
 */
function buildMatchGroups(bySource) {
    const groups = [];
    let groupSeq = 0;

    function findMatch(group, rec) {
        const recContractKey = recordContractKey(rec);
        let best = null;
        if (rec.source === 'bizlida') {
            const existingRecords = Object.values(group.records).filter(Boolean);
            const specificAddressMatch = hasSpecificHouseAddress(rec) && existingRecords.some((existing) => (
                hasSpecificHouseAddress(existing) && addressMatches(rec, existing)
            ));
            const contractMatch = existingRecords.some((existing) => {
                const key = recordContractKey(rec);
                return key && key === recordContractKey(existing);
            });
            // При неполном адресе проверяем ВСЮ группу, а не только удобную
            // пару: сведения сайта не должны скрывать противоречие с ILVO.
            // Явный договор — отдельное основание для связи, если адрес неполный.
            if (!specificAddressMatch && !contractMatch && existingRecords.some((existing) => (
                conflictingBizlidaCharacteristics(rec, existing)
            ))) return null;
        }

        for (const existing of Object.values(group.records)) {
            if (!existing) continue;
            const isBizlida = rec.source === 'bizlida' || existing.source === 'bizlida';
            if (isBizlida && rec.city && (existing.city || existing.address) && !bizlidaCityMatches(rec, existing)) continue;
            const existingContractKey = recordContractKey(existing);
            let contractMatch = !!(recContractKey && existingContractKey && recContractKey === existingContractKey);
            let addressMatch = addressMatches(rec, existing);
            const priceMatch = pricesMatch(rec, existing);
            const realtPair = rec.source === 'realt' || existing.source === 'realt';
            if (realtPair && !contractMatch
                && hasSpecificHouseAddress(rec) && hasSpecificHouseAddress(existing)
                && !addressMatch) continue;
            if (isBizlida && contractMatch) {
                // Для Bizlida договор служит запасным ключом, когда хотя бы
                // у одной стороны нет точного адреса с номером дома.
                contractMatch = !hasSpecificHouseAddress(rec) || !hasSpecificHouseAddress(existing);
            }
            // Улица без дома не идентифицирует объявление. Для Bizlida
            // требуем цену и ещё один параметр либо точный заголовок.
            const specificAddress = hasSpecificHouseAddress(rec) && hasSpecificHouseAddress(existing) && addressMatch;
            const locationMatch = addressMatch || !!(rec.city && bizlidaCityMatches(rec, existing));
            const descriptorEvidence = isBizlida
                ? bizlidaDescriptorEvidence(rec, existing, locationMatch, addressMatch)
                : descriptorMatches(rec, existing);
            const titleMatch = isBizlida && (specificAddress || descriptorEvidence)
                && normalizedComparableText(rec.title).length > 15
                && normalizedComparableText(rec.title) === normalizedComparableText(existing.title);
            if (isBizlida && addressMatch && !specificAddress) {
                // Город + цена + тип или улица + цена + тип недостаточны.
                // Требуем также комнаты/общую площадь без противоречий.
                addressMatch = descriptorEvidence;
            }
            if (!isBizlida && addressMatch && !specificAddress) {
                addressMatch = partialAddressEvidence(rec, existing);
            }
            // Явно разные улицы/номера нельзя склеивать только по цене.
            if (isBizlida && rec.address && existing.address && !addressMatches(rec, existing)) continue;
            const descriptorMatch = !contractMatch && !addressMatch && descriptorEvidence
                && !hasAddressConflict(group, rec);

            // Одинаковый договор объединяет записи даже при расхождении
            // адреса/цены: эти расхождения должны попасть внутрь одной
            // карточки и быть показаны пользователю как проблема.
            if (!contractMatch && !addressMatch && !descriptorMatch && !titleMatch) continue;

            const candidate = {
                contractMatch,
                addressMatch,
                priceMatch,
                descriptorMatch,
                titleMatch,
                score: (contractMatch ? 1000 : 0)
                    + (addressMatch ? 300 : 0)
                    + (descriptorMatch ? 180 : 0)
                    + (priceMatch ? 80 : 0)
                    + (titleMatch ? 400 : 0)
            };
            if (!best || candidate.score > best.score) best = candidate;
        }

        return best;
    }

    function addMatchEvidence(group, match) {
        if (match.contractMatch) group.evidence.add('contract');
        if (match.addressMatch) group.evidence.add('address');
        if (match.priceMatch) group.evidence.add('price');
        if (match.descriptorMatch) group.evidence.add('descriptor');
        if (match.titleMatch) group.evidence.add('title');
    }

    function groupBasis(group) {
        if (group.evidence.has('contract')) return 'contract';
        if (group.evidence.has('address') && group.evidence.has('price')) return 'address_price';
        if (group.evidence.has('address')) return 'address';
        if (group.evidence.has('title')) return 'title';
        if (group.evidence.has('descriptor')) return 'descriptor';
        return 'none';
    }

    function createGroup(src, rec) {
        const group = {
            key: `group-${groupSeq++}`,
            // У одиночной записи ещё нет основания объединения. Оно
            // появится только после присоединения записи другого источника.
            matchedBy: 'none',
            evidence: new Set(),
            uncertain: new Set(),
            records: { [src]: rec }
        };
        groups.push(group);
        return group;
    }

    // Записи одного источника распределяются одновременно, от сильных
    // оснований к слабым, чтобы результат не зависел от порядка строк.
    for (const src of SRC_ORDER) {
        let pending = [...(bySource[src] || [])];
        const contested = new Set();
        // Группы этого источника не участвуют, поэтому оценки кандидатов
        // не меняются между проходами и считаются один раз.
        const matches = new Map(pending.map((rec) => [rec, groups
            .filter((group) => !group.records[src])
            .map((group) => ({ group, match: findMatch(group, rec) }))
            .filter((candidate) => candidate.match)]));
        while (pending.length) {
            const options = pending.map((rec) => {
                const candidates = matches.get(rec).filter(({ group }) => !group.records[src]);
                const score = Math.max(0, ...candidates.map((candidate) => candidate.match.score));
                return { rec, score, top: candidates.filter((candidate) => candidate.match.score === score) };
            });
            const tier = Math.max(...options.map((option) => option.score));
            const done = new Set();
            const assignments = [];
            const ambiguous = [];

            for (const option of options) {
                if (!option.top.length) {
                    createGroup(src, option.rec);
                    done.add(option.rec);
                    continue;
                }
                if (option.score !== tier) continue;
                const [best] = option.top;
                const rivals = options.filter((other) => other.score === tier
                    && other.top.some((candidate) => candidate.group === best.group));
                // Повторные объявления с тем же договором не ставят под
                // сомнение сам объект: присоединяем одно, выбранное по ID.
                const sameContract = rivals.every((rival) => rival.top.length === 1
                    && rival.top[0].match.contractMatch);
                if (option.top.length > 1 || contested.has(best.group) || (rivals.length > 1 && !sameContract)) {
                    ambiguous.push(option);
                } else if (rivals.every((rival) => String(option.rec.id) <= String(rival.rec.id))) {
                    assignments.push({ rec: option.rec, ...best });
                }
            }

            for (const { rec, group, match } of assignments) {
                if (group.records[src]) continue;
                group.records[src] = rec;
                addMatchEvidence(group, match);
                group.matchedBy = groupBasis(group);
                done.add(rec);
            }
            for (const { rec, top } of ambiguous) {
                const own = createGroup(src, rec);
                for (const { group } of top) {
                    contested.add(group);
                    Object.keys(group.records).filter((key) => key !== src)
                        .forEach((key) => own.uncertain.add(key));
                    group.uncertain.add(src);
                }
                done.add(rec);
            }
            pending = pending.filter((rec) => !done.has(rec));
        }
    }

    return groups;
}

const MISMATCH_TYPE_BY_FIELD = {
    price: ERROR_TYPES.PRICE_MISMATCH,
    priceUsd: ERROR_TYPES.PRICE_MISMATCH,
    totalArea: ERROR_TYPES.AREA_MISMATCH,
    livingArea: ERROR_TYPES.AREA_MISMATCH,
    kitchenArea: ERROR_TYPES.AREA_MISMATCH,
    address: ERROR_TYPES.ADDRESS_MISMATCH,
    rooms: ERROR_TYPES.ROOMS_MISMATCH,
    type: ERROR_TYPES.TYPE_MISMATCH,
    dealType: ERROR_TYPES.DEAL_TYPE_MISMATCH,
    floor: ERROR_TYPES.FLOOR_MISMATCH,
    floors: ERROR_TYPES.FLOORS_MISMATCH
};

/**
 * Основной механизм сравнения. Принимает данные трёх источников и
 * реестр договоров, возвращает единый отчёт: presence-матрицу,
 * расхождения полей, список ошибок и агрегированную статистику.
 */
function runComparison({ site, ilvo, kufar, bizlida, realt, contracts = [], includeContractRegistry = true }, previousSnapshot) {
    const sourceKeys = ['site', 'ilvo', 'kufar'];
    if (bizlida !== undefined) sourceKeys.push('bizlida');
    if (realt !== undefined) sourceKeys.push('realt');
    const sources = {
        site: collapseSourceDuplicates(site),
        ilvo: collapseSourceDuplicates(ilvo),
        kufar: collapseSourceDuplicates((kufar || []).map(refreshKufarRecord)),
        bizlida: collapseSourceDuplicates((bizlida || []).map(refreshBizlidaRecord)),
        realt: collapseSourceDuplicates(realt || [])
    };
    const groups = buildMatchGroups(sources);

    const objects = [];
    const errors = [];
    const objectIdAliases = new Map();
    const now = dayjs().format('DD.MM.YYYY');
    let errorSeq = 1;
    let objSeq = 1;

    function pushError(type, description, target, source, targetType = 'object') {
        errors.push({
            id: `ERR-${String(errorSeq++).padStart(4, '0')}`,
            type,
            description,
            target,
            targetType,
            source,
            date: now,
            severity: ERROR_SEVERITY[type] || 'info',
            status: 'open'
        });
    }

    for (const group of groups) {
        const s = group.records.site || null;
        const i = group.records.ilvo || null;
        const k = group.records.kufar || null;
        const b = group.records.bizlida || null;
        const r = group.records.realt || null;
        const records = [s, i, k, b, r];
        const presence = Object.fromEntries(sourceKeys.map((key) => [key, !!group.records[key]]));
        // Статус sold на сайте определяет снятие объекта с продажи. Неактивную
        // запись ILVO также не следует считать активным пропуском на площадке.
        const soldRecord = isSoldSiteRecord(s) ? s : null;
        const inactiveRecord = !soldRecord && i?.status === 'inactive' ? i : null;
        const lifecycleRecords = [soldRecord, inactiveRecord].filter(Boolean);
        const listingStatus = soldRecord ? 'sold' : inactiveRecord ? 'inactive' : 'active';
        const listingStatusDate = lifecycleRecords.map((record) => record.statusDate).find(hasRecordValue) || null;
        const primary = s || i || k || b || r;
        const objectNumber = objSeq;
        const id = `MATCH-${String(objSeq++).padStart(4, '0')}`;
        const target = objectNumber;
        for (const record of records) {
            // Realt's unique ID identifies its own ad, not the shared object
            // key used by the imported contract registry.
            if (!record || record.source === 'realt') continue;
            for (const sourceId of [record.id, ...(record._sourceIds || [])]) {
                if (sourceId) objectIdAliases.set(sourceId, id);
            }
        }

        const fieldDiffs = [];
        const pairs = sourceKeys.flatMap((a, index) => sourceKeys.slice(index + 1)
            .map((b) => [a, b, group.records[a], group.records[b]]));

        // Проданный объект остаётся в реестре и статистике, но его данные
        // больше не проверяются: он уже не является активным объявлением.
        if (listingStatus !== 'sold') {
            for (const field of COMPARABLE_FIELDS) {
                const values = Object.fromEntries(sourceKeys.map((key) => [key, group.records[key]?.[field.key]]));
                let mismatch = false;
                // ILVO is the source of truth for prices. Do not compare the
                // website directly with Kufar: each external price must be
                // checked against the ILVO price instead.
                const comparisonPairs = ['price', 'priceUsd'].includes(field.key)
                    ? (i ? sourceKeys.filter((key) => key !== 'ilvo')
                        .map((key) => ['ilvo', key, i, group.records[key]]) : [])
                    : pairs;
                for (const [srcA, srcB, recA, recB] of comparisonPairs) {
                    if (recA && recB) {
                        const bizlidaAddress = field.key === 'address' && [srcA, srcB].includes('bizlida');
                        const valueA = bizlidaAddress ? bizlidaAddressRecord(recA).address : recA[field.key];
                        const valueB = bizlidaAddress ? bizlidaAddressRecord(recB).address : recB[field.key];
                        if (fieldsDiffer(valueA, valueB, field)) mismatch = true;
                    }
                }
                if (mismatch) {
                    fieldDiffs.push({ field: field.key, label: field.label, values, unit: field.unit || null });
                    const errType = MISMATCH_TYPE_BY_FIELD[field.key] || ERROR_TYPES.OTHER;
                    if (!errors.some((e) => e.type === errType && e.target === target)) {
                        pushError(errType, `${field.label}: значения расходятся между источниками`, target,
                            sourceKeys.filter((key) => presence[key]).map((key) => SOURCE_LABELS[key]).join(' / '));
                    }
                }
            }
        }

        // Договор объекта отсутствует.
        const contractRecords = [s, i, k, r].filter(Boolean);
        const contractNumber = contractRecords
            .map(recordContractKey)
            .find(Boolean) || null;
        const presentSourcesCount = Object.values(presence).filter(Boolean).length;
        const contractSourcesCount = contractRecords.length;
        if (listingStatus !== 'sold' && !contractNumber && contractSourcesCount > 0) {
            pushError(ERROR_TYPES.NO_CONTRACT, 'У объекта не указан номер договора', target,
                contractRecords.map((record) => SOURCE_LABELS[record.source]).join(' / '));
        }
        // Расхождение номера договора между источниками: номера не совпадают
        // либо номер указан только в части источников.
        const contractValues = contractRecords.map(recordContractKey).filter(Boolean);
        const uniqueContracts = new Set(contractValues);
        const hasMissingContractInGroup = contractSourcesCount > 1
            && contractValues.length > 0
            && contractValues.length < contractSourcesCount;
        if (listingStatus !== 'sold' && (uniqueContracts.size > 1 || hasMissingContractInGroup)) {
            const description = uniqueContracts.size > 1
                ? 'Номер договора отличается между источниками'
                : 'Номер договора указан не во всех источниках';
            pushError(
                ERROR_TYPES.CONTRACT_MISMATCH,
                description,
                target,
                contractSourceLabel({
                    site: recordContractNumber(s), ilvo: recordContractNumber(i),
                    kufar: recordContractNumber(k), realt: recordContractNumber(r)
                })
            );
        } else if (listingStatus !== 'sold' && uniqueContracts.size === 1) {
            const contractForms = {
                site: recordContractNumber(s), ilvo: recordContractNumber(i),
                kufar: recordContractNumber(k), realt: recordContractNumber(r)
            };
            const uniqueSeparators = new Set(Object.values(contractForms)
                .filter(hasRecordValue)
                .map(contractSeparator)
                .filter(Boolean));
            if (uniqueSeparators.size > 1) {
                fieldDiffs.push({
                    field: 'contractNumber',
                    label: 'Разделитель номера договора',
                    values: {
                        site: contractForms.site ?? undefined,
                        ilvo: contractForms.ilvo ?? undefined,
                        kufar: contractForms.kufar ?? undefined,
                        realt: contractForms.realt ?? undefined
                    },
                    unit: null
                });
                pushError(
                    ERROR_TYPES.CONTRACT_FORMAT_MISMATCH,
                    `Номер договора ${contractNumber} совпадает по смыслу, но использует разные разделители: "/" и "-". ${contractFormsDescription(contractForms)}`,
                    target,
                    contractSourceLabel(contractForms)
                );
            }
        }

        const unconfirmedBizlida = !!b && !s && !i && !k;
        const unconfirmedRealt = !!r && !s && !i && !k && !b;
        const unconfirmedListing = unconfirmedBizlida || unconfirmedRealt;
        // Источники, про отсутствие в которых нельзя утверждать уверенно.
        const unconfirmedSources = listingStatus === 'active'
            ? sourceKeys.filter((key) => !presence[key] && (unconfirmedListing || group.uncertain.has(key)))
            : [];
        if (listingStatus === 'active' && unconfirmedListing) {
            const sourceLabel = unconfirmedBizlida ? SOURCE_LABELS.bizlida : SOURCE_LABELS.realt;
            pushError(ERROR_TYPES.MATCH_UNCONFIRMED,
                `Объявление ${sourceLabel} загружено, но не удалось уверенно сопоставить его с объектом в других источниках. Это не подтверждает отсутствие объекта.`,
                target, sourceLabel);
        } else if (listingStatus === 'active') {
            if (unconfirmedSources.length) {
                const names = unconfirmedSources.map((key) => SOURCE_LABELS[key]).join(', ');
                pushError(ERROR_TYPES.MATCH_UNCONFIRMED,
                    `Есть несколько одинаково подходящих записей (${names}). Проверьте вручную: отсутствие объекта не подтверждено.`,
                    target, names);
            }
            for (const key of sourceKeys) {
                if (!presence[key] && !unconfirmedSources.includes(key)) pushError(ERROR_TYPES[`MISSING_${key.toUpperCase()}`],
                    `Объект есть в других источниках, но отсутствует в ${SOURCE_LABELS[key]}`, target,
                    sourceKeys.filter((source) => presence[source]).map((source) => SOURCE_LABELS[source]).join(' / '));
            }
        }

        const hasMissingSource = listingStatus === 'active' && presentSourcesCount < sourceKeys.length;
        let status = listingStatus === 'sold' ? 'ok' : (hasMissingSource ? 'missing' : 'ok');
        if (unconfirmedSources.length) status = 'unconfirmed';
        // Любая ошибка, относящаяся к этой карточке, должна отражаться
        // в её статусе, а не только расхождения полей из COMPARABLE_FIELDS.
        const hasObjectErrors = errors.some((error) => (
            error.targetType === 'object' && error.target === target && error.status === 'open'
        ));
        if (!hasMissingSource && (fieldDiffs.length > 0 || hasObjectErrors)) status = 'mismatch';

        const merged = {};
        for (const field of OBJECT_FIELDS) {
            // A source can contain the object while omitting individual
            // fields. Keep the source priority for conflicting values, but
            // fill gaps from the other records in the same matched group.
            merged[field.key] = records
                .map((record) => record && record[field.key])
                .find(hasRecordValue) ?? null;
        }
        merged.photos = [...new Set(records
            .flatMap((record) => Array.isArray(record?.photos) ? record.photos : []))];
        // В отчёте показываем единый нормализованный номер, а не
        // случайную исходную форму из одного из источников.
        merged.contractNumber = contractNumber;
        merged.contractForms = {
            site: recordContractNumber(s),
            ilvo: recordContractNumber(i),
            kufar: recordContractNumber(k),
            realt: recordContractNumber(r)
        };

        objects.push({
            ...merged,
            id,
            objectNumber,
            title: (b || r) && !s && !i && !k && !(b && r) ? (b || r).title : formatObjectTitle(merged),
            presence,
            unconfirmedSources,
            matchedBy: group.matchedBy,
            matchConfidence: group.matchedBy === 'contract' || group.matchedBy === 'address_price' ? 'strong' : (group.matchedBy === 'none' ? 'none' : 'review'),
            fieldDiffs,
            contractNumber,
            listingStatus,
            listingStatusDate,
            status
        });
    }

    const objectIds = new Set(objects.map((o) => o.id));

    // Реестр договоров: автоматически собирается из распознанных
    // номеров у объектов + (для демо-набора) дополнительные вручную
    // заданные записи, включая «сиротские» договоры без объекта.
    const derivedContracts = objects
        .filter((o) => o.contractNumber)
        .map((o) => {
            const sourceRecords = [
                sources.site.find((record) => recordContractKey(record) === o.contractNumber),
                sources.ilvo.find((record) => recordContractKey(record) === o.contractNumber),
                sources.kufar.find((record) => recordContractKey(record) === o.contractNumber)
            ].filter(Boolean);
            const date = sourceRecords
                .map((record) => record.contractDate || extractContractDate(record.contractNumber))
                .find(Boolean) || null;
            return { number: o.contractNumber, key: o.contractNumber, date, objectId: o.id };
        });

    const derivedObjectsByContract = new Map();
    for (const contract of derivedContracts) {
        if (!derivedObjectsByContract.has(contract.key)) derivedObjectsByContract.set(contract.key, []);
        derivedObjectsByContract.get(contract.key).push(contract.objectId);
    }

    const normalizedContracts = (includeContractRegistry ? contracts : []).map((contract) => {
        const key = recordContractKey(contract) || contract.key || null;
        let objectId = contract.objectId
            ? (objectIdAliases.get(contract.objectId) || (objectIds.has(contract.objectId) ? contract.objectId : null))
            : null;
        // Если импортированный реестр не содержит ID объекта, но договор
        // однозначно найден среди объединённых объектов, связываем запись
        // с ним и не создаём вторую строку в таблице. Это также покрывает
        // случай, когда договор ссылается на отсутствующую карточку сайта,
        // но его номер есть в ILVO или Kufar.
        const derivedObjectIds = key ? derivedObjectsByContract.get(key) || [] : [];
        if ((!objectId || !objectIds.has(objectId)) && derivedObjectIds.length === 1) {
            objectId = derivedObjectIds[0];
        }
        return { ...contract, number: key || contract.number, key, objectId };
    });

    const allContracts = [];
    const contractsByKey = new Map();
    const contractOccurrences = new Map();
    function addContract(contract) {
        const key = contract.key || recordContractKey(contract) || contract.number;
        if (!key) return;
        if (!contractOccurrences.has(key)) contractOccurrences.set(key, []);
        contractOccurrences.get(key).push(contract);
        const existing = contractsByKey.get(key);
        if (!existing) {
            contractsByKey.set(key, contract);
            allContracts.push(contract);
            return;
        }
        // Номер договора — единый ключ объекта. Сохраняем более полную
        // запись (дату и привязку), но не создаём вторую строку из-за
        // другого формата номера или отсутствующей ссылки на объект.
        if (!existing.date && contract.date) existing.date = contract.date;
        if (!existing.objectId && contract.objectId) existing.objectId = contract.objectId;
    }

    [...derivedContracts, ...normalizedContracts].forEach(addContract);

    // Проверки договоров.
    for (const [key, occurrences] of contractOccurrences.entries()) {
        const linkedObjectIds = new Set(occurrences.map((contract) => contract.objectId).filter(Boolean));
        const orphanOccurrences = occurrences.filter((contract) => !contract.objectId);
        // Повтор одной и той же строки реестра не является дублем. Дубль —
        // это один номер у нескольких объектов или несколько бесхозных
        // записей с одним номером.
        const isDuplicate = linkedObjectIds.size > 1
            || (linkedObjectIds.size === 0 && orphanOccurrences.length > 1);
        const number = occurrences[0].number || key;
        if (isDuplicate) {
            pushError(ERROR_TYPES.DUPLICATE_CONTRACT, `Номер договора ${number} используется у нескольких записей`, number, 'Договоры', 'contract');
        }
        const hasUnlinkedOccurrence = occurrences.some((c) => !c.objectId || !objectIds.has(c.objectId));
        if (hasUnlinkedOccurrence) {
            pushError(ERROR_TYPES.CONTRACT_NO_OBJECT, `Договор ${number} не привязан ни к одному объекту`, number, 'Договоры', 'contract');
        }
    }
    const duplicateContractKeys = new Set(
        [...contractOccurrences.entries()]
            .filter(([key, occurrences]) => {
                const linkedObjectIds = new Set(occurrences.map((contract) => contract.objectId).filter(Boolean));
                const orphanOccurrences = occurrences.filter((contract) => !contract.objectId);
                return linkedObjectIds.size > 1 || (linkedObjectIds.size === 0 && orphanOccurrences.length > 1);
            })
            .map(([key]) => key)
    );
    for (const contract of allContracts) {
        const key = contract.key || recordContractKey(contract) || contract.number;
        if (duplicateContractKeys.has(key)) contract.duplicate = true;
    }

    const total = objects.length;
    const activeObjects = objects.filter((o) => o.listingStatus === 'active');
    const soldObjects = objects.filter((o) => o.listingStatus === 'sold');
    const inactiveObjects = objects.filter((o) => o.listingStatus === 'inactive');
    const everywhere = activeObjects.filter((o) => sourceKeys.every((key) => o.presence[key])).length;
    const categories = { everywhere, unconfirmed: activeObjects.filter((o) => o.status === 'unconfirmed').length };
    for (const key of SRC_ORDER) {
        const suffix = key.charAt(0).toUpperCase() + key.slice(1);
        categories[`only${suffix}`] = activeObjects.filter((o) => o.presence[key]
            && sourceKeys.every((other) => other === key || !o.presence[other])).length;
        categories[`missing${suffix}`] = sourceKeys.includes(key)
            ? activeObjects.filter((o) => !o.unconfirmedSources.includes(key) && !o.presence[key]).length : 0;
    }

    const stats = {
        siteCount: sources.site.length,
        ilvoCount: sources.ilvo.length,
        kufarCount: sources.kufar.length,
        bizlidaCount: sources.bizlida.length,
        realtCount: sources.realt.length,
        totalUnique: total,
        matchPercent: activeObjects.length ? Math.round((everywhere / activeObjects.length) * 1000) / 10 : 0,
        problemsCount: objects.filter((o) => o.status !== 'ok').length,
        errorsCount: errors.length,
        criticalCount: errors.filter((e) => e.severity === 'critical').length,
        warningCount: errors.filter((e) => e.severity === 'warning').length,
        infoCount: errors.filter((e) => e.severity === 'info').length,
        activeCount: activeObjects.length,
        soldCount: soldObjects.length,
        inactiveCount: inactiveObjects.length,
        withContract: objects.filter((o) => !!o.contractNumber).length,
        withoutContract: objects.filter((o) => !o.contractNumber
            && (o.presence.site || o.presence.ilvo || o.presence.kufar || o.presence.realt)).length
    };

    let deltas = { site: 0, ilvo: 0, kufar: 0, bizlida: 0, realt: 0, problems: 0 };
    if (previousSnapshot && previousSnapshot.stats) {
        deltas = {
            site: stats.siteCount - previousSnapshot.stats.siteCount,
            ilvo: stats.ilvoCount - previousSnapshot.stats.ilvoCount,
            kufar: stats.kufarCount - previousSnapshot.stats.kufarCount,
            bizlida: stats.bizlidaCount - (previousSnapshot.stats.bizlidaCount || 0),
            realt: stats.realtCount - (previousSnapshot.stats.realtCount || 0),
            problems: stats.problemsCount - previousSnapshot.stats.problemsCount
        };
    }

    return {
        matchingVersion: REPORT_MATCHING_VERSION,
        sourceKeys,
        contractRegistrySource: includeContractRegistry ? 'demo' : 'objects',
        checkedAt: new Date().toISOString(),
        objects,
        errors,
        contracts: allContracts,
        categories,
        stats,
        deltas
    };
}

module.exports = { runComparison };
