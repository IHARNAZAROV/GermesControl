const listeners = new Set();
const REPORT_MATCHING_VERSION = 17;

export const store = {
    sources: { site: { data: [], meta: {} }, ilvo: { data: [], meta: {} }, kufar: { data: [], meta: {} }, bizlida: { data: [], meta: {} }, realt: { data: [], meta: {} } },
    contracts: [],
    report: null,
    history: [],
    settings: {},
    checking: false,
    bizlidaUpdating: false,
    bizlidaProgress: null
};

export function subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
}

function notify() {
    for (const fn of listeners) fn(store);
}

export async function loadState() {
    let state = await window.electronAPI.getState();
    const hasSourceData = Object.values(state.sources || {}).some((source) => (
        source && Array.isArray(source.data) && source.data.length > 0
    ));
    // Отчёты с более ранней версией содержат устаревшие результаты
    // сопоставления. Пересчитываем их один раз, чтобы не показывать
    // пользователю старую сохранённую таблицу.
    if (state.report && state.report.matchingVersion !== REPORT_MATCHING_VERSION && hasSourceData) {
        await window.electronAPI.runCheck();
        state = await window.electronAPI.getState();
    }
    Object.assign(store, state);
    notify();
    return store;
}

export async function importSource(sourceKey) {
    const result = await window.electronAPI.selectAndImportFile(sourceKey);
    if (!result.canceled) {
        await loadState();
    }
    return result;
}

export async function importSiteFromUrl() {
    const result = await window.electronAPI.importSiteFromUrl();
    await loadState();
    return result;
}

export async function importKufarFromUrl(url) {
    const result = await window.electronAPI.importKufarFromUrl(url);
    await loadState();
    return result;
}

export async function importBizlidaFromUrl(onProgress) {
    if (store.bizlidaUpdating) throw new Error('Обновление Bizlida уже выполняется.');
    store.bizlidaUpdating = true;
    const unsubscribe = window.electronAPI.onBizlidaProgress((progress) => {
        store.bizlidaProgress = progress;
        if (onProgress) onProgress(progress);
    });
    notify();
    try {
        const result = await window.electronAPI.importBizlidaFromUrl();
        await loadState();
        return result;
    } finally {
        unsubscribe();
        store.bizlidaUpdating = false;
        store.bizlidaProgress = null;
        notify();
    }
}

export async function runCheck() {
    store.checking = true;
    notify();
    try {
        const report = await window.electronAPI.runCheck();
        await loadState();
        return report;
    } finally {
        store.checking = false;
        notify();
    }
}
