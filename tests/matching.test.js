'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const XLSX = require('xlsx');

const { parseSiteJsonContent, parseIlvoXlsx, parseKufarXml } = require('../src/main/parsers');
const { runComparison } = require('../src/main/compare');
const { ERROR_TYPES, normalizeAddressKey, normalizeDealType } = require('../src/main/schema');

function record(source, overrides = {}) {
    return {
        id: `${source}-1`,
        type: 'Дом',
        dealType: 'Продажа',
        city: 'Лида',
        address: 'ул. Октябрьская, 9',
        price: 100000,
        rooms: 3,
        totalArea: 120,
        livingArea: 70,
        kitchenArea: 15,
        floor: 1,
        floors: 2,
        contractNumber: '38/1',
        status: 'active',
        ...overrides
    };
}

function comparison(sourceOverrides = {}) {
    return runComparison({
        site: [record('site', sourceOverrides.site)],
        ilvo: [record('ilvo', sourceOverrides.ilvo)],
        kufar: [record('kufar', sourceOverrides.kufar)],
        contracts: [],
        includeContractRegistry: false
    });
}

test('website full archive imports active and sold objects with normalized fields and photos', () => {
    const records = parseSiteJsonContent(JSON.stringify([
        {
            id: 'obj-2',
            slug: 'active-listing',
            title: 'Квартира в Лиде',
            type: 'Квартира',
            dealType: 'Продажа',
            city: 'Лида',
            address: 'ул. Новая, 1',
            priceBYN: 118300,
            priceUSD: 38273,
            rooms: 4,
            areaTotal: 108.2,
            areaLiving: 80.4,
            areaKitchen: 10.5,
            floor: 2,
            floorsTotal: 2,
            cardDescription: 'Актуальное объявление',
            images: ['/images/objects/active-listing/photo-1.webp']
        },
        {
            id: 'obj-1',
            slug: 'sold-listing',
            title: 'Квартира на Тавлая',
            type: 'Квартира',
            city: 'Лида',
            address: 'ул. Тавлая, 35/1',
            priceBYN: 120000,
            priceUSD: 41500,
            areaTotal: 57.7,
            areaLiving: 30.8,
            areaKitchen: 8,
            floorsTotal: 5,
            contractNumber: 'Договор №1/1 от 01.07.2026',
            status: { type: 'sold', date: '2026-07-14' },
            images: ['/images/objects/sold-listing/photo-1.webp']
        }
    ]));

    assert.equal(records.length, 2);
    assert.equal(records[0].id, 'obj-2');
    assert.equal(records[0].price, 118300);
    assert.equal(records[0].totalArea, 108.2);
    assert.equal(records[0].status, 'active');
    assert.deepEqual(records[0].photos, ['https://germesgarant.by/images/objects/active-listing/photo-1.webp']);
    assert.equal(records[1].id, 'obj-1');
    assert.equal(records[1].status, 'sold');
    assert.equal(records[1].statusDate, '2026-07-14');
    assert.equal(records[1].contractKey, '1/1');
    assert.deepEqual(records[1].photos, ['https://germesgarant.by/images/objects/sold-listing/photo-1.webp']);

    const report = runComparison({
        site: [records[1]],
        ilvo: [record('ilvo', { contractNumber: '1/1' })],
        kufar: [],
        contracts: [],
        includeContractRegistry: false
    });
    assert.equal(report.objects[0].listingStatus, 'sold');
    assert.equal(report.errors.some((error) => error.target === report.objects[0].objectNumber), false);
});

test('normalizes only an explicit deal type and preserves missing data', () => {
    assert.equal(normalizeDealType('rent'), 'Аренда');
    assert.equal(normalizeDealType('Продажа'), 'Продажа');
    assert.equal(normalizeDealType('Аренда объекта'), 'Аренда');
    assert.equal(normalizeDealType('Продажа / объект'), 'Продажа');
    assert.equal(normalizeDealType(null), null);
    assert.equal(normalizeDealType(''), null);
});

test('ILVO does not infer deal type from description', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'germescontrol-'));
    const filePath = path.join(dir, 'ilvo.xlsx');
    const workbook = XLSX.utils.book_new();
    const sheet = XLSX.utils.json_to_sheet([
        {
            Описание: 'Продажа дома. Аренда соседнего помещения не рассматривается.',
            Город: 'Лида',
            Улица: 'Октябрьская',
            Дом: '9',
            Договор: '38/1',
            Цена: 100000
        }
    ]);
    XLSX.utils.book_append_sheet(workbook, sheet, 'Дом');
    XLSX.writeFile(workbook, filePath);

    const [withoutExplicitValue] = await parseIlvoXlsx(filePath);
    assert.equal(withoutExplicitValue.dealType, null);

    const explicitSheet = XLSX.utils.json_to_sheet([{
        'Тип сделки': 'Продажа',
        Описание: 'В описании может встречаться слово аренда, это не поле сделки.',
        Город: 'Лида',
        Улица: 'Октябрьская',
        Дом: '9',
        Договор: '38/1',
        Цена: 100000
    }]);
    const explicitWorkbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(explicitWorkbook, explicitSheet, 'Дом');
    const explicitPath = path.join(dir, 'ilvo-explicit.xlsx');
    XLSX.writeFile(explicitWorkbook, explicitPath);

    const [withExplicitValue] = await parseIlvoXlsx(explicitPath);
    assert.equal(withExplicitValue.dealType, 'Продажа');
    fs.rmSync(dir, { recursive: true, force: true });
});

test('ILVO reads areas, rooms, floor, and corpus from dedicated columns', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'germescontrol-'));
    const filePath = path.join(dir, 'ilvo-columns.xlsx');
    const workbook = XLSX.utils.book_new();
    const sheet = XLSX.utils.json_to_sheet([{
        Договор: '38/1',
        Город: 'Лида',
        Улица: 'Октябрьская',
        Дом: '16',
        'Детали адреса': '16',
        Корпус: '2',
        'Этаж/Всего': '3 из 9',
        'Площадь(о/ж/к)': '101.2 / 61,5 / 12 м²',
        'Комнат/Всего': '4 из 4',
        Описание: 'В описании ошибочно указано: 999 / 888 / 777 м² и 1-комнатная квартира.',
        Цена: '100 000'
    }]);
    XLSX.utils.book_append_sheet(workbook, sheet, 'Квартира');
    XLSX.writeFile(workbook, filePath);

    const [parsed] = await parseIlvoXlsx(filePath);
    assert.equal(parsed.totalArea, 101.2);
    assert.equal(parsed.livingArea, 61.5);
    assert.equal(parsed.kitchenArea, 12);
    assert.equal(parsed.rooms, 4);
    assert.equal(parsed.floor, 3);
    assert.equal(parsed.floors, 9);
    assert.equal(parsed.address, 'Октябрьская, 16, корпус 2');
    fs.rmSync(dir, { recursive: true, force: true });
});

test('ILVO does not infer areas or rooms from description when dedicated columns are empty', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'germescontrol-'));
    const filePath = path.join(dir, 'ilvo-empty-columns.xlsx');
    const workbook = XLSX.utils.book_new();
    const sheet = XLSX.utils.json_to_sheet([{
        Описание: 'Дом площадью 120 м2, 3-комнатный, жилая 70 м2, кухня 15 м2.',
        'Площадь(о/ж/к)': '-',
        'Комнат/Всего': '-'
    }]);
    XLSX.utils.book_append_sheet(workbook, sheet, 'Дом');
    XLSX.writeFile(workbook, filePath);

    const [parsed] = await parseIlvoXlsx(filePath);
    assert.equal(parsed.totalArea, null);
    assert.equal(parsed.livingArea, null);
    assert.equal(parsed.kitchenArea, null);
    assert.equal(parsed.rooms, null);
    fs.rmSync(dir, { recursive: true, force: true });
});

test('address matching treats compact and explicit corpus notation as equal', () => {
    const report = runComparison({
        site: [record('site', {
            contractNumber: null,
            address: 'Октябрьская, 16к2'
        })],
        ilvo: [record('ilvo', {
            contractNumber: null,
            address: 'Октябрьская, 16, корпус 2'
        })],
        kufar: [],
        contracts: [],
        includeContractRegistry: false
    });

    assert.equal(report.objects.length, 1);
    assert.equal(report.objects[0].matchedBy, 'address_price');
});

test('address comparison normalizes spacing around a corpus number', () => {
    const variants = [
        'ул. Фурманова, 60к2',
        'ул. Фурманова, 60 к2',
        'ул. Фурманова, 60 к 2',
        'ул. Фурманова, 60 корпус 2',
        'ул. Фурманова 60-2'
    ];
    const normalized = variants.map((address) => normalizeAddressKey('Лида', address));
    assert.equal(new Set(normalized).size, 1);

    const report = runComparison({
        site: [record('site', {
            contractNumber: null,
            address: variants[0]
        })],
        ilvo: [record('ilvo', {
            contractNumber: null,
            address: variants[1]
        })],
        kufar: [record('kufar', {
            contractNumber: null,
            address: variants[4]
        })],
        contracts: [],
        includeContractRegistry: false
    });

    assert.equal(report.objects.length, 1);
    assert.equal(report.objects[0].fieldDiffs.some((diff) => diff.field === 'address'), false);
    assert.equal(report.errors.some((error) => error.type === ERROR_TYPES.ADDRESS_MISMATCH), false);
});

test('Kufar keeps initials, house number, and corpus in the subject address', async () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
        <uedb><records><record>
            <unid>27e37ed3-1d58-4d43-9f6b-81d715a4f226</unid>
            <subject><![CDATA[Продажа квартиры в доме по ул. Л. Чайкиной]]></subject>
            <type>sell</type><price>103950</price><currency>BYN</currency>
            <category>1010</category><rooms>4</rooms><size>63.6</size>
            <re_contract>№59/1 от 10.08.2026</re_contract>
        </record><record>
            <unid>second</unid>
            <subject><![CDATA[3-к квартир по ул. Машерова,23 корп.1]]></subject>
            <type>sell</type><price>1</price><currency>BYN</currency><category>1010</category>
        </record></records></uedb>`;

    const records = await parseKufarXml(xml, true);
    assert.equal(records[0].address, 'ул. Л. Чайкиной');
    assert.equal(records[1].address, 'ул. Машерова,23 корп.1');
});

test('Kufar abbreviated street names do not create an address mismatch', async () => {
    const [kufar] = await parseKufarXml(`<uedb><records><record>
        <unid>27e37ed3-1d58-4d43-9f6b-81d715a4f226</unid>
        <subject><![CDATA[Продажа квартиры в доме по ул. Л. Чайкиной]]></subject>
        <type>sell</type><price>103950</price><currency>BYN</currency><category>1010</category>
        <rooms>4</rooms><size>63.6</size><re_contract>№59/1 от 10.08.2026</re_contract>
    </record></records></uedb>`, true);
    const report = runComparison({
        site: [record('site', {
            address: 'ул. Лизы Чайкиной, 4',
            contractNumber: '59/1',
            type: 'Квартира',
            rooms: 4,
            totalArea: 63.6,
            livingArea: 28.5,
            kitchenArea: 12.2,
            price: 103950
        })],
        ilvo: [],
        kufar: [kufar],
        contracts: [],
        includeContractRegistry: false
    });

    assert.equal(report.objects.length, 1);
    assert.equal(report.objects[0].fieldDiffs.some((diff) => diff.field === 'address'), false);
});

test('missing deal type is not reported as a mismatch', () => {
    const report = comparison({
        ilvo: { dealType: null, description: 'Аренда упомянута в примечании' }
    });
    assert.equal(report.objects.length, 1);
    assert.equal(report.objects[0].fieldDiffs.some((diff) => diff.field === 'dealType'), false);
    assert.equal(report.errors.some((error) => error.type === ERROR_TYPES.DEAL_TYPE_MISMATCH), false);
});

test('object titles start with an uppercase letter', () => {
    const report = comparison();
    assert.match(report.objects[0].title, /^Дом(?:\s|$)/);
});

test('explicitly different deal types produce a dedicated mismatch', () => {
    const report = comparison({ ilvo: { dealType: 'Аренда' } });
    assert.equal(report.objects.length, 1);
    assert.equal(report.errors.some((error) => error.type === ERROR_TYPES.DEAL_TYPE_MISMATCH), true);
    assert.deepEqual(
        report.objects[0].fieldDiffs.find((diff) => diff.field === 'dealType').values,
        { site: 'Продажа', ilvo: 'Аренда', kufar: 'Продажа' }
    );
});

test('conflicting strong attributes prevent descriptor false positives', () => {
    const report = runComparison({
        site: [record('site', {
            contractNumber: null,
            address: 'ул. Немига, 44',
            rooms: 2,
            totalArea: 144.1,
            price: 438285
        })],
        ilvo: [record('ilvo', {
            contractNumber: null,
            address: 'ул. Кальварийская, 3',
            rooms: 3,
            totalArea: 143.2,
            price: 440616
        })],
        kufar: [],
        contracts: [],
        includeContractRegistry: false
    });
    assert.equal(report.objects.length, 2);
});

test('conflicting specific addresses block descriptor-only matches', () => {
    const report = runComparison({
        site: [record('site', {
            source: 'site', id: 'site-october', contractNumber: null,
            address: 'ул. Октябрьская, 9'
        })],
        ilvo: [record('ilvo', {
            source: 'ilvo', id: 'ilvo-soviet', contractNumber: null,
            address: 'ул. Советская, 9'
        })],
        kufar: [],
        contracts: [],
        includeContractRegistry: false
    });

    assert.equal(report.objects.length, 2);
});

test('equal best candidates remain unconfirmed instead of choosing the first group', () => {
    const sharedAddress = 'ул. Октябрьская, 9';
    const report = runComparison({
        site: [
            record('site', { source: 'site', id: 'site-one', contractNumber: '1/1', address: sharedAddress }),
            record('site', { source: 'site', id: 'site-two', contractNumber: '2/1', address: sharedAddress })
        ],
        ilvo: [record('ilvo', { source: 'ilvo', id: 'ilvo-unknown', contractNumber: null, address: sharedAddress })],
        kufar: [],
        contracts: [],
        includeContractRegistry: false
    });

    assert.equal(report.objects.length, 3);
    assert.equal(report.categories.unconfirmed, 3);
    assert.equal(report.categories.missingIlvo, 0);
    assert.equal(report.categories.missingSite, 0);
    assert.equal(report.categories.missingKufar, 3);
    assert.equal(report.errors.filter((error) => error.type === ERROR_TYPES.MATCH_UNCONFIRMED).length, 3);
    assert.equal(report.errors.some((error) => error.type === ERROR_TYPES.CONTRACT_MISMATCH), false);
});

test('street-only address is not an identity when contract and descriptors are absent', () => {
    const report = runComparison({
        site: [record('site', {
            source: 'site', id: 'site-street-only', contractNumber: null,
            address: 'ул. Октябрьская', price: null, type: null, rooms: null, totalArea: null
        })],
        ilvo: [record('ilvo', {
            source: 'ilvo', id: 'ilvo-street-only', contractNumber: null,
            address: 'ул. Октябрьская', price: null, type: null, rooms: null, totalArea: null
        })],
        kufar: [],
        contracts: [],
        includeContractRegistry: false
    });

    assert.equal(report.objects.length, 2);
});

test('matching contracts still group records with conflicting specific addresses', () => {
    const report = comparison({
        site: { address: 'ул. Октябрьская, 9' },
        ilvo: { address: 'ул. Советская, 10' }
    });

    assert.equal(report.objects.length, 1);
    assert.equal(report.objects[0].fieldDiffs.some((diff) => diff.field === 'address'), true);
});

const ADDRESS = 'ул. Октябрьская, 9';
const run = (site, ilvo) => runComparison({
    site: site.map((o) => record('site', { source: 'site', ...o })),
    ilvo: ilvo.map((o) => record('ilvo', { source: 'ilvo', ...o })),
    kufar: [], contracts: [], includeContractRegistry: false
});

test('two equal records of one source do not take a group by row order', () => {
    const ilvo = [
        { id: 'x', contractNumber: null, address: ADDRESS },
        { id: 'y', contractNumber: null, address: `${ADDRESS}, пос. Первомайский` }
    ];
    for (const rows of [ilvo, [...ilvo].reverse()]) {
        const report = run([{ id: 'a', address: ADDRESS }], rows);
        assert.equal(report.objects.length, 3);
        assert.equal(report.categories.unconfirmed, 3);
    }
});

test('a contract match claims its object before an address-only row', () => {
    const report = run([{ id: 'a', address: ADDRESS }], [
        { id: 'x', contractNumber: null, address: `${ADDRESS}, пос. Первомайский` },
        { id: 'y', address: ADDRESS }
    ]);
    const matched = report.objects.find((o) => o.presence.site && o.presence.ilvo);
    assert.equal(matched.contractForms.ilvo, '38/1');
});

test('a street without house number still matches with equal area and rooms', () => {
    const street = { contractNumber: null, address: 'ул. Октябрьская' };
    assert.equal(run([street], [street]).objects.length, 1);
});

test('repeated Realt ads with one contract keep the object confirmed as present', () => {
    const ad = (id) => record('realt', { source: 'realt', id, address: ADDRESS });
    const report = runComparison({
        site: [record('site', { source: 'site', address: ADDRESS })],
        ilvo: [], kufar: [], realt: [ad('2'), ad('1')],
        contracts: [], includeContractRegistry: false
    });
    assert.equal(report.objects.find((o) => o.presence.site).presence.realt, true);
    assert.equal(report.categories.missingRealt, 0);
});

test('a contract missing from one matched source is reported', () => {
    const report = comparison({ ilvo: { contractNumber: null } });
    assert.equal(report.objects.length, 1);
    assert.equal(report.errors.some((error) => error.type === ERROR_TYPES.CONTRACT_MISMATCH), true);
});

test('different house numbers are not merged through compact substring matching', () => {
    const report = runComparison({
        site: [record('site', { contractNumber: null, address: 'ул. Октябрьская, 1', totalArea: 80 })],
        ilvo: [record('ilvo', { contractNumber: null, address: 'ул. Октябрьская, 10', price: 105000 })],
        kufar: [],
        contracts: [],
        includeContractRegistry: false
    });
    assert.equal(report.objects.length, 2);
});

test('inactive ILVO records do not create missing active listing errors', () => {
    const report = runComparison({
        site: [record('site', { contractNumber: '38/1' })],
        ilvo: [record('ilvo', { contractNumber: '38/1', status: 'inactive' })],
        kufar: [],
        contracts: [],
        includeContractRegistry: false
    });

    assert.equal(report.objects.length, 1);
    assert.equal(report.objects[0].listingStatus, 'inactive');
    assert.equal(report.objects[0].status, 'ok');
    assert.equal(report.stats.activeCount, 0);
    assert.equal(report.stats.inactiveCount, 1);
    assert.equal(report.categories.missingKufar, 0);
    assert.equal(report.errors.some((error) => error.type === ERROR_TYPES.MISSING_KUFAR), false);
});

test('sold website objects do not create comparison or contract errors', () => {
    const report = runComparison({
        site: [record('site', {
            status: 'sold',
            livingArea: 72,
            contractNumber: '38/1'
        })],
        ilvo: [record('ilvo', {
            livingArea: 70,
            contractNumber: '38-1'
        })],
        kufar: [],
        contracts: [],
        includeContractRegistry: false
    });

    assert.equal(report.objects.length, 1);
    assert.equal(report.objects[0].listingStatus, 'sold');
    assert.equal(report.objects[0].status, 'ok');
    assert.equal(report.objects[0].fieldDiffs.length, 0);
    assert.equal(report.errors.some((error) => error.target === report.objects[0].objectNumber), false);
    assert.equal(report.stats.problemsCount, 0);
});
