'use strict';

const assert = require('node:assert/strict');
const Module = require('node:module');
const test = require('node:test');

test('the Realt file picker imports CSV and includes the saved source in checks', async () => {
    const handlers = {};
    const records = [{ id: '4169963', source: 'realt' }];
    const state = {
        sources: {
            site: { data: [], meta: { isDemo: true } },
            ilvo: { data: [], meta: { isDemo: true } },
            kufar: { data: [], meta: { isDemo: true } },
            bizlida: { data: [], meta: {} },
            realt: { data: [], meta: {} }
        },
        contracts: []
    };
    const calls = [];
    let selectedDialogOptions;
    let checkedInput;
    const store = {
        settings: { store: {} },
        getState: () => state,
        getLastReport: () => null,
        getHistory: () => [],
        copyUploadedFile: (sourceKey, filePath) => {
            calls.push(['copy', sourceKey, filePath]);
            return '/saved/realt.csv';
        },
        setSourceData: (sourceKey, data, meta) => {
            calls.push(['save', sourceKey, meta.fileName]);
            state.sources[sourceKey] = {
                data,
                meta: { ...meta, importedAt: 'now', count: data.length }
            };
        },
        saveLastReport: () => calls.push(['report']),
        appendHistory: () => calls.push(['history'])
    };
    const modulePath = require.resolve('../src/main/ipcHandlers');
    delete require.cache[modulePath];
    const original = Module._load;
    Module._load = function (request, parent, ...rest) {
        if (parent?.filename === modulePath) {
            if (request === 'electron') return {
                ipcMain: { handle: (name, fn) => { handlers[name] = fn; } },
                dialog: { showOpenDialog: async (_window, options) => {
                    selectedDialogOptions = options;
                    return { canceled: false, filePaths: ['/input/realt.csv'] };
                } },
                shell: {}
            };
            if (request === './dataStore') return store;
            if (request === './parsers') return {
                parseRealtCsv: async (filePath) => {
                    assert.equal(filePath, '/input/realt.csv');
                    return records;
                }
            };
            if (request === './bizlidaScraper') return { scrapeBizlida: async () => ({}) };
            if (request === './reports') return { REPORT_LABELS: {} };
            if (request === './compare') return { runComparison: (input) => {
                checkedInput = input;
                return { checkedAt: 'now', stats: {}, categories: {} };
            } };
            if (request === './schema') return {
                SOURCES: { realt: { label: 'Realt' } }
            };
        }
        return original.call(this, request, parent, ...rest);
    };

    try {
        require(modulePath).registerIpcHandlers(() => ({}));
    } finally {
        Module._load = original;
        delete require.cache[modulePath];
    }

    const result = await handlers['app:selectAndImportFile']({}, 'realt');
    assert.equal(selectedDialogOptions.filters[0].extensions[0], 'csv');
    assert.deepEqual(result, { canceled: false, sourceKey: 'realt', count: 1, fileName: 'realt.csv' });
    assert.deepEqual(calls.slice(0, 2), [
        ['copy', 'realt', '/input/realt.csv'],
        ['save', 'realt', 'realt.csv']
    ]);
    await handlers['app:runCheck']();
    assert.deepEqual(checkedInput.realt, records);
});
