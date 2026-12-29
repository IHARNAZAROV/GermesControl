import { el, formatShortDate, sourceLogo, icon } from '../format.js';
import { store } from '../state.js';
import { renderDataTable } from '../components/table.js';

function chip(present, sold = false, unconfirmed = false, unknownText = null) {
    const soldLabel = 'Есть в JSON сайта, но снят с продажи';
    const unknown = !present && (unconfirmed || unknownText);
    return el('span', {
        class: `presence-chip ${sold || unknown ? 'warn' : (present ? 'ok' : 'no')}`,
        title: unknown ? (unknownText || 'Сопоставление не подтверждено') : sold ? soldLabel : undefined,
        'aria-label': unknown ? (unknownText || 'Сопоставление не подтверждено') : sold ? soldLabel : (present ? 'Объект найден' : 'Объект отсутствует')
    }, unknown ? '?' : sold ? '\u2212' : (present ? '\u2713' : '\u00D7'));
}

function listingBadge(object) {
    if (object.status === 'unconfirmed') return el('span', { class: 'badge badge-warning' }, 'Сопоставление не подтверждено');
    if (object.listingStatus === 'inactive') {
        const date = object.listingStatusDate ? ` · ${formatShortDate(object.listingStatusDate)}` : '';
        return el('span', { class: 'badge badge-warning' }, `Неактивен в ILVO${date}`);
    }
    if (object.listingStatus !== 'sold') return el('span', { class: 'text-secondary' }, 'Активен');
    const date = object.listingStatusDate ? ` · ${formatShortDate(object.listingStatusDate)}` : '';
    return el('span', { class: 'badge badge-warning' }, `Снят с продажи${date}`);
}

function categoryIcon(sources) {
    if (!sources || sources.length === 0) {
        return el('div', { class: 'cat-card-icon cat-card-icon-neutral' }, [icon('shield', 20)]);
    }
    return el('div', { class: 'cat-card-icon-list' }, sources.map((source) =>
        el('span', { class: 'cat-card-icon' }, [sourceLogo(source)])
    ));
}

export function renderComparison(container) {
    container.innerHTML = '';
    container.appendChild(el('div', { class: 'page-title' }, 'Сравнение площадок'));
    container.appendChild(el('div', { class: 'page-subtitle' }, 'Какие объекты потерялись при передаче данных между системами. Снятые с продажи и неактивные записи ILVO учитываются отдельно и не считаются пропущенными.'));

    const report = store.report;
    if (!report) {
        container.appendChild(el('div', { class: 'card card-pad table-empty' }, 'Запустите проверку на главной странице, чтобы увидеть сравнение'));
        return;
    }

    const cat = report.categories;
    const sourceKeys = report.sourceKeys || ['site', 'ilvo', 'kufar', 'bizlida'];
    const cards = [
        { label: 'Есть везде', value: cat.everywhere, sources: sourceKeys },
        { label: 'Только на сайте', value: cat.onlySite, sources: ['site'] },
        { label: 'Только в ILVO', value: cat.onlyIlvo, sources: ['ilvo'] },
        { label: 'Только в Kufar', value: cat.onlyKufar, sources: ['kufar'] },
        { label: 'Только в Bizlida', value: cat.onlyBizlida || 0, sources: ['bizlida'] },
        { label: 'Нет на сайте', value: cat.missingSite, sources: ['site'] },
        { label: 'Нет в ILVO', value: cat.missingIlvo, sources: ['ilvo'] },
        { label: 'Нет в Kufar', value: cat.missingKufar, sources: ['kufar'] },
        { label: 'Нет в Bizlida', value: cat.missingBizlida || 0, sources: ['bizlida'] },
        { label: 'Сняты с продажи', value: report.stats.soldCount || 0, sources: [] },
        { label: 'Неактивны в ILVO', value: report.stats.inactiveCount || 0, sources: ['ilvo'] }
    ];
    if (sourceKeys.includes('realt')) {
        cards.splice(5, 0, { label: 'Только на Realt', value: cat.onlyRealt || 0, sources: ['realt'] });
        cards.splice(10, 0, { label: 'Нет на Realt', value: cat.missingRealt || 0, sources: ['realt'] });
    }
    container.appendChild(el('div', { class: 'cat-grid' }, cards.map(({ label, value, sources }) =>
        el('div', { class: `card cat-card${sources.length > 2 ? ' cat-card--many-sources' : ''}` }, [
            categoryIcon(sources),
            el('div', { class: 'cat-card-content' }, [
                el('div', { class: 'cat-value' }, String(value)),
                el('div', { class: 'cat-label' }, label)
            ])
        ])
    )));

    let activeFilter = 'all';
    const chips = el('div', { class: 'table-toolbar' }, [
        el('span', { class: 'filter-chip active', onclick: (e) => setFilter('all', e) }, 'Все объекты'),
        el('span', { class: 'filter-chip', onclick: (e) => setFilter('mismatch', e) }, 'Только расхождения')
    ]);
    const tableHolder = el('div');
    container.appendChild(el('div', { class: 'card card-pad' }, [chips, tableHolder]));

    function setFilter(f, e) {
        activeFilter = f;
        chips.querySelectorAll('.filter-chip').forEach((c) => c.classList.remove('active'));
        e.target.classList.add('active');
        draw();
    }

    function draw() {
        let rows = report.objects;
        if (activeFilter === 'mismatch') rows = rows.filter((o) => o.status !== 'ok');
        tableHolder.innerHTML = '';
        tableHolder.appendChild(renderDataTable({
            columns: [
                { key: 'objectNumber', label: '№' },
                { key: 'title', label: 'Объект', render: (o) => o.title || '—' },
                { key: 'site', label: 'Сайт', sortValue: (o) => o.presence.site, render: (o) => chip(o.presence.site, o.listingStatus === 'sold', o.unconfirmedSources?.includes('site')) },
                { key: 'ilvo', label: 'ILVO', sortValue: (o) => o.presence.ilvo, render: (o) => chip(o.presence.ilvo, false, o.unconfirmedSources?.includes('ilvo')) },
                { key: 'kufar', label: 'Kufar', sortValue: (o) => o.presence.kufar, render: (o) => chip(o.presence.kufar, false, o.unconfirmedSources?.includes('kufar')) },
                { key: 'bizlida', label: 'Bizlida', sortValue: (o) => o.presence.bizlida, render: (o) => chip(o.presence.bizlida, false, o.unconfirmedSources?.includes('bizlida')) },
                { key: 'realt', label: 'Realt', sortValue: (o) => o.presence.realt, render: (o) => chip(
                    o.presence.realt, false, o.unconfirmedSources?.includes('realt'),
                    sourceKeys.includes('realt') ? null : 'CSV Realt ещё не загружен'
                ) },
                { key: 'listingStatus', label: 'Статус размещения', render: listingBadge }
            ],
            rows,
            searchFields: ['objectNumber', 'title', 'city', 'address', 'contractNumber'],
            emptyText: 'Объекты не найдены'
        }));
    }

    draw();
}
