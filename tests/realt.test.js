'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { parseRealtCsvContent } = require('../src/main/parsers');
const { runComparison } = require('../src/main/compare');
const { ERROR_TYPES } = require('../src/main/schema');

function csvRow(values) {
    return values.map((value) => {
        const text = String(value ?? '');
        return /[,"\r\n]/u.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
    }).join(',');
}

function realtRow({ id = '4169963', contract = '8/1', address = 'г. Лида, ул. Киевская, 14',
    description = 'Дом • 1 уровень • 1962 г. • 76.5 м² • 6 соток', price = '114 000 ƃ' } = {}) {
    const row = Array(22).fill('');
    row[0] = `https://realt.by/grodno-region/sale-cottages/object/${id}/`;
    row[6] = id;
    row[7] = contract;
    row[10] = address;
    row[11] = description;
    row[12] = price;
    return row;
}

function realtCsv(...rows) {
    const headers = ['z-1 href', 'pl-0_5', 'pl-0_5 (2)', 'pl-0_5 (3)', 'items-center href',
        'items-center', 'font-semibold', 'flex', 'focus:outline-none href', 'focus:outline-none',
        'text-basic-900', 'font-semibold (2)', 'font-semibold (3)', 'focus:outline-none href (2)',
        'focus:outline-none (2)', 'whitespace-nowrap', 'whitespace-nowrap (2)', 'xxl:block',
        'focus:outline-none href (3)', 'flex (2)', 'focus:outline-none href (5)', 'flex (3)'];
    return [csvRow(headers), ...rows.map(csvRow)].join('\r\n');
}

function baseRecord(source, overrides = {}) {
    return {
        id: `${source}-1`,
        source,
        title: 'Дом',
        type: 'Дом',
        dealType: 'Продажа',
        city: 'Лида',
        address: 'ул. Киевская, 14',
        price: 114000,
        totalArea: 76.5,
        floors: 1,
        contractNumber: '8/1',
        status: 'active',
        ...overrides
    };
}

test('Realt CSV reads the stable ad ID, contract, address, price, and description fields', () => {
    const records = parseRealtCsvContent(realtCsv(realtRow(), realtRow()));

    assert.equal(records.length, 1);
    assert.equal(records[0].id, '4169963');
    assert.equal(records[0].source, 'realt');
    assert.equal(records[0].contractNumber, '8/1');
    assert.equal(records[0].contractKey, '8/1');
    assert.equal(records[0].address, 'г. Лида, ул. Киевская, 14');
    assert.equal(records[0].price, 114000);
    assert.equal(records[0].type, 'Дом');
    assert.equal(records[0].floors, 1);
    assert.equal(records[0].totalArea, 76.5);
    assert.equal(records[0].status, 'active');
});

test('Realt rejects conflicting duplicate rows for one stable ad ID', () => {
    assert.throws(
        () => parseRealtCsvContent(realtCsv(
            realtRow(),
            realtRow({ address: 'г. Лида, ул. Советская, 10', contract: '9/1' })
        )),
        /ID 4169963.*различающимися данными/u
    );
});

test('Realt records without stable IDs are not collapsed into one listing', () => {
    const report = runComparison({
        site: [],
        ilvo: [],
        kufar: [],
        bizlida: [],
        realt: [
            baseRecord('realt', { id: null, contractNumber: null, address: 'ул. Киевская, 14' }),
            baseRecord('realt', { id: null, contractNumber: null, address: 'ул. Советская, 10' })
        ],
        contracts: [],
        includeContractRegistry: false
    });

    assert.equal(report.stats.realtCount, 2);
    assert.equal(report.objects.length, 2);
});

test('Realt records match the other sources by contract and add presence and contract forms', () => {
    const [realt] = parseRealtCsvContent(realtCsv(realtRow()));
    const report = runComparison({
        site: [baseRecord('site')],
        ilvo: [],
        kufar: [],
        bizlida: [],
        realt: [realt],
        contracts: [],
        includeContractRegistry: false
    });

    assert.equal(report.objects.length, 1);
    assert.equal(report.objects[0].presence.realt, true);
    assert.equal(report.objects[0].matchedBy, 'contract');
    assert.equal(report.objects[0].contractForms.realt, '8/1');
    assert.equal(report.stats.realtCount, 1);
    assert.equal(report.categories.missingRealt, 0);
    assert.equal(report.errors.some((error) => error.type === ERROR_TYPES.CONTRACT_MISMATCH), false);
});

test('Realt property values participate in mismatch checks against ILVO', () => {
    const [realt] = parseRealtCsvContent(realtCsv(realtRow({ price: '125 000 ƃ' })));
    const report = runComparison({
        site: [baseRecord('site')],
        ilvo: [baseRecord('ilvo')],
        kufar: [],
        bizlida: [],
        realt: [realt],
        contracts: [],
        includeContractRegistry: false
    });
    const priceDiff = report.objects[0].fieldDiffs.find((diff) => diff.field === 'price');

    assert.equal(priceDiff.values.ilvo, 114000);
    assert.equal(priceDiff.values.realt, 125000);
    assert.equal(report.errors.some((error) => error.type === ERROR_TYPES.PRICE_MISMATCH), true);
});

test('unmatched Realt ads are warnings rather than confirmed missing objects', () => {
    const [realt] = parseRealtCsvContent(realtCsv(realtRow({
        id: '4170000',
        contract: '91/1',
        address: 'г. Лида, ул. Другая, 22'
    })));
    const report = runComparison({
        site: [baseRecord('site')],
        ilvo: [],
        kufar: [],
        bizlida: [],
        realt: [realt],
        contracts: [],
        includeContractRegistry: false
    });
    const realtOnly = report.objects.find((object) => object.presence.realt && !object.presence.site);

    assert.equal(realtOnly.status, 'unconfirmed');
    assert.equal(report.errors.some((error) => (
        error.target === realtOnly.objectNumber && error.type === ERROR_TYPES.MISSING_SITE
    )), false);
    assert.equal(report.errors.some((error) => (
        error.target === realtOnly.objectNumber && error.type === ERROR_TYPES.MATCH_UNCONFIRMED
    )), true);
});

test('Realt is excluded from coverage until its manual export has been imported', () => {
    const report = runComparison({
        site: [baseRecord('site')],
        ilvo: [],
        kufar: [],
        bizlida: [],
        contracts: [],
        includeContractRegistry: false
    });

    assert.equal(report.sourceKeys.includes('realt'), false);
    assert.equal(report.categories.missingRealt, 0);
});
