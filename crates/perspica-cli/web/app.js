'use strict';

// --- State ---
const store = {
    get(key, fallback) {
        try { const v = localStorage.getItem('perspica:' + key); return v === null ? fallback : JSON.parse(v); } catch { return fallback; }
    },
    set(key, value) {
        try { localStorage.setItem('perspica:' + key, JSON.stringify(value)); } catch {}
    },
};

const S = {
    data: null,
    mode: store.get('mode', null),             // 'files' | 'intent' | 'flow'; null: pick from the data
    view: store.get('view', 'unified'),        // 'unified' | 'split'
    hideNoise: store.get('hideNoise', true),
    wrap: store.get('wrap', false),
    tab: 'outline',        // sidebar tab: 'outline' (maps the current review order) | 'changes' (flat index)
    overviewCollapsed: store.get('overviewCollapsed', false),
    checkShut: store.get('checkShut', {}),
    onlyUnviewed: false,   // sidebar shows only what isn't marked viewed
    progress: { v: {}, done: {}, checked: {} }, // what's been reviewed (see Progress), saved per review
    expandedNoise: new Set(), // "fi:hi" hunks the user opened despite hideNoise
    collapsedSections: new Set(),
    last: null,            // the review finished before this one ({at, hunks, lines}), when there's something new
    sinceOn: false,        // show only what's new since then
    focus: null,           // the only sections shown ({keys, label}), or null for all
    currentHunk: -1,
    running: false,
    checkOpen: false,
    askedOpen: false,
    area: 'review',        // 'review' (the diff) | 'learn' (concepts behind it) | 'decisions' (how it was decided)
    concept: null,         // Learn: the concept shown
    learnTab: 'explain',   // Learn: 'explain' | 'quiz'
    learnBusy: {},         // Learn jobs running: 'outline' or a concept id → {started, model}
    learnErrors: {},       // concept id → why its lesson couldn't be written
    quiz: {},              // concept key → {answers: {question index: choice}} (persisted per source)
    pr: null,              // the pull request this review can be posted to (see loadPr)
    frameFailed: {},       // concept id → why its interactive piece was hidden
    reviewScroll: 0,       // where the diff was when Learn opened
    topic: null,           // Decisions: the topic shown
    decisionsBusy: null,   // Decisions: {started, model} while the session is read
};

// Derived indexes (rebuilt by derive()).
let E = new Map();            // entry id → entry
let nameIndex = null;         // escaped item name → entry id, for links in model text
let instantScroll = false;    // set while a keyboard shortcut (or a restore) moves the view

// Smooth scrolls only run in a visible tab; a hidden one would never get there.
function scrollBehavior() { return instantScroll || document.visibilityState === 'hidden' ? 'auto' : 'smooth'; }
let entryHunks = new Map();   // entry id → [{fi, hi}]
let testIds = new Set();      // entry ids that are changes to test code
let fileByPath = new Map();   // path → fi
let moves = [];               // code that moved, with where from and to (see indexMoves)
let groups = [];              // review groups for "By intent" / "Reading order"
let hunkGroup = new Map();    // "fi:hi" → group index
let order = [];               // display order of hunk keys (for j/k)
let sectionObserver = null, hunkObserver = null;
let renderGeneration = 0;
/** Changed lines rendered eagerly in the background before switching to lazy-only. */
const BACKGROUND_RENDER_LINES = 20000;
const hlCache = new Map();    // fi → {old: [], new: []} | null

const KIND = {
    rename:     { ic: '↔', label: 'Rename', one: 'rename', many: 'renames', cat: 'structure' },
    signature:  { ic: 'σ', label: 'Signature', one: 'signature change', many: 'signature changes', cat: 'api' },
    dependency: { ic: '±', label: 'Dependency', one: 'import change', many: 'import changes', cat: 'deps' },
    extraction: { ic: '⊕', label: 'Extraction', one: 'extraction', many: 'extractions', cat: 'structure' },
    dead_code:  { ic: '∅', label: 'Dead code', one: 'dead item', many: 'dead items', cat: 'attention' },
    logic:      { ic: 'Δ', label: 'Logic', one: 'logic change', many: 'logic changes', cat: 'logic' },
    moved:      { ic: '⇄', label: 'Moved', one: 'unchanged move', many: 'unchanged moves', cat: 'mechanical' },
    formatting: { ic: '~', label: 'Formatting', one: 'formatting-only item', many: 'formatting-only items', cat: 'mechanical' },
    cross_move: { ic: '⇄', label: 'Moved across files', one: 'cross-file move', many: 'cross-file moves', cat: 'structure' },
    broken:     { ic: '✗', label: 'Stale reference', one: 'stale reference', many: 'stale references', cat: 'attention' },
    call_sites: { ic: '!', label: 'Call sites not updated', one: 'stale call site group', many: 'stale call site groups', cat: 'attention' },
    swapped:    { ic: '⇢', label: 'Import source changed', one: 'import from a new source', many: 'imports from a new source', cat: 'attention' },
};
const CATEGORIES = [
    { key: 'attention', label: 'Possible breakage', note: 'Found in the code: stale references, calls not updated, imports from a new source, code left unused.' },
    { key: 'api', label: 'API & signature changes', note: 'Callers depend on these. Check compatibility.' },
    { key: 'deps', label: 'Dependencies & imports' },
    { key: 'logic', label: 'Logic changes' },
    { key: 'structure', label: 'Renames, moves & extractions', note: 'Structural edits. Mostly verify nothing else changed.' },
    { key: 'tests', label: 'Tests', note: 'Test code. Check it asserts the new behavior.' },
    { key: 'mechanical', label: 'Mechanical changes', note: 'Formatting, comments, renames and unchanged moves.', mechanical: true },
];
const MECH_NOTE = 'Formatting, comments, renames and unchanged moves.';
const ROLE_TAG = { test: 'test', docs: 'docs', vendored: 'vendored' };
/** Category of an entry for "By category" and the Changes tab. */
function entryCat(e) { return e.mechanical ? 'mechanical' : testIds.has(e.id) ? 'tests' : KIND[e.kind].cat; }
function grouped() { return S.mode !== 'files'; }
/** What the sidebar shows: the file tree, the current order's groups, or the change index. */
function sidebarShows() { return S.tab === 'changes' ? 'changes' : S.mode === 'files' ? 'files' : 'groups'; }
const MODE_NAME = { files: 'By file', flow: 'Reading order' };
function modeName() { return MODE_NAME[S.mode] || (hasLlmGroups() ? 'By intent' : 'By category'); }
const NOISE_LABEL = { formatting: 'formatting only', comment: 'comments only', rename: 'rename only', moved: 'moved, unchanged', generated: 'generated file' };

// --- Init ---
async function init() {
    applyBodyClasses();
    // A saved page carries its data. Otherwise ask the local server.
    const embedded = document.getElementById('perspica-data');
    S.static = !!embedded;
    try {
        S.data = embedded ? JSON.parse(embedded.textContent) : await (await fetch('/api/diff')).json();
    } catch (e) {
        document.getElementById('diff-scroll').innerHTML =
            `<div class="section"><div class="section-note">Could not load the diff (${esc(String(e))}). Is perspica still running?</div></div>`;
        return;
    }
    const key = sourceKey();
    S.quiz = store.get('quiz:' + key, {});
    mergeSavedQuiz(S.data.quiz_answers || []);
    derive();
    loadProgress();
    // A link or reload names the view and the change to show (see syncUrl).
    const hash = new URLSearchParams(location.hash.slice(1));
    if (['files', 'intent', 'flow'].includes(hash.get('view'))) { S.mode = hash.get('view'); buildGroups(); }
    // First visit: open on what perspica adds over a plain diff, not the alphabetical file list.
    if (!S.mode) { S.mode = hasLlmGroups() ? 'intent' : hasFlow() ? 'flow' : 'intent'; buildGroups(); }
    if (grouped() && !groups.length) { S.mode = 'files'; buildGroups(); }

    foldSections();
    S.sinceOn = !!S.last;
    S.focus = sinceFocus();

    renderHeader();
    renderOverview();
    renderSidebar();
    renderMain();
    setupListeners();
    setupSidebarResize();
    restoreFromUrl(hash.get('at'));
    if (hasPreview()) setupPreview(); else document.querySelectorAll('#app-mode, #preview-tabs').forEach(el => el.remove());
    if (!S.static) loadPr();
    watchForChanges();
    if (hasPreview() && hash.get('area') === 'preview') { B.view = hash.get('view') || 'checks'; setArea('preview'); }
    if (hash.get('area') === 'learn') { S.concept = hash.get('concept'); setArea('learn'); }
    if (hash.get('area') === 'decisions') { S.topic = hash.get('topic'); setArea('decisions'); }
}

/** `at=path:line`: go to the change there. */
function restoreFromUrl(at) {
    const m = at && at.match(/^(.*):(\d+)$/);
    if (!m) return;
    const fi = fileByPath.get(m[1]);
    if (fi === undefined) return;
    let hi = findHunkAt(fi, +m[2], 'new');
    if (hi < 0) hi = findHunkAt(fi, +m[2], 'old');
    // The lines may have moved since: take the change nearest to it.
    if (hi < 0) {
        const away = h => Math.abs((h.new_range.start || h.old_range.start) - m[2]);
        hi = S.data.results[fi].hunks.reduce((best, h, i, all) => best < 0 || away(h) < away(all[best]) ? i : best, -1);
    }
    if (hi < 0) return;
    instantScroll = true;
    try { revealHunk(fi, hi, null, false); } finally { instantScroll = false; }
    S.currentHunk = order.indexOf(fi + ':' + hi);
    updateNavCounter();
}

/** Keep the view and the current change in the URL, so reloads and shared links land there. */
let urlTimer = 0;
function syncUrl() {
    clearTimeout(urlTimer);
    urlTimer = setTimeout(() => {
        const k = order[S.currentHunk];
        let hash = `view=${S.mode}`;
        if (S.area !== 'review') {
            hash = S.area === 'preview' ? 'area=preview' + (B.view === 'checks' ? '' : `&view=${B.view}`) : S.area === 'learn' ? 'area=learn' + (currentConcept() ? `&concept=${currentConcept().id}` : '')
                : 'area=decisions' + (currentTopic() ? `&topic=${currentTopic().id}` : '');
            if (location.hash.slice(1) !== hash) history.replaceState(null, '', '#' + hash);
            return;
        }
        if (k) {
            const [fi, hi] = k.split(':').map(Number);
            const h = S.data.results[fi].hunks[hi];
            const line = h.new_range.start || h.old_range.start;
            hash += `&at=${encodeURIComponent(S.data.files[fi].new_path).replace(/%2F/g, '/')}:${line}`;
        }
        if (location.hash.slice(1) !== hash) history.replaceState(null, '', '#' + hash);
    }, 250);
}

function sourceKey() {
    const d = S.data;
    return (d.source?.label || '') + '|' + d.files.map(f => f.new_path).join(',').slice(0, 400);
}

// --- Derivation: entries, links, groups ---
function derive() {
    const d = S.data;
    E = new Map(); entryHunks = new Map(); fileByPath = new Map(); nameIndex = null;
    testIds = new Set(d.results.flatMap(r => r.manifest.test_entries || []));
    d.files.forEach((f, fi) => { fileByPath.set(f.new_path, fi); if (f.old_path !== f.new_path) fileByPath.set(f.old_path, fi); });

    const add = (e) => { E.set(e.id, e); };
    const at = (loc) => loc ? { fi: loc.file != null && fileByPath.has(loc.file) ? fileByPath.get(loc.file) : -1, line: loc.line_start, side: loc.side || 'new' } : { fi: -1 };

    d.results.forEach((r, fi) => {
        const m = r.manifest;
        const path = d.files[fi].new_path;
        const base = (kind, id, text, loc, extra = {}) => add({ id, kind, text, fi, line: loc?.line_start, side: loc?.side || 'new', path, ...extra });
        for (const x of m.renames) base('rename', x.id, `${x.old_name} → ${x.new_name}`, x.locations[0]);
        for (const x of m.signature_changes) base('signature', x.id, `${x.name}: ${x.description}`, x.location, { short: x.name });
        for (const x of m.dependency_changes) {
            const sym = x.change_type === 'added' ? '+' : x.change_type === 'removed' ? '−' : '~';
            let t = `${sym} ${x.name}`;
            if (x.change_type === 'changed') {
                const parts = [];
                if (x.symbols_added?.length) parts.push('+' + x.symbols_added.join(', +'));
                if (x.symbols_removed?.length) parts.push('−' + x.symbols_removed.join(', −'));
                if (parts.length) t += ` (${parts.join('; ')})`;
            }
            base('dependency', x.id, t + (x.internal ? '  · internal' : ''), x.used_in[0], { internal: x.internal });
        }
        for (const x of m.extracted_functions) base('extraction', x.id, `${x.original_name} → ${x.extracted_names.join(' + ')}`, x.location_original);
        for (const x of m.dead_code) base('dead_code', x.id, `${x.name}: ${x.reason}`, x.location, { short: x.name });
        for (const x of m.logic_changes) base('logic', x.id, `${x.name}: ${x.description}`, x.location, { short: `${x.name}${x.description === 'added' ? ' (new)' : x.description === 'removed' ? ' (removed)' : ''}` });
        for (const x of m.moved_code) base('moved', x.id, `${x.name} moved within file`, x.to_location, { short: x.name });
        for (const x of m.formatting_only) base('formatting', x.id, x.description, x.location);
    });
    const cf = d.cross_file || {};
    indexMoves();
    for (const x of cf.moves || []) {
        const t = at(x.to_location);
        let text = `${x.name}: ${shortPath(x.from_file)} → ${shortPath(x.to_file)}`;
        if (x.renamed_to) text += ` as ${x.renamed_to}`;
        if (x.modified) text += ' (edited)';
        add({ id: x.id, kind: 'cross_move', text, ...t, path: x.to_file, mechanical: !x.modified && !x.renamed_to });
    }
    for (const x of cf.broken_references || []) {
        add({ id: x.id, kind: 'broken', text: x.reason, ...at(x.reference_location), path: x.reference_file, code: x.line_text, inDiff: x.in_diff });
    }
    for (const x of cf.swapped_imports || []) {
        add({ id: x.id, kind: 'swapped', text: x.reason, ...at(x.location), path: x.file, sites: x.uses.map(u => ({ file: x.file, line: u.line, text: u.text })) });
    }
    for (const x of cf.signature_impacts || []) {
        const stale = x.call_sites.filter(c => !c.updated);
        if (!stale.length) continue;
        add({ id: x.id, kind: 'call_sites', text: `${x.name}: ${stale.length} call site${pl(stale.length)} not updated`, ...at(x.definition), path: x.definition.file, sites: stale, description: x.description });
    }

    // Entry → hunks, from the engine's links.
    d.results.forEach((r, fi) => r.hunks.forEach((h, hi) => {
        for (const id of h.manifest_refs || []) {
            if (!entryHunks.has(id)) entryHunks.set(id, []);
            entryHunks.get(id).push({ fi, hi });
        }
    }));
    // Cross-file entries: link by location.
    for (const e of E.values()) {
        if (entryHunks.has(e.id) || e.fi < 0) continue;
        const hi = findHunkAt(e.fi, e.line, e.side);
        if (hi >= 0) entryHunks.set(e.id, [{ fi: e.fi, hi }]);
    }

    buildGroups();
}

function findHunkAt(fi, line, side) {
    const hunks = S.data.results[fi]?.hunks || [];
    const key = side === 'old' ? 'old_range' : 'new_range';
    return hunks.findIndex(h => line >= h[key].start && line <= Math.max(h[key].end, h[key].start));
}

function buildGroups() {
    if (S.mode === 'flow') buildFlowGroups(); else buildIntentGroups();
}

/** "Reading order": types first, then one section per changed function in call order. */
function buildFlowGroups() {
    const d = S.data, cf = d.cross_file || {};
    groups = [];
    const steps = cf.reading_order || [];
    const reach = new Map((cf.test_reach || []).map(t => [t.file + '\0' + t.name, t]));
    const anyTests = d.results.some(r => r.review.test_lines > 0);
    const types = steps.filter(s => s.kind === 'type');
    if (types.length) groups.push({ key: 'flow:types', label: 'Types & data', note: `${types.length} changed type${pl(types.length)} and data definition${pl(types.length)} the code works with. Read these first.`, ids: types.flatMap(s => s.entry_ids), subs: [] });
    for (const s of steps) {
        if (s.kind !== 'function' || s.repeat) continue;
        groups.push({ key: `flow:${s.file}:${s.name}`, label: s.name, ids: s.entry_ids, subs: [], flow: s, reach: reach.get(s.file + '\0' + s.name), anyTests });
    }
    const others = steps.filter(s => s.kind === 'other');
    if (others.length) groups.push({ key: 'flow:other', label: 'Other changed code', note: 'Constants, variables and top-level statements.', ids: others.flatMap(s => s.entry_ids), subs: [] });

    const idGroup = new Map();
    groups.forEach((g, gi) => g.ids.forEach(id => { if (!idGroup.has(id)) idGroup.set(id, gi); }));
    const extra = {};
    const extraGroup = (key, label, note, mechanical) => {
        if (extra[key] === undefined) { groups.push({ key: 'flow:' + key, label, note, mechanical, ids: [], subs: [] }); extra[key] = groups.length - 1; }
        return extra[key];
    };
    const pending = [];
    hunkGroup = new Map();
    d.results.forEach((r, fi) => r.hunks.forEach((h, hi) => {
        // First in reading order wins: a hunk is read where its code is first reached.
        // Types & data only takes hunks that touch no changed function.
        let best = -1;
        const rank = (gi) => groups[gi].flow ? gi : gi + groups.length;
        for (const id of h.manifest_refs || []) { const gi = idGroup.get(id); if (gi !== undefined && (best < 0 || rank(gi) < rank(best))) best = gi; }
        if (best >= 0) hunkGroup.set(fi + ':' + hi, best); else pending.push({ fi, hi, h, r });
    }));
    // Everything the call flows don't cover, in attention order.
    const bucket = ({ h, r }) => h.noise || r.review.generated ? 'mech' : h.test || r.review.role === 'test' ? 'tests' : r.review.role === 'docs' ? 'docs' : 'other';
    for (const b of ['other', 'tests', 'docs', 'mech']) {
        for (const p of pending.filter(p => bucket(p) === b)) {
            const gi = b === 'other' ? extraGroup('other-changes', 'Other changes', 'Changes outside the call flows above (config, unsupported files, top-level code).')
                : b === 'tests' ? extraGroup('tests', 'Tests', 'Test code. Check it asserts the new behavior.')
                : b === 'docs' ? extraGroup('docs', 'Docs', 'Documentation changes.')
                : extraGroup('mech', 'Mechanical changes', MECH_NOTE, true);
            hunkGroup.set(p.fi + ':' + p.hi, gi);
        }
    }
    // Test entries belong with the test hunks.
    if (extra.tests !== undefined) groups[extra.tests].ids = [...testIds];
}

function buildIntentGroups() {
    const d = S.data;
    groups = [];
    const llm = Array.isArray(d.intent_groups) && d.intent_groups.length > 0;
    if (llm) {
        d.intent_groups.forEach((g, gi) => groups.push({
            key: 'llm:' + g.label, label: g.label, risk: g.risk, note: g.review_note, mechanical: !!g.mechanical,
            ids: g.entry_ids, subs: g.sub_groups || [], llm: true, origin: g.origin, requirement: g.requirement,
        }));
    } else {
        for (const c of CATEGORIES) {
            const ids = [...E.values()].filter(e => entryCat(e) === c.key).map(e => e.id);
            if (ids.length) groups.push({ key: 'cat:' + c.key, label: c.label, note: c.note, mechanical: !!c.mechanical, ids, subs: [], llm: false });
        }
    }
    // Every hunk goes to exactly one group: the one holding most of its entries.
    const idGroup = new Map();
    groups.forEach((g, gi) => g.ids.forEach(id => { if (!idGroup.has(id)) idGroup.set(id, gi); }));
    hunkGroup = new Map();
    let unclassified = -1, mechanical = groups.findIndex(g => g.mechanical), tests = groups.findIndex(g => g.key === 'cat:tests');
    d.results.forEach((r, fi) => r.hunks.forEach((h, hi) => {
        const votes = new Map();
        for (const id of h.manifest_refs || []) {
            const gi = idGroup.get(id);
            if (gi !== undefined) votes.set(gi, (votes.get(gi) || 0) + 1);
        }
        let best = -1, bestN = 0;
        if (llm) {
            for (const [gi, n] of votes) if (n > bestN || (n === bestN && gi < best)) { best = gi; bestN = n; }
        } else {
            // Categories are ordered by attention: the most important one wins.
            for (const gi of votes.keys()) if (best < 0 || gi < best) best = gi;
        }
        if (best < 0) {
            if (h.noise || r.review.generated) {
                if (mechanical < 0) { groups.push({ key: 'cat:mechanical', label: 'Mechanical changes', note: MECH_NOTE, mechanical: true, ids: [], subs: [] }); mechanical = groups.length - 1; }
                best = mechanical;
            } else if (!llm && (h.test || r.review.role === 'test')) {
                if (tests < 0) { groups.push({ key: 'cat:tests', label: 'Tests', note: 'Test code. Check it asserts the new behavior.', ids: [], subs: [] }); tests = groups.length - 1; }
                best = tests;
            } else {
                if (unclassified < 0) { groups.push({ key: 'cat:other', label: 'Other changes', note: 'Changes outside recognized items (unsupported files, top-level code, config).', ids: [], subs: [] }); unclassified = groups.length - 1; }
                best = unclassified;
            }
        }
        hunkGroup.set(fi + ':' + hi, best);
    }));
    // Keep mechanical last.
    if (mechanical >= 0 && mechanical !== groups.length - 1) {
        const [g] = groups.splice(mechanical, 1);
        groups.push(g);
        for (const [k, gi] of hunkGroup) hunkGroup.set(k, gi === mechanical ? groups.length - 1 : gi > mechanical ? gi - 1 : gi);
    }
}

/** Lines added and removed across some hunks, shown like GitHub's `+12 −3`. */
function lineStats(list) {
    let add = 0, del = 0;
    for (const { fi, hi } of list) for (const c of S.data.results[fi].hunks[hi].changes) { if (c.kind === 'added') add++; else if (c.kind === 'removed') del++; }
    return { add, del };
}
const statsHtml = ({ add, del }) => add || del ? `<span class="stats"><span class="a">+${add}</span><span class="d">−${del}</span></span>` : '';

function groupHunks(gi) {
    const out = [];
    for (const [k, g] of hunkGroup) if (g === gi) { const [fi, hi] = k.split(':').map(Number); out.push({ fi, hi }); }
    out.sort((a, b) => a.fi - b.fi || a.hi - b.hi);
    return out;
}

// --- Header & overview ---
function renderHeader() {
    const d = S.data;
    const title = document.getElementById('source-title');
    const label = d.source?.label || (d.files.length === 1 ? 'File comparison' : 'Diff');
    let sub = '';
    if (d.source?.pr_title) {
        sub = d.source.pr_url ? `<a class="sub" href="${esc(d.source.pr_url)}" target="_blank" rel="noopener">${esc(d.source.pr_title)}</a>` : `<span class="sub">${esc(d.source.pr_title)}</span>`;
    } else if (d.files.length === 1) {
        sub = `<span class="sub">${esc(d.files[0].old_path)} → ${esc(d.files[0].new_path)}</span>`;
    }
    // Which repository, first: several viewers can be open at once.
    const repo = d.source?.repo;
    const repoHtml = repo ? (d.source.repo_url
        ? `<a class="repo" href="${esc(d.source.repo_url)}" target="_blank" rel="noopener">${esc(repo)}</a>`
        : `<span class="repo">${esc(repo)}</span>`) : '';
    title.innerHTML = `${repoHtml}<span class="label">${esc(label)}</span>${sub}`;
    title.title = d.source?.detail || [label, d.source?.pr_title].filter(Boolean).join('\n');
    document.title = `${repo ? repo.split('/').pop() + ' ' : ''}${label} · perspica`;

    document.querySelectorAll('#mode-toggle .pill-btn').forEach(b => {
        b.classList.toggle('active', b.dataset.mode === S.mode);
        if (b.dataset.mode === 'intent') {
            b.textContent = hasLlmGroups() ? 'By intent' : 'By category';
            b.title = hasLlmGroups() ? 'Order by developer intent (i)' : 'Order by change category, attention first (i)';
        }
        if (b.dataset.mode === 'flow') b.classList.toggle('hidden', !hasFlow());
    });
    document.querySelectorAll('#area-toggle [data-area]').forEach(b => { b.classList.toggle('active', b.dataset.area === S.area); b.setAttribute('aria-selected', String(b.dataset.area === S.area)); });
    document.querySelectorAll('#app-mode [data-app]').forEach(b => b.setAttribute('aria-pressed', String((b.dataset.app === 'preview') === (S.area === 'preview'))));
    const lp = learnProgress();
    const badge = document.getElementById('learn-badge');
    const writing = Object.keys(S.learnBusy).length > 0;
    badge.classList.toggle('hidden', !lp.total && !writing);
    // The count stays; a small ring beside it says something is being written.
    badge.classList.toggle('busy', writing);
    badge.textContent = lp.total ? `${lp.passed}/${lp.total}` : '';
    badge.title = [lp.total ? `${lp.passed} of ${lp.total} concept quizzes passed` : '', writing ? (S.learnBusy.outline ? 'Looking for concepts…' : 'Writing a lesson…') : ''].filter(Boolean).join('. ');
    const db = document.getElementById('decisions-badge');
    const own = decisionsData()?.topics.reduce((n, t) => n + t.decisions.filter(x => x.who === 'agent').length, 0) || 0;
    db.classList.toggle('hidden', !own && !S.decisionsBusy);
    db.classList.toggle('busy', !!S.decisionsBusy);
    db.textContent = own || '';
    db.title = S.decisionsBusy ? 'Reading your session…' : `${own} decision${pl(own)} the agent made on its own`;
    document.querySelectorAll('#view-toggle .pill-btn').forEach(b => b.classList.toggle('active', b.dataset.view === S.view));
    document.getElementById('noise-toggle').checked = S.hideNoise;
    document.getElementById('wrap-toggle').checked = S.wrap;

    const btn = document.getElementById('analyze-btn');
    const cap = d.capabilities || {};
    // Shown without a provider too: it opens the setup instructions, so the feature can be found.
    // A saved page has no server to run it.
    btn.classList.toggle('hidden', !!S.static);
    if (!S.running) btn.textContent = hasLlmGroups() ? 'Re-analyze…' : 'Analyze…';
    btn.title = cap.llm ? `Group changes by intent, rate risk and summarize with ${cap.llm}` : 'Group changes by intent, rate risk and summarize with an LLM (needs a one-time setup)';
    renderPostButton();
    renderProgress();
}

function hasFlow() { return (S.data.cross_file?.reading_order || []).filter(s => s.kind === 'function').length >= 2; }

function hasLlmGroups() { return Array.isArray(S.data.intent_groups) && S.data.intent_groups.length > 0; }

/** Progress in the unit of the current view: files by file, sections otherwise. */
function progress() {
    const bySection = !!(grouped() && groups.length);
    const total = bySection ? groups.length : S.data.files.length;
    const kind = bySection ? 'g' : 'f';
    const done = Array.from({ length: total }, (_, i) => isViewed(kind, i)).filter(Boolean).length;
    return { bySection, total, done };
}

function renderProgress() {
    const { bySection, total, done } = progress();
    const el = document.getElementById('review-progress');
    el.textContent = `${done}/${total}`;
    el.title = `${done} of ${total} ${bySection ? 'section' : 'file'}${pl(total)} marked as viewed (v)`;
    el.classList.toggle('done', done === total && total > 0);
    const what = `${bySection ? 'section' : 'file'}${pl(total)}`;
    document.getElementById('review-end').innerHTML = !total ? '' : done < total
        ? `<span>${done} of ${total} ${what} viewed</span><button class="plain-btn" data-action="finish-review" title="Mark the rest as viewed. Next time, only what's new is shown">Finish review</button>`
        : '<span><span class="ok-mark">✓</span> All viewed. When this is updated, you\'ll see only what\'s new.</span>';
}

function totals() {
    let add = 0, del = 0, changed = 0, mech = 0, tests = 0;
    S.data.results.forEach(r => {
        for (const h of r.hunks) for (const c of h.changes) { if (c.kind === 'added') add++; else if (c.kind === 'removed') del++; }
        changed += r.review?.changed_lines || 0;
        mech += r.review?.mechanical_lines || 0;
        tests += r.review?.test_lines || 0;
    });
    return { add, del, changed, mech, tests };
}

function renderOverview() {
    const d = S.data;
    const el = document.getElementById('overview');
    el.classList.toggle('collapsed', S.overviewCollapsed);
    const t = totals();
    const review = Math.max(0, t.changed - t.mech - t.tests);
    const cap = d.capabilities || {};

    // Summary: the model's, or a plain count. Its source goes in the section label.
    const run = S.running;
    const summary = run
        ? `<p class="ov-summary analyzing"><span class="progress-line" aria-hidden="true"></span>Analyzing with ${esc(modelLabel(run.model))}${run.provider ? ` via ${esc(run.provider)}` : ''}${run.estimate ? `, ${esc(run.estimate.replace('≈', 'about'))}` : ''}. Keep reading; the summary and intent groups appear here when it's done.</p>`
        : d.summary
        ? `<p class="ov-summary">${richText(d.summary)}</p>`
        : '';
    let source = '';
    if (d.llm_error) source = `<span class="error">analysis failed: ${esc(truncate(d.llm_error, 160))}</span>`;
    else if (hasLlmGroups()) source = `${esc(modelLabel(d.llm_model))}${d.llm_saved_at ? ` · ${esc(ago(d.llm_saved_at))}` : ''}`;
    let cta = '';
    if (!hasLlmGroups() && !d.llm_error && !run && !S.static) {
        cta = `<div class="ov-cta"><button class="link-btn" data-action="analyze">Analyze…</button> for a written summary, intent groups and risk${cap.llm ? '' : ' (with an LLM: a one-time setup)'}.</div>`;
    }

    // How much of it needs reading.
    const stats = t.changed ? `<section class="focus">
        <div class="focus-bar" aria-hidden="true">${review ? `<span class="review" style="flex:${review}"></span>` : ''}${t.tests ? `<span class="tests" style="flex:${t.tests}"></span>` : ''}${t.mech ? `<span class="mech" style="flex:${t.mech}"></span>` : ''}</div>
        <div class="focus-legend">
            <span><span class="dot review"></span><b>${review}</b> line${pl(review)} to review</span>
            ${t.tests ? `<span><span class="dot tests"></span><b>${t.tests}</b> in tests</span>` : ''}
            ${t.mech ? `<span title="Formatting, comments, renames and unchanged moves"><span class="dot mech"></span><b>${t.mech}</b> mechanical</span>` : ''}
            ${testReachStat()}
        </div>
    </section>` : '';
    const open = checkCount();
    const src = d.source || {};
    const where = src.pr_title ? [src.repo, src.label].filter(Boolean).join(' ') : [src.repo, src.title && src.label].filter(Boolean).join(' ');
    const link = src.pr_title ? src.pr_url : src.repo_url;
    el.innerHTML = `
        <div class="ov-head" data-action="toggle-overview" title="Show or hide the overview"><h2>${richText(reviewTitle(), false)}</h2><span class="chev">▼</span></div>
        <div class="ov-meta">
            ${where ? (link ? `<a href="${esc(link)}" target="_blank" rel="noopener">${esc(where)}</a>` : `<span>${esc(where)}</span>`) : ''}
            <span>${d.files.length} file${pl(d.files.length)}</span>
            <span><span class="add">+${t.add}</span> <span class="del">−${t.del}</span></span>
            ${open ? `<span class="quick-open">${open} to check before merging</span>` : ''}
        </div>
        <div class="ov-body">
            <div class="ov-main">
                ${summary || source || cta ? `<section>
                    ${source || (hasLlmGroups() && S.mode !== 'intent') ? `<div class="ov-label">Summary${source ? ` <span class="muted">${source}</span>` : ''}${hasLlmGroups() && S.mode !== 'intent' ? ` <button class="link-btn label-link" data-action="mode-intent">Review by intent</button>` : ''}</div>` : ''}
                    ${summary}${cta}
                </section>` : ''}
                ${stats}
                ${renderAskedFor()}
            </div>
            <aside class="ov-side">${renderCheck()}</aside>
        </div>`;
    // The header repeats the title once this one scrolls away.
    titleObserver?.disconnect();
    titleObserver = new IntersectionObserver(es => document.body.classList.toggle('title-shown', es[es.length - 1].isIntersecting), { rootMargin: '-84px 0px 0px' });
    titleObserver.observe(el.querySelector('h2'));
}
let titleObserver = null;

/** A finding whose code isn't in the diff. There's nowhere to jump to, so show the code itself. */
function showFinding(id) {
    const e = E.get(id), x = checkItems().facts.find(x => x.id === id);
    if (!e || !x) return;
    const sites = e.sites?.length ? e.sites.map(s => ({ path: s.file, line: s.line, code: s.text })) : [{ path: x.path, line: x.line, code: x.code }];
    const actions = [{ label: 'Close' }];
    if (!S.progress.checked[x.key]) actions.push({ label: 'Mark as checked', onClick: () => {
        setChecked(x.key, true, [...document.querySelectorAll('[data-check]')].find(b => b.dataset.check === x.key));
    } });
    if (e.kind === 'call_sites' && entryHunks.get(id)?.length) actions.push({ label: 'Go to the change', primary: true, onClick: () => jumpToEntry(id) });
    showDialog({
        title: x.label,
        body: `<p>${richText(x.text, false)}</p>
            <ul class="finding-sites">${sites.map(s => `<li><span class="where">${esc(s.path)}:${s.line}</span>${s.code ? `<code>${esc(s.code.trim())}</code>` : ''}</li>`).join('')}</ul>
            <p class="muted">${sites.length === 1 ? 'This line isn\'t in the diff, so check it in your editor.' : 'Some of these lines aren\'t in the diff, so check them in your editor.'}</p>`,
        actions,
    });
}

// --- Flows ---
/** Each entry point with the changed functions it leads to. */
function flows() {
    const reach = new Map((S.data.cross_file?.test_reach || []).map(t => [t.file + '\0' + t.name, t.via.length > 0]));
    const out = [];
    for (const s of S.data.cross_file?.reading_order || []) {
        if (s.kind !== 'function') continue;
        if (s.depth === 0) out.push({ entry: s, steps: [], reached: 0 });
        const f = out[out.length - 1];
        // One listed under an earlier entry point counts there.
        if (!f || s.repeat) continue;
        f.steps.push(s);
        if (reach.get(s.file + '\0' + s.name)) f.reached++;
    }
    return out.filter(f => f.steps.length);
}
const testsChanged = () => S.data.results.some(r => r.review.test_lines > 0);
function flowFacts(f) {
    const n = f.steps.length;
    return `${n} function${pl(n)}${testsChanged() ? `, tests reach ${f.reached === n ? (n === 1 ? 'it' : 'all') : f.reached || 'none'}` : ''}`;
}

function focusFlow(i) {
    const f = flows()[i];
    if (S.mode !== 'flow') setMode('flow');
    const keys = groups.flatMap((g, gi) => g.flow && f.steps.includes(g.flow) ? ['g' + gi] : []);
    if (keys.length) setFocus(keys, `${f.entry.name} and what it calls`);
}

// --- Findings as a prompt ---
/** One finding, with every place it's at, for the agent that will look into it. */
function promptItem(x) {
    if (x.key.startsWith('c:')) return `- A model's note, not verified. ${x.text}`;
    const e = [...E.values()].find(e => e.kind === x.kind && e.text === x.text && (e.path === x.path || e.sites?.[0]?.file === x.path));
    const sites = e?.sites?.length ? e.sites.map(s => ({ path: s.file, line: s.line, code: s.text })) : [{ path: x.path, line: x.line, code: x.code }];
    return `- ${x.label}. ${x.text}\n` + sites.map(s => `  ${s.path}:${s.line}${s.code ? `  ${s.code.trim()}` : ''}`).join('\n');
}

function showPrompt() {
    const { facts, notes } = checkItems();
    // Notes that quote the agent sessions stay here.
    const ok = S.data.copyable_concerns && new Set(S.data.copyable_concerns);
    const items = [...facts, ...notes.filter(x => !ok || ok.has(x.text))].filter(x => !S.progress.checked[x.key]);
    const src = S.data.source || {};
    const what = [src.repo, src.label].filter(Boolean).join(', ');
    const intro = `I'm reviewing a change${what ? ` (${what})` : ''}. Look into each item below in the code. Fix the ones that are real problems. For the ones that aren't, tell me why.`;
    const blocks = items.map(promptItem);
    const kept = notes.length && ok ? notes.filter(x => !ok.has(x.text)).length : 0;
    showDialog({
        title: 'Copy findings as a prompt',
        body: `<p class="muted">For Claude Code, Codex or another agent. Nothing is sent from here.${kept ? ` ${kept} note${pl(kept)} that quote${kept === 1 ? 's' : ''} your agent sessions ${kept === 1 ? 'is' : 'are'} left out.` : ''}</p>
            <div class="prompt-items">${items.map((x, i) => `<label class="check"><input type="checkbox" data-prompt="${i}" checked><span>${richText(x.text, false)}</span></label>`).join('')}</div>
            <textarea id="prompt-text" aria-label="Prompt" spellcheck="false"></textarea>`,
        actions: [{ label: 'Close' }, { label: 'Copy', primary: true, onClick: async () => {
            try { await navigator.clipboard.writeText(document.getElementById('prompt-text').value); toast('Copied.'); } catch { toast('Clipboard unavailable'); }
        } }],
    });
    const box = document.getElementById('prompt-text');
    box.value = [intro, ...blocks].join('\n\n');
    // Adding or leaving out an item keeps what was typed around it.
    document.getElementById('dialog-body').onchange = e => {
        const i = e.target.dataset?.prompt;
        if (i === undefined) return;
        const block = '\n\n' + blocks[i];
        box.value = e.target.checked ? box.value.trimEnd() + block : box.value.replace(block, () => '');
    };
}

/** The PR's title, or what's being compared when there isn't one. */
function reviewTitle() {
    const d = S.data, label = d.source?.label || '';
    if (d.source?.pr_title || d.source?.title) return d.source.pr_title || d.source.title;
    const range = label.match(/^(\S+?)\.{2,3}(\S+)$/);
    if (range) return `Changes from ${range[1]} to ${range[2]}`;
    if (/^(staged changes|working tree)/.test(label)) return label[0].toUpperCase() + label.slice(1);
    if (label) return label;
    return d.files.length === 1 ? d.files[0].new_path : `${d.files.length} files compared`;
}

/** "Tests reach 17/26 changed functions"; hover for the ones they miss. */
function testReachStat() {
    const d = S.data, reach = d.cross_file?.test_reach || [];
    if (!reach.length) return '';
    if (!d.results.some(r => r.review.test_lines > 0)) return `<span class="reach-stat">no tests changed</span>`;
    const reached = reach.filter(t => t.via.length).length;
    const missed = reach.filter(t => !t.via.length).map(t => t.name);
    const tip = missed.length ? `Not reached by the changed tests: ${missed.join(', ')}` : 'Every changed function is reached by a changed test';
    return `<span class="reach-stat" title="${esc(tip)}">tests reach <b>${reached}</b>/${reach.length}</span>`;
}

/** "Claude Code", "Codex", or "Claude Code and Codex". */
function agentNames(sessions) {
    const names = [...new Set((sessions || []).map(s => ({ 'claude-code': 'Claude Code', codex: 'Codex' }[s.agent] || s.agent)))];
    return names.join(' and ') || 'agent';
}

/** The user's own prompts to the coding agent that made the change, as short quotes. */
function renderAskedFor() {
    const ctx = S.data.source?.sessions;
    const reqs = ctx?.requirements || [];
    if (!reqs.length) return '';
    const SHOWN = 2;
    const shown = S.askedOpen ? reqs : reqs.slice(-SHOWN);
    const n = ctx.sessions.length;
    const more = reqs.length - shown.length;
    return `<section class="ov-asked">
        <div class="ov-label">You asked <span class="muted">· ${reqs.length} prompt${pl(reqs.length)} in ${n === 1 ? `the ${agentNames(ctx.sessions)} session` : `${n} ${agentNames(ctx.sessions)} sessions`} that made this change</span></div>
        ${shown.map(r => `<blockquote class="req" id="req-${esc(r.id)}"><span class="rtext">${esc(r.text)}</span><span class="rid">${esc(r.id)}</span></blockquote>`).join('')}
        ${more > 0 || S.askedOpen ? `<button class="link-btn more" data-action="toggle-asked">${S.askedOpen ? 'Show fewer' : `${more} earlier prompt${pl(more)}`}</button>` : ''}
    </section>`;
}

/** Items a reviewer should settle before merging: engine findings first, then the model's notes. */
function checkItems() {
    const d = S.data;
    const facts = [], notes = [];
    for (const e of E.values()) {
        if (!['broken', 'call_sites', 'dead_code', 'swapped'].includes(e.kind)) continue;
        const site = e.kind === 'call_sites' || e.kind === 'swapped' ? e.sites[0] : null;
        const path = site ? site.file : e.path, line = site ? site.line : e.line;
        const more = site && e.sites.length > 1 ? ` +${e.sites.length - 1} more` : '';
        const code = site ? site.text : e.code;
        const label = e.kind === 'broken' ? 'Stale reference' : e.kind === 'call_sites' ? 'Call not updated' : e.kind === 'swapped' ? 'Import source changed' : 'Now unused';
        facts.push({ id: e.id, key: `e:${e.kind}:${path || ''}:${e.text}`, oldKey: `e:${e.kind}:${e.text}`, ic: KIND[e.kind].ic, kind: e.kind, label, text: e.text, path, line, more, code, notInDiff: e.inDiff === false || site?.in_diff === false });
    }
    (d.concerns || []).forEach(c => notes.push({ key: 'c:' + c, text: c }));
    return { facts, notes };
}
function checkCount() {
    const { facts, notes } = checkItems();
    return [...facts, ...notes].filter(x => !S.progress.checked[x.key]).length + previewOpenItems().length;
}

/** A saved page only has Preview when the results of its checks were saved with it. */
const hasPreview = () => typeof setupPreview === 'function';
const previewOpenItems = () => S.static || typeof previewBad !== 'function' ? [] : previewBad();
function renderCheck() {
    const { facts, notes } = checkItems();
    const all = [...facts, ...notes], tried = previewOpenItems();
    const open = checkCount();
    const haveModel = hasLlmGroups();
    if (!all.length && !tried.length) {
        return `<div class="check-card empty"><div class="ov-label">Before merging</div>
            <div class="check-empty"><span class="ok-mark">✓</span> No stale references, missed call sites or newly unused code. This doesn't check whether the change behaves correctly.${haveModel || S.static ? '' : ' Analyze… adds the model’s notes.'}</div></div>`;
    }
    const byDone = (a, b) => (!!S.progress.checked[a.key]) - (!!S.progress.checked[b.key]);
    const box = (x) => `<input type="checkbox" data-check="${esc(x.key)}"${S.progress.checked[x.key] ? ' checked' : ''} title="Mark as checked" aria-label="Mark as checked">`;
    const factRow = (x) => `<div class="check-row${S.progress.checked[x.key] ? ' done' : ''}">${box(x)}
        <div class="check-body"><div class="check-text"><span class="ic k-${x.kind}">${x.ic}</span>${richText(x.text)}</div>
            <div class="check-where">${fileByPath.has(x.path) ? locLink(x.path, x.line) : `<button class="link-btn" data-finding="${x.id}">${esc(x.path)}:${x.line}</button>`}${x.more}${x.notInDiff ? ' · not in this diff' : ''}</div></div></div>`;
    const noteRow = (x) => `<div class="check-row note${S.progress.checked[x.key] ? ' done' : ''}">${box(x)}<div class="check-body"><div class="check-text">${richText(x.text)}</div></div></div>`;
    const breaks = facts.filter(x => x.kind === 'broken' || x.kind === 'call_sites').sort(byDone);
    const behavior = facts.filter(x => x.kind === 'swapped').sort(byDone);
    const cleanup = facts.filter(x => x.kind === 'dead_code').sort(byDone);
    const sortedNotes = [...notes].sort(byDone);
    const NOTES_SHOWN = 2;
    const shownNotes = S.checkOpen ? sortedNotes : sortedNotes.slice(0, NOTES_SHOWN);
    const TRIED_SHOWN = 5;
    const triedRow = (it) => `<div class="check-row"><div class="check-body"><button class="link-btn" data-b="goto" data-i="${it.i}">${esc(it.check.title)}</button>${{ broke: ' is broken', missing: ' was meant to change and didn\'t', stopped: ' can\'t be finished in the new version' }[it.flag] || ''}</div></div>`;
    const shut = S.checkShut, chev = '<span class="chev"></span>';
    const group = (key, label, hint, n, rows) => n ? `<div class="check-group${shut[key] ? ' shut' : ''}"><button class="check-sub" data-check-fold="${key}" aria-expanded="${!shut[key]}">${chev}${label} <span class="n">${n}</span><span class="hint">${hint}</span></button><div class="check-rows">${rows}</div></div>` : '';
    const more = (label) => `<button class="link-btn more" data-action="toggle-check">${label}</button>`;
    return `<div class="check-card${shut.all ? ' shut' : ''}">
        <button class="ov-label" data-check-fold="all" aria-expanded="${!shut.all}">Before merging <span class="muted">· ${open ? `${open} open` : 'all checked'}</span>${chev}</button>
        <div class="check-all">
        ${group('preview', 'Different in Preview', 'both versions were run', tried.length, tried.slice(0, TRIED_SHOWN).map(triedRow).join('') + (tried.length > TRIED_SHOWN ? `<button class="link-btn more" data-b="checks">${tried.length - TRIED_SHOWN} more in Preview</button>` : ''))}
        ${group('breaks', 'Likely to break', 'found in the code', breaks.length, breaks.map(factRow).join(''))}
        ${group('behavior', 'Behavior may change', 'same name, new source', behavior.length, behavior.map(factRow).join(''))}
        ${group('cleanup', 'Cleanup', 'left unused by this change', cleanup.length, cleanup.map(factRow).join(''))}
        ${group('notes', 'Model notes', 'unverified', sortedNotes.length, shownNotes.map(noteRow).join('') + (sortedNotes.length > NOTES_SHOWN ? more(S.checkOpen ? 'Show fewer' : `${sortedNotes.length - NOTES_SHOWN} more`) : ''))}
        ${all.some(x => !S.progress.checked[x.key]) ? '<button class="plain-btn as-prompt" data-action="copy-prompt">Copy as a prompt…</button>' : ''}
        </div>
    </div>`;
}

function setChecked(key, on, input) {
    if (on) S.progress.checked[key] = true; else delete S.progress.checked[key];
    saveProgress();
    const row = input?.closest('.check-row'), card = row?.closest('.check-card');
    if (!row) { renderOverview(); return; }
    // Update in place; re-sort once the pointer leaves, so rows don't move under it.
    row.classList.toggle('done', on);
    const open = checkCount();
    const label = card.querySelector('.ov-label .muted');
    if (label) label.textContent = `· ${open ? `${open} open` : 'all checked'}`;
    const quick = document.querySelector('#overview .quick-open');
    if (quick) quick.textContent = open ? `${open} to check before merging` : '';
    if (!card.dataset.resort) {
        card.dataset.resort = '1';
        card.addEventListener('mouseleave', () => renderOverview(), { once: true });
    }
}

function locLink(path, line) {
    if (!path) return '';
    const inDiff = fileByPath.has(path);
    const text = `${esc(path)}:${line}`;
    return inDiff ? `<button class="link-btn" data-jump-file="${esc(path)}" data-jump-line="${line}">${text}</button>` : `<span>${text}</span>`;
}

// --- Sidebar ---
function renderSidebar() {
    const el = document.getElementById('toc-content');
    el.classList.remove('path');
    if (S.area === 'preview') { el.innerHTML = previewListHtml(); return; }
    if (S.area === 'learn') { el.innerHTML = renderConceptList(); return; }
    if (S.area === 'decisions') { el.innerHTML = renderTopicList(); return; }
    document.querySelectorAll('.sidebar-tab').forEach(b => {
        b.classList.toggle('active', b.dataset.tab === S.tab);
    });
    const shows = sidebarShows();
    el.classList.toggle('path', shows === 'groups');
    if (shows === 'changes') { el.innerHTML = renderChangeList(); }
    else {
        // The outline names what it maps, so it's never unclear why it changed.
        const { done, total } = progress();
        const tip = shows === 'files' ? '' : S.mode === 'flow' ? 'Entry points first, then the changed functions they call.' : hasLlmGroups() ? 'What each set of changes is for, in the order to read them.' : '';
        const hint = shows === 'files' ? ''
            : S.mode === 'flow' || hasLlmGroups() ? ''
            : 'Grouped by kind of change, most important first. <button class="link-btn" data-action="analyze">Analyze…</button> groups them by intent.';
        const caption = `<div class="toc-caption"${tip ? ` title="${tip}"` : ''}><div class="cap-row"><b>${modeName()}</b><span>${done} of ${total} viewed</span></div>
            <div class="progress" role="progressbar" aria-label="Viewed" aria-valuemin="0" aria-valuemax="${total}" aria-valuenow="${done}"><span style="width:${total ? done * 100 / total : 0}%"></span></div>${hint ? `<div class="hint">${hint}</div>` : ''}</div>`;
        el.innerHTML = caption + (shows === 'files' ? renderFileTree() : renderGroupList());
    }
    applyFilter(document.getElementById('toc-filter').value);
    markCurrent();
}

/** The changed files as a directory tree, folders before files, each sorted by name. */
function fileTree() {
    const root = { dirs: new Map(), files: [] };
    S.data.files.forEach((f, fi) => {
        const parts = f.new_path.split('/');
        let node = root;
        for (const p of parts.slice(0, -1)) {
            if (!node.dirs.has(p)) node.dirs.set(p, { dirs: new Map(), files: [] });
            node = node.dirs.get(p);
        }
        node.files.push({ name: parts[parts.length - 1], fi });
    });
    const sortNode = (node) => {
        node.dirs = new Map([...node.dirs].sort((a, b) => a[0].localeCompare(b[0])));
        node.files.sort((a, b) => a.name.localeCompare(b.name));
        node.dirs.forEach(sortNode);
    };
    sortNode(root);
    return root;
}

/** File indexes in the order the tree lists them; the diff pane follows the same order. */
let fileOrderCache = null;
function fileOrder() {
    if (fileOrderCache) return fileOrderCache;
    const out = [];
    const walk = (node) => { node.dirs.forEach(walk); node.files.forEach(({ fi }) => out.push(fi)); };
    walk(fileTree());
    return (fileOrderCache = out);
}

function renderFileTree() {
    const root = fileTree();
    // Compact single-child directory chains: a/b/c → "a/b/c".
    const compact = (name, node) => {
        while (node.files.length === 0 && node.dirs.size === 1) {
            const [n, child] = [...node.dirs][0];
            name += '/' + n; node = child;
        }
        return [name, node];
    };
    // Directories containing only generated/binary files start collapsed.
    const allQuiet = (node) => node.files.every(({ fi }) => S.data.files[fi].binary || S.data.results[fi].review.generated)
        && [...node.dirs.values()].every(allQuiet);
    const walk = (node, depth) => {
        let html = '';
        for (const [n, child] of node.dirs) {
            const [name, c] = compact(n, child);
            const pad = 8 + depth * 14;
            const quiet = allQuiet(c);
            html += `<div class="tree-node${quiet ? ' collapsed' : ''}"><div class="tree-row tree-dir" data-dir style="padding-left:${pad}px" data-filter="${esc(name.toLowerCase())}"><span class="chev">▼</span><span class="name">${esc(name)}</span></div><div class="tree-children">${walk(c, depth + 1)}</div></div>`;
        }
        for (const { name, fi } of node.files) {
            const f = S.data.files[fi], r = S.data.results[fi];
            const { add, del } = fileCounts(fi);
            const allMech = r.review.changed_lines > 0 && r.review.mechanical_lines === r.review.changed_lines;
            const tag = f.binary ? 'binary' : r.review.generated ? 'generated' : allMech ? 'noise' : !r.review.parsed ? 'plain' : '';
            const viewed = viewState('f', fi) === 'on';
            const pad = 8 + depth * 14 + 12;
            html += `<div class="tree-row tree-file${viewed ? ' viewed' : ''}" data-fi="${fi}" style="padding-left:${pad}px" data-filter="${esc(f.new_path.toLowerCase())}" title="${esc(f.new_path)}">
                ${markHtml('f', fi)}
                <span class="name">${esc(name)}</span>
                ${tag ? `<span class="tag">${tag}</span>` : ''}
                <span class="stats"><span class="a">+${add}</span><span class="d">−${del}</span></span>
                ${f.status && f.status !== 'M' ? `<span class="status ${esc(f.status)}" title="${{ A: 'Added', D: 'Deleted', R: 'Renamed', C: 'Copied', T: 'Type changed' }[f.status] || ''}">${esc(f.status)}</span>` : ''}
            </div>`;
        }
        return html;
    };
    return walk(root, 0) || '<div class="toc-empty">No files</div>';
}

/** An entry's text with its owner type shrinking first: `Reader.readInt: body modified` keeps the method. */
function entryLabel(e) {
    const text = String(e.text);
    const whole = `<span class="rest">${esc(text)}</span>`;
    if (e.kind === 'dependency') return whole;
    const colon = text.indexOf(': ');
    const name = colon > 0 ? text.slice(0, colon) : text;
    const i = Math.max(name.lastIndexOf('.'), name.lastIndexOf('::'));
    if (i <= 0) return whole;
    const sep = name[i] === ':' ? '::' : '.';
    return `<span class="owner">${esc(name.slice(0, i))}${sep}</span><span class="rest">${esc(text.slice(i + sep.length))}</span>`;
}

/** `Owner.method` with the owner shrinking first, so long class names don't hide the method. */
function flowLabel(label) {
    const i = Math.max(label.lastIndexOf('.'), label.lastIndexOf('::'));
    if (i <= 0) return `<span class="flow-method">${esc(label)}</span>`;
    const sep = label[i] === ':' ? '::' : '.';
    return `<span class="flow-owner">${esc(label.slice(0, i))}${sep}</span><span class="flow-method">${esc(label.slice(i + sep.length))}</span>`;
}

/** The ring that shows and sets whether a file or section is viewed. */
function markHtml(kind, i) {
    const state = viewState(kind, i), on = state === 'on';
    const what = on ? 'Mark as not viewed' : state === 'part' ? 'Partly viewed. Mark the rest as viewed (v)' : 'Mark as viewed (v)';
    return `<button class="mark${state === 'part' ? ' part' : ''}" data-mark="${kind}:${i}" aria-pressed="${on}" title="${what}" aria-label="${what}"></button>`;
}

function renderGroupList() {
    let html = '';
    const allFlows = S.mode === 'flow' ? flows() : [];
    const heads = new Map(allFlows.filter(f => f.steps.length > 1).map(f => [f.entry, f]));
    groups.forEach((g, gi) => {
        const reviewed = isViewed('g', gi);
        const hunks = groupHunks(gi);
        const st = lineStats(hunks);
        const entries = renderGroupEntries(g);
        // Reading-order steps are one line each; their entries are a click away.
        const folded = g.mechanical || g.key.startsWith('flow:') || reviewed;
        html += `<div class="toc-group${reviewed ? ' reviewed' : ''}${folded ? ' collapsed' : ''}" data-gi="${gi}">
            <div class="toc-head" data-jump-group="${gi}" title="Go to this group">
                ${markHtml('g', gi)}
                <span class="title${g.flow ? ' flow-title' : ''}"${g.flow ? ` style="padding-left:${Math.min(g.flow.depth, 6) * 10}px" title="${esc(g.label)} · ${esc(g.flow.file)}"` : ''}>${g.flow ? `<span class="flow-name">${g.flow.depth ? '<span class="flow-depth">└ </span>' : ''}${flowLabel(g.label)}</span><span class="flow-file">${esc(baseName(g.flow.file))}</span>` : `<span class="t">${richText(g.label, false)}</span>`}${g.note && !g.flow ? `<span class="note" title="${esc(g.note)}">${richText(g.note, false)}</span>` : ''}</span>
                ${heads.has(g.flow) ? `<button class="flow-n" data-flow="${allFlows.findIndex(f => f.entry === g.flow)}" title="Show only this flow: ${flowFacts(heads.get(g.flow))}">${heads.get(g.flow).steps.length} fns</button>` : ''}
                ${riskHtml(g.risk)}${g.origin === 'autonomous' ? originChip(g) : ''}
                ${(g.ids.length || hunks.length) > 1 ? `<span class="n" title="+${st.add} −${st.del} lines">${g.ids.length || hunks.length}</span>` : ''}
                <span class="chev${entries ? '' : ' none'}" data-group-toggle title="Show entries">▼</span>
            </div>
            <div class="toc-body">${entries}</div>
        </div>`;
    });
    return html || '<div class="toc-empty">No changes</div>';
}

function renderGroupEntries(g) {
    const row = (id) => {
        const e = E.get(id);
        if (!e) return '';
        const target = entryHunks.has(id) || e.fi >= 0;
        return `<div class="toc-row entry${target ? '' : ' no-target'}" data-entry="${id}" data-filter="${esc((e.text + ' ' + (e.path || '')).toLowerCase())}" title="${esc(e.text)}${e.path ? '\n' + esc(e.path) : ''}">
            <span class="ic k-${e.kind}">${KIND[e.kind].ic}</span><span class="txt">${entryLabel(e)}</span>${e.path ? `<span class="loc">${esc(baseName(e.path))}</span>` : ''}</div>`;
    };
    if (g.subs && g.subs.length > 1) {
        return g.subs.map(sg => `<div class="toc-sub">${esc(sg.label)}</div>${sg.entry_ids.map(row).join('')}`).join('');
    }
    return g.ids.map(row).join('');
}

/** Hunks with no entry, by file, grouped the same way the reading order does. */
function unclassifiedFiles() {
    const d = S.data;
    const out = { other: [], tests: [], docs: [], mechanical: [] };
    d.results.forEach((r, fi) => {
        const buckets = {};
        r.hunks.forEach(h => {
            if ((h.manifest_refs || []).length) return;
            const b = h.noise || r.review.generated ? 'mechanical' : h.test || r.review.role === 'test' ? 'tests' : r.review.role === 'docs' ? 'docs' : 'other';
            (buckets[b] = buckets[b] || []).push(h);
        });
        for (const [b, hs] of Object.entries(buckets)) {
            const add = hs.reduce((n, h) => n + h.changes.filter(c => c.kind === 'added').length, 0);
            const del = hs.reduce((n, h) => n + h.changes.filter(c => c.kind === 'removed').length, 0);
            out[b].push({ fi, path: d.files[fi].new_path, add, del, line: hs[0].new_range.start || hs[0].old_range.start || 1 });
        }
    });
    return out;
}

function renderChangeList() {
    const files = unclassifiedFiles();
    const fileRow = (f) => `<div class="toc-row entry" data-jump-file="${esc(f.path)}" data-jump-line="${f.line}" data-filter="${esc(f.path.toLowerCase())}" title="${esc(f.path)}">
        <span class="ic">▤</span><span class="txt">${esc(baseName(f.path))} ${statsHtml(f)}</span><span class="loc">${esc(f.path.split('/').slice(0, -1).join('/'))}</span></div>`;
    const section = (label, n, body, collapsed) => `<div class="toc-group${collapsed ? ' collapsed' : ''}"><div class="toc-head" data-group-toggle><span class="chev">▼</span><span class="title">${esc(label)}</span><span class="n">${n}</span></div>
            <div class="toc-body">${body}</div></div>`;
    let html = '';
    for (const c of CATEGORIES) {
        const ids = [...E.values()].filter(e => entryCat(e) === c.key).map(e => e.id);
        const extra = files[c.key] || [];
        if (c.key === 'mechanical' || c.key === 'tests') {
            // Also add generated files, comment-only edits and test code that have no entry.
            if (!ids.length && !extra.length) continue;
            html += section(c.label, ids.length + extra.length, renderGroupEntries({ ids }) + extra.map(fileRow).join(''), c.mechanical);
            continue;
        }
        if (ids.length) html += section(c.label, ids.length, renderGroupEntries({ ids }), false);
        if (c.key === 'structure') {
            // Same spot as in the reading order, before tests and mechanical.
            if (files.other.length) html += section('Other changes', files.other.length, files.other.map(fileRow).join(''), false);
            if (files.docs.length) html += section('Docs', files.docs.length, files.docs.map(fileRow).join(''), false);
        }
    }
    return html || '<div class="toc-empty">No changes.</div>';
}

function applyFilter(q) {
    q = (q || '').toLowerCase().trim();
    const root = document.getElementById('toc-content');
    root.querySelectorAll('[data-filter]').forEach(el => el.classList.toggle('hidden', !!q && !el.dataset.filter.includes(q)));
    // "Unviewed": hide files and sections already marked as viewed.
    root.querySelectorAll('.tree-file.viewed, .toc-group.reviewed').forEach(el => el.classList.toggle('viewed-hidden', !!S.onlyUnviewed));
    if (sidebarShows() === 'files') {
        // Show directories that contain a visible file; expand them while filtering.
        root.querySelectorAll('.tree-node').forEach(n => {
            const any = n.querySelector('.tree-file:not(.hidden):not(.viewed-hidden)');
            n.classList.toggle('hidden', (!!q || !!S.onlyUnviewed) && !any);
            if (q && any) { n.classList.remove('collapsed'); n.querySelector('.tree-dir')?.classList.remove('hidden'); }
        });
    } else {
        root.querySelectorAll('.toc-group').forEach(g => {
            // Counts say how many of the group's entries match.
            const n = g.querySelector('.toc-head .n');
            if (n && n.dataset.total === undefined) n.dataset.total = n.textContent;
            if (!q) { g.classList.remove('hidden'); if (n) n.textContent = n.dataset.total; return; }
            const shown = g.querySelectorAll('.entry:not(.hidden)').length;
            g.classList.toggle('hidden', !shown);
            if (shown) g.classList.remove('collapsed');
            if (n) n.textContent = `${shown}/${g.querySelectorAll('.entry').length}`;
        });
    }
}

// --- Main pane ---
function renderMain(keepScroll) {
    const container = document.getElementById('diff-scroll');
    const y = window.scrollY;
    document.body.classList.toggle('split-view', viewMode() === 'split');
    container.classList.toggle('split', viewMode() === 'split');
    if (sectionObserver) sectionObserver.disconnect();
    if (hunkObserver) hunkObserver.disconnect();
    order = [];

    if (grouped()) {
        container.innerHTML = groups.map((g, gi) => sectionShell('g' + gi, groupHeadHtml(g, gi), groupIntroHtml(g))).join('')
            || '<div class="section"><div class="section-note">Nothing to group.</div></div>';
        groups.forEach((g, gi) => { for (const { fi, hi } of groupHunks(gi)) order.push(fi + ':' + hi); });
    } else {
        container.innerHTML = fileOrder().map(fi => sectionShell('f' + fi, fileHeadHtml(fi), '')).join('');
        fileOrder().forEach(fi => S.data.results[fi].hunks.forEach((_, hi) => order.push(fi + ':' + hi)));
    }

    // Render section bodies lazily as they approach the viewport.
    sectionObserver = new IntersectionObserver((entries) => {
        for (const en of entries) if (en.isIntersecting) renderSectionBody(en.target.closest('.section'));
    }, { rootMargin: '1500px 0px' });
    hunkObserver = new IntersectionObserver(onHunkVisible, { rootMargin: '-130px 0px -60% 0px' });
    const pending = [...container.querySelectorAll('.section-body[data-pending]')];
    pending.forEach(b => sectionObserver.observe(b));
    // Render the first sections now and the rest progressively in the background,
    // so in-page search (Ctrl+F) finds everything on normal-sized diffs. Very large
    // diffs stay lazy (rendered as they approach the viewport).
    applyFocus();
    renderProgress();
    const gen = ++renderGeneration;
    pending.slice(0, 4).forEach(b => renderSectionBody(b.closest('.section')));
    let budgetLines = BACKGROUND_RENDER_LINES;
    // Collapsed sections (generated, binary, viewed) render when opened.
    const queue = pending.slice(4).filter(b => !b.closest('.section').classList.contains('collapsed'));
    const step = () => {
        if (gen !== renderGeneration) return;
        const t0 = performance.now();
        while (queue.length && performance.now() - t0 < 12 && budgetLines > 0) {
            const section = queue.shift().closest('.section');
            budgetLines -= sectionLines(section.dataset.key);
            renderSectionBody(section);
        }
        if (queue.length && budgetLines > 0) setTimeout(step, 16);
    };
    setTimeout(step, 30);
    updateNavCounter();
    if (keepScroll) window.scrollTo(0, y);
}

function sectionShell(key, head, intro) {
    const collapsed = S.collapsedSections.has(key);
    return `<section class="section${collapsed ? ' collapsed' : ''}${isViewed(key[0], +key.slice(1)) ? ' viewed' : ''}" id="s-${key}" data-key="${key}">
        ${head}<div class="section-body" data-pending="1">${intro}<div class="placeholder">…</div></div></section>`;
}

function fileHeadHtml(fi) {
    const f = S.data.files[fi], r = S.data.results[fi];
    const { add, del } = fileCounts(fi);
    const slash = f.new_path.lastIndexOf('/');
    const dir = slash >= 0 ? f.new_path.slice(0, slash + 1) : '';
    const tags = [];
    if (f.status === 'A') tags.push('<span class="tag" style="color:var(--diff-add-fg)">new</span>');
    if (f.status === 'D') tags.push('<span class="tag" style="color:var(--diff-del-fg)">deleted</span>');
    if (ROLE_TAG[r.review.role]) tags.push(`<span class="tag ${r.review.role === 'test' ? 'test' : 'mech'}">${ROLE_TAG[r.review.role]}</span>`);
    if (f.binary) tags.push('<span class="tag">binary</span>');
    else if (r.review.generated) tags.push('<span class="tag mech">generated</span>');
    else if (!r.review.parsed && f.language === 'Unknown') tags.push('<span class="tag" title="Not semantically analyzed">plain diff</span>');
    if (!r.review.generated && r.review.changed_lines && r.review.mechanical_lines === r.review.changed_lines) tags.push('<span class="tag mech">mechanical only</span>');
    else if (r.review.mechanical_lines) tags.push(`<span class="tag mech" title="Lines that are formatting, comments, renames or moves">${r.review.mechanical_lines} mechanical</span>`);
    const viewed = isViewed('f', fi);
    if (changedSince('f', fi)) tags.unshift(CHANGED_TAG);
    return `<div class="section-head" data-section-toggle>
        <span class="chev">▼</span>
        <span class="path"><span class="dir">${esc(dir)}</span>${esc(f.new_path.slice(slash + 1))}</span>
        ${f.status === 'R' ? `<span class="from">← ${esc(f.old_path)}</span>` : ''}
        <button class="copy-btn" data-copy="${esc(f.new_path)}" title="Copy path" aria-label="Copy path">${IC.copy}</button>
        ${tags.join('')}
        <span class="spacer"></span>${focusBtn('f' + fi)}
        <span class="stats"><span class="a">+${add}</span><span class="d">−${del}</span></span>
        <label class="viewed-toggle" title="Mark as viewed (v)"><input type="checkbox" data-viewed="f${fi}"${viewed ? ' checked' : ''}><span>Viewed</span></label>
    </div>`;
}

function focusBtn(key) { return `<button class="focus-btn" data-focus="${key}" title="Show only this (o)">Focus</button>`; }

function groupHeadHtml(g, gi) {
    const reviewed = isViewed('g', gi);
    const st = lineStats(groupHunks(gi));
    const f = g.flow;
    const depth = f ? `<span class="flow-depth">${'  '.repeat(Math.min(f.depth, 8))}${f.depth ? '└ ' : ''}</span>` : '';
    let reach = '';
    if (f && g.anyTests && g.reach) {
        reach = g.reach.via.length
            ? `<span class="reach ok" title="Reached by ${esc(g.reach.tests.map(t => t.name).join(', '))}: ${esc(g.reach.via.join(' → '))}">✓ reached by changed tests</span>`
            : `<span class="reach" title="No changed test calls this, directly or through the changed files">no path from changed tests</span>`;
    }
    return `<div class="section-head group-head" data-section-toggle>
        <span class="chev">▼</span><span class="num">${gi + 1}</span>${depth}<span class="title">${richText(g.label, false)}</span>
        ${f ? `<span class="flow-file"${fileByPath.has(f.file) ? ` data-goto-file="${fileByPath.get(f.file)}"` : ''} title="${esc(f.file)}">${esc(shortPath(f.file))}</span>` : ''}${reach}
        ${changedSince('g', gi) ? CHANGED_TAG : ''}${riskHtml(g.risk)}${originChip(g)}${topicChip(g)}
        <span class="spacer"></span>${focusBtn('g' + gi)}${statsHtml(st)}
        <label class="viewed-toggle" title="Mark as viewed (v)"><input type="checkbox" data-viewed="g${gi}"${reviewed ? ' checked' : ''}><span>Viewed</span></label>
    </div>`;
}

function riskHtml(risk) {
    if (!risk) return '';
    const label = { high: 'High risk', medium: 'Medium risk', low: 'Low risk' }[risk] || risk;
    return `<span class="risk ${esc(risk)}" title="${label}">${label}</span>`;
}

function originChip(g) {
    if (g.origin === 'autonomous') return `<span class="origin agent" title="Not something you asked for in your prompts; the coding agent decided it">agent's call</span>`;
    if (g.origin === 'mixed') return `<span class="origin mixed" title="Asked for, with significant choices the agent made on its own">partly asked</span>`;
    if (g.origin === 'requested') return `<span class="origin asked" title="Traced to your own words">asked</span>`;
    return '';
}

function groupIntroHtml(g) {
    const parts = [];
    if (g.flow) {
        const link = (name) => {
            const gi = groups.findIndex(x => x.flow && x.label === name);
            return gi >= 0 ? `<button class="link-btn" data-jump-group="${gi}">${esc(name)}</button>` : esc(name);
        };
        const bits = [];
        if (g.flow.called_by.length) bits.push(`Called by ${g.flow.called_by.map(link).join(', ')}`);
        if (g.flow.calls.length) bits.push(`Calls ${g.flow.calls.map(link).join(', ')}`);
        if (g.reach?.via.length > 2) bits.push(`Changed tests reach it via ${esc(g.reach.via.join(' → '))}`);
        const seen = !hasPreview() ? '' : previewSeen(namesIn(g));
        if (seen) bits.push(seen);
        if (bits.length) parts.push(`<div class="flow-links">${bits.join(' · ')}</div>`);
    }
    if (g.requirement) parts.push(`<div class="asked">You asked: <q>${esc(g.requirement.quote)}</q> <button class="link-btn" data-req="${esc(g.requirement.id)}">${esc(g.requirement.id)}</button></div>`);
    else if (g.origin === 'autonomous') parts.push(`<div class="asked agent">Not in your prompts: the agent decided this. Check it matches what you want.</div>`);
    if (g.note && g.llm) parts.push(`<div class="verify"><b>Verify:</b> ${richText(g.note)}</div>`);
    else if (g.note) parts.push(`<div>${esc(g.note)}</div>`);
    if (g.subs && g.subs.length > 1) parts.push(`<div class="subs">${g.subs.map(s => `<span class="chip">${esc(s.label)}</span>`).join('')}</div>`);
    // Entries that have no hunk (e.g. stale references in unchanged files) are listed inline.
    // Entries whose hunks are shown in another group.
    const gi = groups.indexOf(g);
    const elsewhere = g.ids.map(id => E.get(id)).filter(e => e && entryHunks.has(e.id) && !entryHunks.get(e.id).some(({ fi, hi }) => hunkGroup.get(fi + ':' + hi) === gi));
    if (elsewhere.length) {
        parts.push(`<div>${elsewhere.slice(0, 8).map(e => {
            const { fi, hi } = entryHunks.get(e.id)[0];
            return `<div><span class="k-${e.kind}">${KIND[e.kind].ic}</span> ${esc(e.text)}, <button class="link-btn" data-entry="${e.id}">shown in ${esc(groups[hunkGroup.get(fi + ':' + hi)]?.label || 'another group')}</button></div>`;
        }).join('')}</div>`);
    }
    const orphans = g.ids.map(id => E.get(id)).filter(e => e && !entryHunks.has(e.id));
    if (orphans.length) {
        parts.push(`<div>${orphans.slice(0, 12).map(e => `<div><span class="k-${e.kind}">${KIND[e.kind].ic}</span> ${esc(e.text)} ${e.path ? `<span class="mono" style="color:var(--text-3)">${esc(e.path)}${e.line ? ':' + e.line : ''}</span>` : ''}${e.code ? `<code style="display:block;color:var(--text-3)">${esc(e.code)}</code>` : ''}</div>`).join('')}${orphans.length > 12 ? `<div>… ${orphans.length - 12} more</div>` : ''}</div>`);
    }
    return parts.length ? `<div class="group-intro">${parts.join('')}</div>` : '';
}

function sectionLines(key) {
    const hunks = key[0] === 'f' ? S.data.results[+key.slice(1)].hunks.map((_, hi) => ({ fi: +key.slice(1), hi })) : groupHunks(+key.slice(1));
    let n = 0;
    for (const { fi, hi } of hunks) n += S.data.results[fi].hunks[hi].changes.length;
    return n;
}

function renderSectionBody(section) {
    const body = section.querySelector('.section-body');
    if (!body || !body.dataset.pending) return;
    delete body.dataset.pending;
    sectionObserver?.unobserve(body);
    const key = section.dataset.key;
    const intro = body.querySelector('.group-intro')?.outerHTML || '';
    let html = '';
    if (key[0] === 'f') html = renderFileBody(+key.slice(1));
    else {
        const hs = groupHunks(+key.slice(1));
        html = hs.length ? renderHunkList(hs, true) : intro ? '' : '<div class="section-note">No changes to show in this group.</div>';
    }
    body.innerHTML = intro + html;
    body.querySelectorAll('.hunk').forEach(h => hunkObserver?.observe(h));
}

function renderFileBody(fi) {
    const f = S.data.files[fi], r = S.data.results[fi];
    if (f.binary) return '<div class="section-note">Binary file, contents not shown.</div>';
    if (!r.hunks.length) return `<div class="section-note">${f.status === 'R' ? 'Renamed without content changes.' : 'No content changes (mode or metadata only).'}</div>`;
    let html = '';
    const newLines = splitLines(f.new_source);
    let prevNewEnd = 0, delta = 0; // old = new + delta in unchanged gaps
    for (let hi = 0; hi < r.hunks.length; hi++) {
        const h = r.hunks[hi];
        const startNew = h.new_range.start || 0;
        if (f.new_source && startNew > 0) {
            const firstDelta = (h.old_range.start || 0) - startNew;
            const gapFrom = prevNewEnd + 1, gapTo = startNew - 1;
            if (gapTo >= gapFrom) html += expandRow(fi, gapFrom, gapTo, hi === 0 ? firstDelta : delta);
        }
        // A run of collapsed mechanical hunks becomes one row (the gaps between them stay hidden).
        let end = hi;
        while (isFolded(fi, hi) && end + 1 < r.hunks.length && isFolded(fi, end + 1)) end++;
        if (end > hi) {
            html += noiseRunHtml(Array.from({ length: end - hi + 1 }, (_, k) => ({ fi, hi: hi + k })), false);
        } else {
            html += renderHunk(fi, hi, false);
        }
        const last = r.hunks[end];
        if (last.new_range.end) {
            prevNewEnd = Math.max(prevNewEnd, last.new_range.end);
            delta = (last.old_range.end || 0) - last.new_range.end;
        }
        hi = end;
    }
    if (f.new_source && prevNewEnd > 0 && prevNewEnd < newLines.length) html += expandRow(fi, prevNewEnd + 1, newLines.length, delta);
    return html;
}

function isFolded(fi, hi) {
    const h = S.data.results[fi].hunks[hi];
    const k = fi + ':' + hi;
    return ((!!h.noise && S.hideNoise) || (S.sinceOn && seenBefore(k))) && !S.expandedNoise.has(k);
}

/** Hunks in order, with runs of 2+ collapsed mechanical hunks folded into one row. */
function renderHunkList(list, withFile) {
    let html = '';
    for (let i = 0; i < list.length; i++) {
        let j = i;
        while (isFolded(list[i].fi, list[i].hi) && j + 1 < list.length && isFolded(list[j + 1].fi, list[j + 1].hi)) j++;
        html += j > i ? noiseRunHtml(list.slice(i, j + 1), withFile) : renderHunk(list[i].fi, list[i].hi, withFile);
        i = j;
    }
    return html;
}

function noiseRunHtml(run, withFile) {
    const lines = run.reduce((n, { fi, hi }) => n + S.data.results[fi].hunks[hi].changes.filter(c => c.kind === 'added' || c.kind === 'removed').length, 0);
    const kinds = [...new Set(run.map(({ fi, hi }) => S.sinceOn && seenBefore(fi + ':' + hi) ? 'reviewed before' : NOISE_LABEL[S.data.results[fi].hunks[hi].noise] || 'mechanical'))];
    const keys = run.map(({ fi, hi }) => fi + ':' + hi).join(',');
    return `<div class="noise-run" data-run="${keys}" data-with-file="${withFile ? 1 : 0}">
        <div class="noise-row">${run.length} ${kinds.includes('reviewed before') ? '' : 'mechanical '}changes · ${lines} line${pl(lines)} · ${esc(kinds.join(', '))} <button class="link-btn" data-open-run>show</button></div>
        <div class="run-body">${run.map(({ fi, hi }) => renderHunk(fi, hi, withFile)).join('')}</div>
    </div>`;
}

function expandRow(fi, from, to, delta) {
    const n = to - from + 1;
    const attrs = `data-expand="${fi}" data-from="${from}" data-to="${to}" data-delta="${delta}"`;
    // Small gaps open in one go; big ones step 20 lines from either side (GitLab/Gerrit style).
    if (n <= GAP_STEP * 2) return `<div class="expand" ${attrs} data-dir="all" role="button" tabindex="0">↕ ${n} unchanged line${pl(n)}</div>`;
    return `<div class="expand" ${attrs}>
        <button class="gap-btn" data-dir="down" title="Show ${GAP_STEP} more lines below the code above">↓ ${GAP_STEP}</button>
        <span class="gap-n">${n} unchanged lines</span>
        <button class="gap-btn" data-dir="all">Show all</button>
        <button class="gap-btn" data-dir="up" title="Show ${GAP_STEP} more lines above the code below">↑ ${GAP_STEP}</button>
    </div>`;
}

function hunkChips(h, fi, own) {
    // The section is already named after this one.
    const ids = (h.manifest_refs || []).filter(id => !own || E.get(id)?.kind !== 'logic' || E.get(id).short !== own);
    const chips = ids.slice(0, 4).map(id => {
        const e = E.get(id); if (!e) return '';
        return `<span class="hunk-chip k-${e.kind}" title="${esc(e.text)}">${KIND[e.kind].ic} ${esc(truncate(e.short || e.text, 40))}</span>`;
    }).join('');
    return chips + (ids.length > 4 ? `<span class="hunk-chip">+${ids.length - 4}</span>` : '');
}

function renderHunk(fi, hi, withFile) {
    const f = S.data.files[fi];
    const h = S.data.results[fi].hunks[hi];
    const key = fi + ':' + hi;
    const n = h.changes.filter(c => c.kind === 'added' || c.kind === 'removed').length;
    const oldCount = h.old_range.end ? h.old_range.end - h.old_range.start + 1 : 0;
    const newCount = h.new_range.end ? h.new_range.end - h.new_range.start + 1 : 0;
    const range = `@@ −${h.old_range.start},${oldCount} +${h.new_range.start},${newCount} @@`;
    const flow = withFile ? groups[hunkGroup.get(key)]?.flow : null;
    const sameFile = flow && flow.file === f.new_path;
    const fileLink = withFile && !sameFile ? `<span class="file-link" data-goto-file="${fi}" title="${esc(f.new_path)}">${esc(shortPath(f.new_path))}</span>` : '';
    const testTag = h.test ? '<span class="tag test">test</span>' : '';
    // What the hunk touches leads; the raw @@ range is a quiet line reference.
    const onNew = newCount > 0;
    const [a, b] = onNew ? [h.new_range.start, h.new_range.end] : [h.old_range.start, h.old_range.end];
    const lines = `${onNew ? '' : 'old '}L${a}${b > a ? '–' + b : ''}`;
    const chips = hunkChips(h, fi, sameFile ? flow.name || groups[hunkGroup.get(key)].label : '');
    const head = `<div class="hunk-head${fileLink || chips || testTag ? '' : ' bare'}">${fileLink}<span class="hunk-chips">${chips}</span>${testTag}<span class="range" title="${range}">${lines}</span></div>`;
    const collapsed = isFolded(fi, hi);
    const body = collapsed
        ? `<div class="noise-row">${n} line${pl(n)} · ${S.sinceOn && seenBefore(key) ? 'reviewed before' : NOISE_LABEL[h.noise] || h.noise} <button class="link-btn" data-show-noise="${key}">show</button></div>`
        : (viewMode() === 'split' ? renderSplitRows(fi, h) : renderUnifiedRows(fi, h));
    return `<div class="hunk${h.noise ? ' is-noise' : ''}" id="h-${fi}-${hi}" data-hunk="${key}">${head}${body}</div>`;
}

// --- Moved code ---
function indexMoves() {
    const d = S.data;
    const all = [
        ...(d.cross_file?.moves || []).map(m => ({ name: m.renamed_to || m.name, was: m.renamed_to ? m.name : '', from: fileByPath.get(m.from_file), to: fileByPath.get(m.to_file), a: m.from_location, b: m.to_location })),
        ...d.results.flatMap((r, fi) => r.manifest.moved_code.map(m => ({ name: m.name, was: '', from: fi, to: fi, a: m.from_location, b: m.to_location }))),
    ].filter(m => m.from !== undefined && m.to !== undefined && m.a.line_start && m.b.line_start);
    // When a whole class moved, its methods don't need their own note.
    const inside = (x, y) => x !== y && x.from === y.from && x.to === y.to && x.a.line_start >= y.a.line_start && x.a.line_end <= y.a.line_end
        && x.b.line_start >= y.b.line_start && x.b.line_end <= y.b.line_end && (x.b.line_end - x.b.line_start < y.b.line_end - y.b.line_start);
    moves = all.filter(m => !all.some(o => inside(m, o)));
    for (const m of moves) {
        const was = splitLines(d.files[m.from].old_source).slice(m.a.line_start - 1, m.a.line_end), now = splitLines(d.files[m.to].new_source).slice(m.b.line_start - 1, m.b.line_end);
        m.rows = compareLines(was, now);
        // A blank line more or less isn't an edit.
        m.edits = m.rows ? m.rows.filter(r => r.kind !== 'context' && (r.kind === 'added' ? now[r.j] : was[r.i]).trim()).length : 0;
        // Its first added line in the diff, where the note about it goes.
        m.at = d.results[m.to].hunks.flatMap(h => h.changes).find(c => c.kind === 'added' && c.new_span?.start_line >= m.b.line_start && c.new_span.start_line <= m.b.line_end)?.new_span.start_line;
    }
}

/** What changed between two pieces of code, indentation aside. Null when they're too long to compare. */
function compareLines(a, b) {
    const n = a.length, m = b.length;
    if (n * m > 4e6) return null;
    const A = a.map(l => l.trim()), B = b.map(l => l.trim());
    const w = m + 1, len = new Uint16Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--)
        len[i * w + j] = A[i] === B[j] ? len[(i + 1) * w + j + 1] + 1 : Math.max(len[(i + 1) * w + j], len[i * w + j + 1]);
    const out = [];
    let i = 0, j = 0;
    while (i < n || j < m) {
        if (i < n && j < m && A[i] === B[j]) { out.push({ kind: 'context', i, j }); i++; j++; }
        else if (i < n && (j >= m || len[(i + 1) * w + j] >= len[i * w + j + 1])) out.push({ kind: 'removed', i: i++ });
        else out.push({ kind: 'added', j: j++ });
    }
    return out;
}

/** The note above code that moved here with edits. */
function movedNote(fi, line) {
    return moves.map((m, i) => {
        if (m.to !== fi || m.at !== line || !(m.edits || m.was || !m.rows)) return '';
        const from = `${m.from === m.to ? 'line ' : esc(shortPath(S.data.files[m.from].old_path)) + ':'}${m.a.line_start}`;
        return `<div class="moved-note"><span class="k-moved">⇄</span><span class="txt"><b>${esc(m.name)}</b> moved from ${from}${m.was ? `, was <b>${esc(m.was)}</b>` : ''}${m.rows ? `, ${m.edits ? `${m.edits} line${pl(m.edits)} edited` : 'otherwise unchanged'}` : ''}</span>
            ${m.rows && m.edits ? `<button class="link-btn" data-compare="${i}" aria-expanded="false">Compare</button>` : ''}</div>`;
    }).join('');
}

/** Open the comparison under its note. In unified view it replaces the rows it covers. */
function toggleCompare(btn) {
    const m = moves[+btn.dataset.compare], note = btn.closest('.moved-note'), open = btn.getAttribute('aria-expanded') !== 'true';
    btn.setAttribute('aria-expanded', String(open));
    btn.textContent = open ? 'Show as added' : 'Compare';
    if (open) note.insertAdjacentHTML('afterend', `<div class="moved-compare">${compareRows(m)}</div>`);
    else note.nextElementSibling.remove();
    if (viewMode() === 'split') { if (!open) return; btn.textContent = 'Close'; return; }
    note.closest('.hunk').querySelectorAll(':scope > .row.add, :scope > .moved-note').forEach(r => {
        const line = +(r.dataset.a || '').slice(1);
        if (line >= m.b.line_start && line <= m.b.line_end) r.classList.toggle('hidden', open);
    });
}

function compareRows(m) {
    const lang = fileLang(m.to);
    const changes = m.rows.map(r => ({
        kind: r.kind,
        content_old: r.i === undefined ? undefined : splitLines(S.data.files[m.from].old_source)[m.a.line_start - 1 + r.i],
        content_new: r.j === undefined ? undefined : splitLines(S.data.files[m.to].new_source)[m.b.line_start - 1 + r.j],
        old_span: r.i === undefined ? null : { start_line: m.a.line_start + r.i }, new_span: r.j === undefined ? null : { start_line: m.b.line_start + r.j },
    }));
    return renderUnifiedRows(m.to, { changes, compare: true }, m.from);
}

/** "moved, unchanged", with where to or from. */
function movedTag(c, fi) {
    const old = c.kind === 'removed', line = (old ? c.old_span : c.new_span)?.start_line;
    const m = moves.find(m => (old ? m.from : m.to) === fi && line >= (old ? m.a : m.b).line_start && line <= (old ? m.a : m.b).line_end);
    if (!m) return null;
    const other = old ? m.to : m.from, at = (old ? m.b : m.a).line_start;
    const path = old ? S.data.files[other].new_path : S.data.files[other].old_path;
    return { m, html: `moved ${old ? 'to' : 'from'} ${other === fi ? `line ${at}` : `${esc(baseName(path))}:${at}`}, unchanged`, title: `${path}:${at}` };
}

/** The class and label for a quiet line. `run` carries the last label, so a run of lines is labeled once. */
function rowNoise(c, run, fi) {
    if (S.sinceOn && !run.compare && S.last.lines.has(c)) {
        const at = 'seen' + c.kind;
        if (run.at === at || !(c.content_new ?? c.content_old ?? '').trim()) return [' noise', ''];
        run.at = at;
        return [' noise', '<span class="ntag">reviewed before</span>'];
    }
    if (!c.noise || !S.hideNoise) { run.at = ''; return ['', '']; }
    const blank = !(c.content_new ?? c.content_old ?? '').trim();
    const moved = c.noise === 'moved' ? movedTag(c, fi) : null;
    const at = c.kind + c.noise + (moved ? moves.indexOf(moved.m) : '');
    if (blank || run.at === at) return [' noise', ''];
    run.at = at;
    if (moved) return [' noise', `<span class="ntag" title="${esc(moved.title)}">${moved.html}</span>`];
    return [' noise', `<span class="ntag">${NOISE_LABEL[c.noise] || ''}</span>`];
}

function renderUnifiedRows(fi, h, oldFi = fi) {
    const lang = fileLang(fi);
    const seen = c => S.sinceOn && !h.compare && c.kind !== 'context' && S.last.lines.has(c);
    const items = collapseContext(h.changes, seen);
    const run = { at: '', compare: h.compare };
    let html = '';
    for (let i = 0; i < items.length; i++) {
        const it = items[i];
        if (it.type === 'gap') { run.at = ''; html += `<div class="expand" data-inline-expand>↕ ${it.count} ${it.changes.some(seen) ? 'reviewed or unchanged' : 'unchanged'} line${pl(it.count)}</div>`; html += `<div class="hidden" data-inline-lines>${it.changes.map(c => seen(c) ? seenRow(fi, c, lang, oldFi) : ctxRow(fi, c, lang)).join('')}</div>`; continue; }
        const c = it.change;
        if (c.kind === 'context') { run.at = ''; html += ctxRow(fi, c, lang); continue; }
        if (c.kind === 'removed') {
            const next = items[i + 1]?.change;
            const pairable = next && next.kind === 'added' && isSinglePair(items, i);
            const [ncls, ntag] = rowNoise(c, run, fi);
            // Inside a comparison there's nothing more to say about the move.
            const note = !h.compare && pairable ? movedNote(fi, next.new_span?.start_line) : '';
            if (pairable) {
                html += note;
                const wd = wordDiff(c.content_old || '', next.content_new || '');
                const [ncls2, ntag2] = rowNoise(next, run, fi);
                html += row('del' + ncls, c.old_span?.start_line, '', '−', wordHtml(oldFi, 'old', c.old_span?.start_line, c.content_old, wd, 'del', lang), ntag, 'o' + c.old_span?.start_line);
                html += row('add' + ncls2, '', next.new_span?.start_line, '+', wordHtml(fi, 'new', next.new_span?.start_line, next.content_new, wd, 'add', lang), ntag2, 'n' + next.new_span?.start_line);
                i++;
            } else {
                html += row('del' + ncls, c.old_span?.start_line, '', '−', hl(oldFi, 'old', c.old_span?.start_line, c.content_old, lang), ntag, 'o' + c.old_span?.start_line);
            }
        } else if (c.kind === 'added') {
            const [ncls, ntag] = rowNoise(c, run, fi);
            if (!h.compare) html += movedNote(fi, c.new_span?.start_line);
            html += row('add' + ncls, '', c.new_span?.start_line, '+', hl(fi, 'new', c.new_span?.start_line, c.content_new, lang), ntag, 'n' + c.new_span?.start_line);
        }
    }
    return html;
}

// Pair a removed line with the following added line only for 1:1 replacements.
function isSinglePair(items, i) {
    const prev = items[i - 1]?.change, after = items[i + 2]?.change;
    return (!prev || prev.kind !== 'removed') && (!after || after.kind !== 'added');
}

function seenRow(fi, c, lang, oldFi) {
    const old = c.kind === 'removed', line = (old ? c.old_span : c.new_span)?.start_line;
    return row(`${old ? 'del' : 'add'} noise`, old ? line : '', old ? '' : line, old ? '−' : '+', hl(old ? oldFi : fi, old ? 'old' : 'new', line, old ? c.content_old : c.content_new, lang), '', (old ? 'o' : 'n') + line);
}
function ctxRow(fi, c, lang) {
    return row('ctx', c.old_span?.start_line, c.new_span?.start_line, ' ', hl(fi, 'new', c.new_span?.start_line, c.content_new ?? c.content_old, lang), '', 'n' + c.new_span?.start_line);
}

function row(cls, oldLn, newLn, prefix, code, tag, anchor) {
    return `<div class="row ${cls}" data-a="${anchor || ''}"><span class="gl">${oldLn || ''}</span><span class="gl">${newLn || ''}</span><span class="pf">${prefix}</span><span class="cd">${code}</span>${tag || ''}</div>`;
}

function renderSplitRows(fi, h) {
    const lang = fileLang(fi);
    const rows = [];
    const ch = h.changes;
    let i = 0;
    while (i < ch.length) {
        const c = ch[i];
        if (c.kind === 'context') { rows.push({ l: c, r: c, t: 'ctx' }); i++; continue; }
        if (c.kind === 'removed' || c.kind === 'added') {
            const dels = [], adds = [];
            while (i < ch.length && ch[i].kind === 'removed') dels.push(ch[i++]);
            while (i < ch.length && ch[i].kind === 'added') adds.push(ch[i++]);
            const n = Math.max(dels.length, adds.length);
            for (let k = 0; k < n; k++) rows.push({ l: dels[k] || null, r: adds[k] || null, t: 'chg' });
            continue;
        }
        i++;
    }
    // Collapse long context runs.
    const seen = c => !c || S.last.lines.has(c);
    const quiet = r => S.sinceOn && r.t !== 'ctx' && seen(r.l) && seen(r.r);
    const keep = rows.map(r => r.t !== 'ctx' && !quiet(r));
    const out = [];
    for (let k = 0; k < rows.length; k++) {
        const near = keep.slice(Math.max(0, k - 3), k + 4).some(Boolean);
        out.push(near || rows.length < 12 ? rows[k] : null);
    }
    let html = '', hidden = [];
    const flush = () => {
        if (!hidden.length) return;
        html += `<div class="expand" data-inline-expand>↕ ${hidden.length} ${hidden.some(quiet) ? 'reviewed or unchanged' : 'unchanged'} line${pl(hidden.length)}</div><div class="hidden" data-inline-lines>${hidden.map(r => splitRow(fi, r, lang)).join('')}</div>`;
        hidden = [];
    };
    out.forEach((r, k) => { if (r) { flush(); if (r.r?.kind === 'added') html += movedNote(fi, r.r.new_span?.start_line); html += splitRow(fi, r, lang); } else hidden.push(rows[k]); });
    flush();
    return html;
}

function splitRow(fi, r, lang) {
    const L = r.l, R = r.r;
    if (r.t === 'ctx') {
        const code = hl(fi, 'new', R.new_span?.start_line, R.content_new ?? R.content_old, lang);
        return `<div class="row ctx" data-a="n${R.new_span?.start_line}"><span class="gl">${L.old_span?.start_line || ''}</span><span class="pf"></span><span class="cd">${code}</span><span class="gl mid">${R.new_span?.start_line || ''}</span><span class="pf"></span><span class="cd">${code}</span></div>`;
    }
    const wd = L && R ? wordDiff(L.content_old || '', R.content_new || '') : null;
    const left = L ? (wd ? wordHtml(fi, 'old', L.old_span?.start_line, L.content_old, wd, 'del', lang) : hl(fi, 'old', L.old_span?.start_line, L.content_old, lang)) : '';
    const right = R ? (wd ? wordHtml(fi, 'new', R.new_span?.start_line, R.content_new, wd, 'add', lang) : hl(fi, 'new', R.new_span?.start_line, R.content_new, lang)) : '';
    const noisy = S.hideNoise && (!L || L.noise) && (!R || R.noise);
    const lc = L ? 'l-del' : 'empty', rc = R ? 'r-add' : 'empty';
    const anchor = R ? 'n' + R.new_span?.start_line : 'o' + L.old_span?.start_line;
    return `<div class="row${noisy ? ' noise' : ''}" data-a="${anchor}"><span class="gl ${lc}">${L?.old_span?.start_line || ''}</span><span class="pf ${lc}">${L ? '−' : ''}</span><span class="cd ${lc}">${left}</span><span class="gl mid ${rc}">${R?.new_span?.start_line || ''}</span><span class="pf ${rc}">${R ? '+' : ''}</span><span class="cd ${rc}">${right}</span></div>`;
}

/** Keep 3 lines around each change. Longer runs become an expander, and so do lines `quiet` says were reviewed before. */
function collapseContext(changes, quiet = () => false) {
    const keep = new Uint8Array(changes.length);
    changes.forEach((c, i) => {
        if (c.kind !== 'context' && !quiet(c)) for (let j = Math.max(0, i - 3); j <= Math.min(changes.length - 1, i + 3); j++) keep[j] = 1;
    });
    const out = [];
    for (let i = 0; i < changes.length;) {
        if (keep[i]) { out.push({ type: 'change', change: changes[i++] }); continue; }
        const start = i;
        while (i < changes.length && !keep[i]) i++;
        const run = changes.slice(start, i);
        if (run.length <= 4) run.forEach(c => out.push({ type: 'change', change: c }));
        else out.push({ type: 'gap', count: run.length, changes: run });
    }
    return out;
}

const GAP_STEP = 20;

/** Reveal unchanged lines in a gap: `down` from its top, `up` from its bottom, or `all`. */
function expandGap(el, dir = 'all') {
    const fi = +el.dataset.expand, from = +el.dataset.from, to = +el.dataset.to, delta = +el.dataset.delta;
    const lines = splitLines(S.data.files[fi].new_source);
    const lang = fileLang(fi);
    const rows = (a, b) => {
        let html = '';
        for (let n = a; n <= b; n++) {
            const code = hl(fi, 'new', n, lines[n - 1] ?? '', lang);
            html += viewMode() === 'split'
                ? `<div class="row ctx"><span class="gl">${n + delta}</span><span class="pf"></span><span class="cd">${code}</span><span class="gl mid">${n}</span><span class="pf"></span><span class="cd">${code}</span></div>`
                : row('ctx', n + delta, n, ' ', code, '', 'n' + n);
        }
        return html;
    };
    const MAX_ALL = 400; // very long gaps still open in chunks
    if (dir === 'down' || (dir === 'all' && to - from + 1 > MAX_ALL)) {
        const end = Math.min(to, from + (dir === 'down' ? GAP_STEP : MAX_ALL) - 1);
        el.insertAdjacentHTML('beforebegin', rows(from, end));
        if (end < to) el.insertAdjacentHTML('beforebegin', expandRow(fi, end + 1, to, delta));
    } else if (dir === 'up') {
        const start = Math.max(from, to - GAP_STEP + 1);
        if (start > from) el.insertAdjacentHTML('beforebegin', expandRow(fi, from, start - 1, delta));
        el.insertAdjacentHTML('beforebegin', rows(start, to));
    } else {
        el.insertAdjacentHTML('beforebegin', rows(from, to));
    }
    el.remove();
}

// --- Navigation ---
function navigable() {
    return order.filter(k => {
        const [fi, hi] = k.split(':').map(Number);
        const h = S.data.results[fi].hunks[hi];
        return !(S.hideNoise && h.noise) && !(S.sinceOn && seenBefore(k)) && (!S.focus || S.focus.keys.has(sectionOf(k)));
    });
}

function navigateChange(dir) {
    const list = navigable();
    if (!list.length) { toast('No changes to navigate' + (S.hideNoise ? ' (mechanical changes are hidden, press m)' : '')); return; }
    // Continue from the hunk nearest the top of the viewport.
    let idx = list.indexOf(order[S.currentHunk]);
    if (idx < 0 && S.currentHunk >= 0) {
        // The current change is folded, so continue from its place in the list.
        const after = list.findIndex(k => order.indexOf(k) > S.currentHunk);
        idx = after < 0 ? list.length - (dir > 0 ? 1 : 0) : dir > 0 ? after - 1 : after;
    } else if (idx < 0) idx = dir > 0 ? -1 : list.length;
    const next = Math.max(0, Math.min(list.length - 1, idx + dir));
    const [fi, hi] = list[next].split(':').map(Number);
    revealHunk(fi, hi, null, false);
    S.currentHunk = order.indexOf(list[next]);
    updateNavCounter();
}

/** Make a change the current one. The scroll observer waits, since it can't see folded changes and would pick another. */
let holdUntil = 0;
function setCurrent(idx) {
    S.currentHunk = idx;
    holdUntil = performance.now() + (instantScroll ? 150 : 700);
    updateNavCounter();
}

function onHunkVisible(entries) {
    if (performance.now() < holdUntil) return;
    // After a jump several come into view at once. The one being read is the topmost.
    const top = entries.filter(en => en.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0];
    const idx = top ? order.indexOf(top.target.dataset.hunk) : -1;
    if (idx >= 0) { S.currentHunk = idx; updateNavCounter(); }
}

function updateNavCounter() {
    const list = navigable();
    const hidden = (S.focus ? order.filter(k => S.focus.keys.has(sectionOf(k))).length : order.length) - list.length;
    const cur = list.indexOf(order[S.currentHunk]);
    const folded = S.sinceOn ? 'earlier or mechanical' : 'mechanical';
    document.getElementById('nav-counter').textContent = list.length
        ? `${cur >= 0 ? `Change ${cur + 1} of ${list.length}` : `${list.length} change${pl(list.length)}`}`
        : (hidden ? `${hidden} ${folded} change${pl(hidden)} hidden` : 'No changes');
    document.getElementById('nav-counter').title = hidden && list.length ? `${hidden} ${folded} change${hidden === 1 ? ' is' : 's are'} folded (${S.sinceOn ? 'Esc' : 'm'} shows them)` : '';
    const k = order[S.currentHunk];
    document.getElementById('nav-location').textContent = k ? S.data.files[+k.split(':')[0]].new_path : '';
    markCurrent();
    syncUrl();
}

/** Show where the reader is: the current hunk, and its file or section in the sidebar. */
function markCurrent() {
    const k = order[S.currentHunk];
    if (!k) return;
    const [fi, hi] = k.split(':').map(Number);
    const hunk = document.getElementById(`h-${fi}-${hi}`);
    if (!hunk?.classList.contains('current')) {
        document.querySelectorAll('.hunk.current').forEach(h => h.classList.remove('current'));
        hunk?.classList.add('current');
    }
    const shows = sidebarShows();
    const row = shows === 'files' ? document.querySelector(`.tree-file[data-fi="${fi}"]`)
        : shows === 'groups' ? document.querySelector(`.toc-group[data-gi="${hunkGroup.get(k)}"] > .toc-head`)
        : null;
    if (!row || row.classList.contains('current')) return;
    document.querySelectorAll('#toc-content .current').forEach(r => r.classList.remove('current'));
    row.classList.add('current');
    // Keep it in view inside the sidebar, without scrolling the page.
    const box = document.getElementById('toc-content');
    const r = row.getBoundingClientRect(), b = box.getBoundingClientRect();
    if (r.top < b.top + 8) box.scrollTop -= b.top + 8 - r.top;
    else if (r.bottom > b.bottom - 8) box.scrollTop += r.bottom - (b.bottom - 8);
}

// --- Focus ---
/** Show only these sections. Keys look like 'g3' or 'f2'. */
function setFocus(keys, label) {
    S.focus = { keys: new Set(keys), label };
    applyFocus();
    const first = document.getElementById('s-' + keys[0]);
    if (first?.classList.contains('collapsed')) { first.classList.remove('collapsed'); S.collapsedSections.delete(keys[0]); }
    if (first) renderSectionBody(first);
    window.scrollTo({ top: 0 });
    setCurrent(order.findIndex(k => S.focus.keys.has(sectionOf(k))));
}
function clearFocus() {
    if (!S.focus) return;
    if (S.focus.since) { showSince(false); return; }
    const k = order[S.currentHunk], key = k ? sectionOf(k) : [...S.focus.keys][0];
    S.focus = sinceFocus();
    applyFocus();
    const section = document.getElementById('s-' + key);
    if (section) { renderAbove(section); section.scrollIntoView({ block: 'start' }); }
    setCurrent(S.currentHunk);
}
function applyFocus() {
    document.body.classList.toggle('focused', !!S.focus);
    document.body.classList.toggle('since', !!S.focus?.since);
    document.querySelectorAll('#diff-scroll > .section').forEach(s => s.classList.toggle('in-focus', !!S.focus?.keys.has(s.dataset.key)));
    document.getElementById('focus-bar').innerHTML = S.focus
        ? `<span>Showing only ${S.focus.since ? esc(S.focus.label) : `<b>${esc(S.focus.label)}</b>`}</span><button class="plain-btn" data-action="clear-focus" title="Show everything (Esc)">Show everything</button>`
        : S.last ? `<span>${S.last.fresh} change${pl(S.last.fresh)} new since your last review, ${ago(S.last.at)}</span><button class="plain-btn" data-action="since">Show only what's new</button>` : '';
}
/** The section a change is shown in. */
function sectionOf(k) { return grouped() ? 'g' + hunkGroup.get(k) : 'f' + k.split(':')[0]; }
function sectionLabel(key) { return key[0] === 'g' ? groups[+key.slice(1)].label.replace(/`/g, '') : S.data.files[+key.slice(1)].new_path; }
function focusOne(key) { setFocus([key], sectionLabel(key)); }
/** Going to a section outside the focus moves the focus there. */
function bringIntoFocus(section) {
    if (!S.focus || S.focus.keys.has(section.dataset.key)) return;
    if (!S.focus.since) { focusOne(section.dataset.key); return; }
    S.sinceOn = false; S.focus = null;
    applyFocus();
}

// --- Since your last review ---
/** What's in front of the reviewer now, to tell later what's new. */
function checkpoint() {
    const lines = [...lineSigs().values()];
    return { at: Math.floor(Date.now() / 1000), hunks: [...new Set(sigs.values())], lines: lines.length > 40000 ? [] : lines };
}
const lineText = c => c.content_new ?? c.content_old ?? '';
/** Each changed line, by its text and the lines around it, so the same text somewhere else is another line. */
function lineSigs() {
    const out = new Map();
    S.data.results.forEach((r, fi) => r.hunks.forEach(h => {
        const full = h.changes.filter(c => lineText(c).trim());
        const at = new Map(full.map((c, i) => [c, i]));
        for (const c of h.changes) {
            if (c.kind === 'context') continue;
            const i = at.get(c), near = i === undefined ? [] : [full[i - 1], full[i + 1]].map(x => x ? x.kind[0] + lineText(x) : '');
            out.set(c, hashText([S.data.files[fi].new_path, c.kind[0] + lineText(c), ...near].join('\n')));
        }
    }));
    return out;
}
/** The changed lines that were there at the last review. When it isn't clear which ones were, they count as new. */
function seenLines(saved, hunks) {
    const count = list => list.reduce((m, x) => m.set(x, (m.get(x) || 0) + 1), new Map());
    const now = lineSigs(), before = count(saved), after = count([...now.values()]), out = new Set();
    S.data.results.forEach((r, fi) => r.hunks.forEach((h, hi) => {
        const changed = h.changes.filter(c => now.has(c)), same = new Set(changed.filter(c => after.get(now.get(c)) <= (before.get(now.get(c)) || 0)));
        // Something is different here, a deleted line for example. Show all of it when no line says what.
        const clear = changed.some(c => lineText(c).trim() && !same.has(c));
        if (clear || hunks.has(sigs.get(fi + ':' + hi))) same.forEach(c => out.add(c));
    }));
    return out;
}

/** Take up the last finished review, if this one has something it didn't. */
function loadLast() {
    const seen = S.progress.seen;
    S.last = null;
    if (!seen) return;
    const hunks = new Set(seen.hunks), all = [...sigs.values()], fresh = all.filter(x => !hunks.has(x)).length;
    // Nothing in common (a rewrite, say) is a new review.
    if (fresh && fresh < all.length) S.last = { at: seen.at, hunks, lines: seenLines(seen.lines, hunks), fresh };
}
function seenBefore(k) { return !!S.last && S.last.hunks.has(sigs.get(k)); }

function sinceFocus() {
    if (!S.sinceOn) return null;
    const keys = new Set([...sigs.keys()].filter(k => !seenBefore(k)).map(sectionOf));
    return keys.size ? { keys, since: true, label: `what's new since your last review, ${ago(S.last.at)}` } : null;
}
function showSince(on) {
    S.sinceOn = on;
    S.focus = sinceFocus();
    S.expandedNoise.clear();
    S.currentHunk = -1;
    renderOverview(); renderMain();
    window.scrollTo({ top: 0 });
}

function finishReview() {
    const { total, done } = progress(), left = total - done, what = progress().bySection ? 'section' : 'file';
    const finish = () => {
        for (const x of sigs.values()) S.progress.v[x] = 1;
        S.data.files.forEach((_, i) => unitSigs('f', i).forEach(x => { S.progress.v[x] = 1; }));
        groups.forEach((_, i) => unitSigs('g', i).forEach(x => { S.progress.v[x] = 1; }));
        saveProgress();
        foldSections();
        renderHeader(); renderOverview(); renderSidebar(); renderMain();
        window.scrollTo({ top: 0 });
        toast('Review finished. Next time, only what\'s new is shown.', 'ok');
    };
    if (!left) { finish(); return; }
    showDialog({
        title: 'Finish this review?',
        body: `<p>${left} ${what}${pl(left)} ${left === 1 ? 'isn\'t' : 'aren\'t'} marked as viewed. Finishing marks ${left === 1 ? 'it' : 'them'} too. When the change is updated, you'll see only what's new.</p>`,
        actions: [{ label: 'Keep reviewing' }, { label: 'Finish review', primary: true, onClick: finish }],
    });
}

/** Render the lazily rendered sections above `section`, so a scroll to it lands where it stays. */
function renderAbove(section) {
    for (const b of document.querySelectorAll('.section-body[data-pending]')) {
        const s = b.closest('.section');
        if (s !== section && !s.classList.contains('collapsed') && (!S.focus || s.classList.contains('in-focus')) && (s.compareDocumentPosition(section) & Node.DOCUMENT_POSITION_FOLLOWING)) renderSectionBody(s);
    }
}

/** Scroll to a hunk (rendering and un-collapsing whatever is needed). */
function revealHunk(fi, hi, line, flash = true, side = 'new') {
    const secKey = grouped() ? 'g' + hunkGroup.get(fi + ':' + hi) : 'f' + fi;
    const section = document.getElementById('s-' + secKey);
    if (!section) return;
    if (section.classList.contains('collapsed')) { section.classList.remove('collapsed'); S.collapsedSections.delete(secKey); }
    bringIntoFocus(section);
    renderAbove(section);
    renderSectionBody(section);
    let el = document.getElementById(`h-${fi}-${hi}`);
    if (!el) return;
    const key = fi + ':' + hi;
    if (el.querySelector('.noise-row')) {
        S.expandedNoise.add(key);
        el.outerHTML = renderHunk(fi, hi, grouped());
        el = document.getElementById(`h-${fi}-${hi}`);
        hunkObserver?.observe(el);
    }
    el.closest('.noise-run')?.classList.add('open');
    let target = el;
    if (line) {
        const rowEl = el.querySelector(`[data-a="${side === 'old' ? 'o' : 'n'}${line}"]`);
        if (rowEl) {
            if (rowEl.parentElement?.hasAttribute('data-inline-lines')) { rowEl.parentElement.classList.remove('hidden'); rowEl.parentElement.previousElementSibling?.remove(); }
            target = rowEl;
            document.querySelectorAll('.row.target').forEach(r => r.classList.remove('target'));
            rowEl.classList.add('target');
        }
    }
    // A section's first hunk comes with its intro (what calls it, how it's tested): keep that in view.
    const intro = section.querySelector('.group-intro');
    if (target === el && intro && section.querySelector('.hunk') === el) target = intro;
    target.scrollIntoView({ block: target === el || target === intro ? 'start' : 'center', behavior: scrollBehavior() });
    if (flash) { el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash'); }
    const idx = order.indexOf(key);
    if (idx >= 0) setCurrent(idx);
}

function jumpToEntry(id) {
    const e = E.get(id);
    const hs = entryHunks.get(id);
    if (hs && hs.length) { revealHunk(hs[0].fi, hs[0].hi, e?.line, true, e?.side); closeMobileSidebar(); return; }
    if (e && e.fi >= 0) { jumpToFile(e.fi, e.line); return; }
    if (e?.path && checkItems().facts.some(x => x.id === id)) { showFinding(id); return; }
    toast(e?.path ? `${e.path}${e.line ? ':' + e.line : ''} is not part of this diff.` : 'This change has no location in the diff.');
}

function jumpToFile(fi, line) {
    closeMobileSidebar();
    if (line) {
        const hi = findHunkAt(fi, line, 'new');
        if (hi >= 0) { revealHunk(fi, hi, line); return; }
    }
    if (S.mode !== 'files') setMode('files');
    const section = document.getElementById('s-f' + fi);
    if (!section) return;
    section.classList.remove('collapsed'); S.collapsedSections.delete('f' + fi);
    bringIntoFocus(section);
    renderAbove(section);
    renderSectionBody(section);
    section.scrollIntoView({ block: 'start', behavior: scrollBehavior() });
    setCurrent(order.findIndex(k => k.startsWith(fi + ':')));
    if (line) toast(`Line ${line} is unchanged. Use “Show unchanged lines” in the file to see it.`);
}

function currentFileIdx() {
    const k = order[S.currentHunk];
    if (k) return +k.split(':')[0];
    // Fall back to the first file section in view.
    for (const s of document.querySelectorAll('.section[data-key^="f"]')) {
        const r = s.getBoundingClientRect();
        if (r.bottom > 120) return +s.dataset.key.slice(1);
    }
    return -1;
}

function jumpSection(dir) {
    if (S.focus?.keys.size === 1) {
        const all = [...document.querySelectorAll('#diff-scroll > .section')].map(s => s.dataset.key);
        const next = all[all.indexOf([...S.focus.keys][0]) + dir];
        if (next) focusOne(next);
        return;
    }
    const sections = [...document.querySelectorAll('.section')].filter(s => s.offsetParent);
    const top = 100;
    let idx = sections.findIndex(s => s.getBoundingClientRect().top > top + 2);
    if (idx < 0) idx = sections.length;
    const target = dir > 0 ? sections[idx] : sections[Math.max(0, idx - 2)];
    target?.scrollIntoView({ block: 'start', behavior: scrollBehavior() });
}

// --- Progress ---
// Kept per change, by what the change says. A file or a section is viewed when all its changes are. So every
// view agrees, a change that's edited needs another look by itself, and one that only moved down doesn't.
let sigs = new Map(); // "fi:hi" → the change's signature

function hashText(str) {
    let a = 0xdeadbeef, b = 0x41c6ce57;
    for (let i = 0; i < str.length; i++) {
        const c = str.charCodeAt(i);
        a = Math.imul(a ^ c, 2654435761); b = Math.imul(b ^ c, 1597334677);
    }
    a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
    b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
    return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
}

function signChanges() {
    sigs = new Map();
    const same = new Map();
    S.data.results.forEach((r, fi) => r.hunks.forEach((h, hi) => {
        // With two lines on each side, so the same edit somewhere else is another change.
        const lines = h.changes.filter(c => c.kind !== 'context' || (c.content_new ?? c.content_old ?? '').trim());
        const at = lines.flatMap((c, i) => c.kind === 'context' ? [] : [i]);
        const near = lines.slice(Math.max(0, at[0] - 2), at[at.length - 1] + 3);
        const sig = hashText(S.data.files[fi].new_path + '\n' + near.map(c => c.kind[0] + (c.content_new ?? c.content_old ?? '')).join('\n'));
        same.set(sig, [...(same.get(sig) || []), fi + ':' + hi]);
    }));
    // When some look just alike, another one makes them all new, since there's no telling which it is.
    for (const [sig, keys] of same) keys.forEach((k, n) => sigs.set(k, keys.length > 1 ? `${sig}.${n + 1}of${keys.length}` : sig));
}

/** The signatures a file ('f') or section ('g') stands for. One without changes to show gets its own. */
function unitSigs(kind, i) {
    if (kind === 'f') {
        const f = S.data.files[i], n = S.data.results[i].hunks.length;
        return n ? Array.from({ length: n }, (_, hi) => sigs.get(i + ':' + hi)) : [hashText(['file', f.old_path, f.new_path, f.status, f.old_source, f.new_source].join('\n'))];
    }
    let hs = groupHunks(i);
    // Its lines are shown in another section, so viewing them there counts here.
    if (!hs.length) hs = [...new Map(groups[i].ids.flatMap(id => entryHunks.get(id) || []).map(h => [h.fi + ':' + h.hi, h])).values()];
    return hs.length ? hs.map(({ fi, hi }) => sigs.get(fi + ':' + hi)) : [hashText(['section', groups[i].key, ...groups[i].ids.map(id => E.get(id)?.text)].join('\n'))];
}
const unitKey = (kind, i) => kind === 'f' ? 'f:' + S.data.files[i].new_path : 'g:' + groups[i].key;

/** 'on' (all viewed), 'part' or ''. */
function viewState(kind, i) {
    const all = unitSigs(kind, i), n = all.filter(x => S.progress.v[x]).length;
    return n === all.length ? 'on' : n ? 'part' : '';
}
function isViewed(kind, i) { return viewState(kind, i) === 'on'; }

const CHANGED_TAG = '<span class="tag changed" title="You had viewed all of this. Some of it is new or changed since">changed since viewed</span>';
/** It was fully viewed before and has changed since. */
function changedSince(kind, i) { return !!S.progress.done[unitKey(kind, i)] && !isViewed(kind, i); }

/** The repository and what's being compared, so the key stays the same when the code changes. */
function reviewKey() {
    const src = S.data.source || {};
    return [src.repo || '', (src.label || '').replace(/ \(with uncommitted\)$/, '') || S.data.files.map(f => f.new_path).join(',').slice(0, 400)].join('|');
}

function loadProgress() {
    signChanges();
    const saved = S.data.progress || store.get('progress:' + reviewKey(), null);
    S.progress = { v: {}, done: {}, checked: {}, ...saved };
    loadLast();
    if (saved) return;
    // Marks from before 0.7, kept per file with the file list as the key.
    const old = sourceKey(), viewed = store.get('viewed:' + old, {}), checked = store.get('checked:' + old, {});
    S.data.files.forEach((f, fi) => { if (viewed[f.new_path] && viewed[f.new_path] === fileSignature(fi)) unitSigs('f', fi).forEach(x => { S.progress.v[x] = 1; }); });
    const { facts, notes } = checkItems();
    for (const x of [...facts, ...notes]) if (checked[x.oldKey || x.key]) S.progress.checked[x.key] = true;
}

let progressTimer = 0;
function saveProgress() {
    // Remember what's complete, to say when it has changed later.
    S.data.files.forEach((_, i) => { if (isViewed('f', i)) S.progress.done[unitKey('f', i)] = 1; });
    if (grouped()) groups.forEach((_, i) => { if (isViewed('g', i)) S.progress.done[unitKey('g', i)] = 1; });
    // When everything is viewed the review is finished, and the next one starts from here.
    if (sigs.size && [...sigs.values()].every(x => S.progress.v[x])) S.progress.seen = checkpoint();
    store.set('progress:' + reviewKey(), S.progress);
    if (S.static) return;
    // The server keeps it too, since browser storage is separate for each port.
    clearTimeout(progressTimer);
    progressTimer = setTimeout(sendProgress, 300);
}
function sendProgress() {
    clearTimeout(progressTimer);
    progressTimer = 0;
    return postJson('/api/progress', { progress: S.progress, review: S.data.review }, { keepalive: true }).catch(() => {});
}
window.addEventListener('pagehide', () => { if (progressTimer) sendProgress(); });

/** Fold what's viewed, and generated or binary files. */
function foldSections() {
    S.collapsedSections = new Set();
    S.data.files.forEach((f, fi) => { if (f.binary || S.data.results[fi].review.generated || isViewed('f', fi)) S.collapsedSections.add('f' + fi); });
    groups.forEach((_, gi) => { if (isViewed('g', gi)) S.collapsedSections.add('g' + gi); });
}

/** How marks were checked before 0.7. */
function fileSignature(fi) {
    let h = 0;
    for (const hunk of S.data.results[fi].hunks) for (const c of hunk.changes) {
        const s = (c.kind[0]) + (c.content_new ?? c.content_old ?? '');
        for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
    }
    return String(h);
}

/** Mark a file ('f') or a section ('g') as viewed, or not. */
function setViewed(kind, i, on) {
    for (const x of unitSigs(kind, i)) { if (on) S.progress.v[x] = 1; else delete S.progress.v[x]; }
    if (!on) {
        // Taking a mark back isn't the code changing.
        delete S.progress.done[unitKey(kind, i)];
        if (kind === 'g') for (const { fi } of groupHunks(i)) delete S.progress.done[unitKey('f', fi)];
        else for (const k of Object.keys(S.progress.done)) if (k[0] === 'g') delete S.progress.done[k];
    }
    saveProgress();
    const key = kind + i, section = document.getElementById('s-' + key);
    on ? S.collapsedSections.add(key) : S.collapsedSections.delete(key);
    if (section) {
        section.classList.toggle('viewed', on);
        section.classList.toggle('collapsed', on);
        if (on) section.querySelector('.section-head .tag.changed')?.remove();
        else renderSectionBody(section);
        const cb = section.querySelector('[data-viewed]');
        if (cb) cb.checked = on;
        if (on && section.getBoundingClientRect().top < 0) section.scrollIntoView({ block: 'start' });
    }
    syncSections();
    renderProgress();
    if (sidebarShows() !== 'changes') renderSidebar();
}

/** Sections can share a change, so marking one can finish another. */
function syncSections() {
    document.querySelectorAll('#diff-scroll > .section').forEach(s => {
        const key = s.dataset.key;
        if (!key) return;
        const on = isViewed(key[0], +key.slice(1));
        if (s.classList.contains('viewed') === on) return;
        s.classList.toggle('viewed', on);
        s.classList.toggle('collapsed', on);
        on ? S.collapsedSections.add(key) : S.collapsedSections.delete(key);
        const cb = s.querySelector('[data-viewed]');
        if (cb) cb.checked = on;
        if (on) s.querySelector('.section-head .tag.changed')?.remove();
        else renderSectionBody(s);
    });
}

/** The section being read: the current change's, else the one at the top of the screen. */
function currentGroupIdx() {
    const k = order[S.currentHunk];
    if (k && hunkGroup.has(k)) return hunkGroup.get(k);
    const secs = [...document.querySelectorAll('.section[id^="s-g"]')];
    const above = secs.filter(s => s.getBoundingClientRect().top <= 140);
    const sec = above[above.length - 1] || secs[0];
    return sec ? +sec.id.slice(3) : -1;
}

function jumpToGroup(gi, instant = false) {
    const section = document.getElementById('s-g' + gi);
    if (!section) return;
    if (section.classList.contains('collapsed') && !isViewed('g', gi)) {
        section.classList.remove('collapsed'); S.collapsedSections.delete('g' + gi);
    }
    bringIntoFocus(section);
    renderAbove(section);
    renderSectionBody(section);
    section.scrollIntoView({ block: 'start', behavior: instant ? 'auto' : scrollBehavior() });
    const first = groupHunks(gi)[0];
    if (first) setCurrent(order.indexOf(first.fi + ':' + first.hi));
}

// --- LLM analysis ---
/** No LLM yet: how to set one up. Keys stay in the user's environment; the viewer never asks for one. */
/** How to set up an LLM. `forLearn`: opened from Learn, which continues there once one is found. */
function showSetup(note = '', forLearn = false) {
    const setup = S.data.capabilities?.llm_setup || {};
    const cmd = c => `<div class="cmd"><code>${esc(c)}</code><button class="copy-btn" data-copy="${esc(c)}" title="Copy" aria-label="Copy">${IC.copy}</button></div>`;
    const claude = setup.claude === 'logged_out'
        ? `<li><b>Claude Code</b> is installed but not logged in. Log in, then check again:${cmd('claude auth login')}</li>`
        : `<li><b><a href="https://claude.com/claude-code" target="_blank" rel="noopener">Claude Code</a></b>: perspica uses its login, no API key needed. Install it and log in, then check again:${cmd('claude auth login')}</li>`;
    showDialog({
        title: forLearn ? 'Set up an LLM for Learn' : 'Set up the analysis',
        body: `<p class="muted">${forLearn
            ? 'Learn needs an LLM: it finds the concepts behind the change and writes the lessons and quizzes. The rest of perspica works without one.'
            : 'Optional. With an LLM, perspica groups the changes by what they\'re for, rates how risky each group is and writes a summary. Everything else works without one.'}</p>
            <ol class="setup">
                ${claude}
                <li><b>An API key</b>: add it to your shell profile (<code>~/.zshrc</code> or <code>~/.bashrc</code>), open a new terminal and run perspica again:${cmd('export ANTHROPIC_API_KEY=sk-ant-…')}<span class="muted">or <code>OPENAI_API_KEY</code></span></li>
                <li><b>A local model</b>: ${setup.ollama_no_model ? 'Ollama is running but has no model yet. Download one' : `install <a href="https://ollama.com" target="_blank" rel="noopener">Ollama</a> and download a model`}, then check again:${cmd(`ollama pull ${setup.ollama_suggested || 'gemma4:12b'}`)}<span class="muted">Needs about 16 GB of RAM; slower than a hosted model.</span></li>
            </ol>
            ${note ? `<p class="setup-note">${esc(note)}</p>` : ''}`,
        actions: [
            { label: 'Close' },
            { label: 'Check again', primary: true, busy: 'Checking…', onClick: () => checkForLlm(forLearn) },
        ],
    });
}

async function checkForLlm(forLearn = false) {
    try {
        const resp = await postJson('/api/llm/check', {});
        const cap = await resp.json();
        if (!resp.ok) throw new Error(cap.error || `HTTP ${resp.status}`);
        S.data.capabilities = cap;
        renderHeader();
        if (!cap.llm) { showSetup(cap.llm_setup?.claude === 'logged_out' ? 'Claude Code still isn\'t logged in.' : 'Still no LLM found. A new API key needs a restart of perspica.', forLearn); return; }
        renderOverview(); renderSidebar();
        if (forLearn) {
            toast(`Found ${cap.llm}.`);
            const c = currentConcept();
            if (c && !c.lesson) runLearn(c.id); else if (!learnData()) startLearn(); else renderLearn();
            return;
        }
        toast(`Found ${cap.llm}. Ready to analyze.`);
        startAnalysis();
    } catch (e) {
        showSetup(`Couldn't check: ${e.message}`, forLearn);
    }
}

function startAnalysis() {
    if (S.running) return;
    const cap = S.data.capabilities || {};
    if (!cap.llm) { showSetup(); return; }
    const models = cap.models || [];
    const saved = store.get('analysis', {});
    const model = saved.model && (models.some(m => m.id === saved.model) || !models.length) ? saved.model : cap.model;
    const depth = saved.depth === 'thorough' ? 'thorough' : 'standard';
    const modelField = modelFieldHtml('an-model', model);
    const reqs = S.data.source?.sessions?.requirements?.length || 0;
    // When it's bigger than what's sent by default, say how big and offer to send all of it.
    const over = cap.context_budget && cap.context_chars > cap.context_budget;
    const tokens = n => `about ${Math.round(n / 4000)}K tokens`;
    const sizeNote = over ? `<div class="size-note">
            <p>This change has <b>${cap.context_chars.toLocaleString()}</b> characters of changed code. By default ${esc(cap.llm)} gets the first ${cap.context_budget.toLocaleString()} (${tokens(cap.context_budget)}), and the model is told what it can't see.</p>
            <label class="check"><input type="checkbox" id="an-full"> Send all of it (${tokens(cap.context_chars)})</label>
        </div>` : '';
    const option = (value, title, desc) => `<label class="choice"><input type="radio" name="an-depth" value="${value}"${depth === value ? ' checked' : ''}><span><b>${title}</b><span class="choice-desc">${desc}</span><span class="choice-time" data-time="${value}"></span></span></label>`;
    showDialog({
        title: hasLlmGroups() ? 'Re-analyze this change' : 'Analyze this change',
        body: `<p class="muted">Groups the changes by what they're for, rates how risky each group is, and writes a short summary${reqs ? ', and marks which work you asked for and which the agent decided on its own' : ''}.</p>
            <label class="field-label">Model <span class="muted">via ${esc(cap.llm)}</span></label>${modelField}
            <div class="field-label">Depth</div>
            <div class="choices">
                ${option('standard', 'Standard', 'One request with the change list and the changed code.')}
                ${option('thorough', 'Thorough', 'The model first reads definitions and small files it asks for from the changed files, then answers. Better on unfamiliar code; slower and uses more tokens.')}
            </div>
            ${sizeNote}
            <details class="sent"><summary>What gets sent to ${esc(cap.llm)}</summary><ul>
                <li>the classified changes (names, locations) and the changed code, never whole files${depth === 'thorough' ? '' : ''}</li>
                <li>with Thorough: definitions and files under 200 lines it asks for, only from the changed files</li>
                ${reqs ? `<li>your ${reqs} prompt${pl(reqs)} from the Claude Code session that made the change (turn off with <code>--no-sessions</code>)</li>` : ''}
                ${S.data.source?.pr_title || S.data.source?.label?.includes('..') ? '<li>the PR description or commit messages</li>' : ''}
            </ul></details>`,
        actions: [
            { label: 'Cancel' },
            { label: 'Analyze', primary: true, onClick: () => {
                const m = document.getElementById('an-model')?.value.trim() || cap.model;
                const dp = document.querySelector('input[name="an-depth"]:checked')?.value || 'standard';
                const full = !!document.getElementById('an-full')?.checked;
                store.set('analysis', { model: m, depth: dp });
                runAnalysis({ model: m, depth: dp, full });
            } },
        ],
    });
    const updateTimes = () => {
        const m = document.getElementById('an-model')?.value || cap.model;
        document.querySelectorAll('[data-time]').forEach(el => { el.textContent = timeHint(cap, el.dataset.time === 'thorough', m); });
    };
    document.getElementById('an-model')?.addEventListener('change', updateTimes);
    updateTimes();
}

/** The model picker: the provider's suggestions, or a text field when it has none. */
function modelFieldHtml(id, model, notes = true) {
    const cap = S.data.capabilities || {};
    const models = cap.models || [];
    return models.length
        ? `<select id="${id}" class="field">${models.map(m => `<option value="${esc(m.id)}"${m.id === model ? ' selected' : ''}>${esc(m.label)}${notes ? ` · ${esc(m.note)}` : ''}</option>`).join('')}${models.some(m => m.id === cap.model) ? '' : `<option value="${esc(cap.model)}" selected>${esc(cap.model)} (from --model)</option>`}</select>`
        : `<input id="${id}" class="field mono" value="${esc(model || '')}" spellcheck="false" aria-label="Model">`;
}

/**
 * Rough duration. Calibrated on Claude Code runs (~70s for 14 items, ~194s for
 * 83 units on Sonnet; Haiku ~4× faster); other providers are usually faster.
 */
function timeHint(cap, thorough, model) {
    const units = cap.llm_units || 0;
    if (!units) return '';
    const speed = /haiku/i.test(model || '') ? 0.3 : /sonnet/i.test(model || '') ? 0.8 : /fable/i.test(model || '') ? 1.6 : 1;
    const secs = (cap.llm === 'Claude Code' ? 60 + units * 1.6 : 20 + units * 0.8) * speed * (thorough ? 2.2 : 1);
    const mins = secs / 60;
    return mins < 1.2 ? '≈ 1 min' : `≈ ${Math.round(mins)} min`;
}

/** Put a dot on the tab icon while an analysis runs, so it's visible from other tabs. */
function setFaviconBusy(on) {
    const link = document.querySelector('link[rel="icon"]');
    if (!link) return;
    if (!on) { link.href = '/favicon.svg'; return; }
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" shape-rendering="crispEdges"><style>@media(prefers-color-scheme:dark){.body{fill:#fff8ec}}</style><path class="body" fill-rule="evenodd" d="M2 0H4V1H5V2H11V1H12V0H14V2H13V3H14V4H15V9H16V12H15V11H14V13H13V14H11V15H12V16H9V14H7V16H4V15H5V14H3V13H2V11H1V12H0V9H1V4H2V3H3V2H2Z M7 9H9V10H7Z M3 4h3v1h1v3h-1v1h-3v-1h-1v-3h1Z M10 4h3v1h1v3h-1v1h-3v-1h-1v-3h1Z"/><path fill="#ff525f" d="M3 6h3v1h-3Z"/><path fill="#00be70" d="M10 6h3v1h-3Z M11 5h1v3h-1Z"/><circle cx="13" cy="13" r="3" fill="#d29922" shape-rendering="auto"/></svg>`;
    link.href = 'data:image/svg+xml,' + encodeURIComponent(svg);
}

async function runAnalysis({ model, depth, full }) {
    const btn = document.getElementById('analyze-btn');
    setFaviconBusy(true);
    const cap = S.data.capabilities || {};
    S.running = { model, provider: cap.llm, estimate: timeHint(cap, depth === 'thorough', model) };
    btn.disabled = true;
    renderOverview();
    const started = Date.now();
    const tick = () => { btn.textContent = `Analyzing… ${Math.round((Date.now() - started) / 1000)}s`; };
    tick();
    const timer = setInterval(tick, 1000);
    try {
        const resp = await postJson('/api/analyze', { model, depth, full: !!full });
        const result = await resp.json().catch(() => ({ error: `HTTP ${resp.status}` }));
        if (!resp.ok || result.error) throw new Error(result.error || `HTTP ${resp.status}`);
        S.data.intent_groups = result.groups;
        S.data.summary = result.summary || S.data.summary;
        S.data.concerns = result.concerns || [];
        S.data.copyable_concerns = result.copyable_concerns;
        S.data.llm_error = null;
        S.data.llm_model = result.model;
        S.data.llm_saved_at = null;
        S.mode = 'intent'; store.set('mode', 'intent'); store.set('lastGrouped', 'intent');
        derive();
        foldSections();
        S.focus = sinceFocus();
        renderHeader(); renderOverview(); renderSidebar(); renderMain();
        toast(`Grouped by intent with ${modelLabel(result.model)} in ${result.seconds}s${depth === 'thorough' ? ` (${result.tool_calls_made} lookups)` : ''}.`, 'ok');
    } catch (e) {
        toast('Analysis failed: ' + truncate(e.message, 300), 'error', 9000);
    } finally {
        clearInterval(timer);
        if (!Object.keys(S.learnBusy).length) setFaviconBusy(false);
        S.running = false;
        btn.disabled = false;
        renderHeader(); renderOverview();
    }
}

/** "3 minutes ago" for a unix timestamp. */
function ago(unix) {
    const secs = Math.max(0, Date.now() / 1000 - unix);
    if (secs < 90) return 'just now';
    const [n, unit] = secs < 5400 ? [Math.round(secs / 60), 'minute'] : secs < 129600 ? [Math.round(secs / 3600), 'hour'] : [Math.round(secs / 86400), 'day'];
    return `${n} ${unit}${n === 1 ? '' : 's'} ago`;
}

function modelLabel(id) {
    return (S.data.capabilities?.models || []).find(m => m.id === id)?.label || id || 'the model';
}

// --- Learn: the concepts behind the change, with lessons and quizzes ---
/** Share of a quiz answered right to count the concept as understood. */
const LEARN_PASS = 0.8;
/** Bounds for an interactive piece's height, which it reports itself. */
const FRAME_MIN_H = 120, FRAME_MAX_H = 1000;

function learnData() { return S.data.learn || null; }
function conceptById(id) { return learnData()?.concepts?.find(c => c.id === id); }
function currentConcept() {
    const cs = learnData()?.concepts || [];
    return cs.find(c => c.id === S.concept) || cs[0] || null;
}
/** Quiz answers are kept by id and title, so a new concept list doesn't inherit old answers. */
function quizKey(c) { return c.id + '|' + c.title; }
function quizScore(c) {
    const qs = c.lesson?.quiz || [];
    const ans = S.quiz[quizKey(c)]?.answers || {};
    const answered = qs.filter((_, i) => ans[i] !== undefined).length;
    const right = qs.filter((q, i) => ans[i] === q.answer).length;
    return { total: qs.length, answered, right, passed: qs.length > 0 && answered === qs.length && right / qs.length >= LEARN_PASS };
}
function learnProgress() {
    const cs = learnData()?.concepts || [];
    return { total: cs.length, passed: cs.filter(c => quizScore(c).passed).length };
}

/** Between reading the change and using it. */
function switchApp() { if (hasPreview()) setArea(S.area === 'preview' ? S.reviewArea || 'review' : 'preview'); }

function setArea(area) {
    if (area === S.area) return;
    if (S.area === 'review') S.reviewScroll = window.scrollY;
    // Review and Preview each open where they were left.
    if (S.area === 'preview') B.scroll[B.view] = window.scrollY; else S.reviewArea = S.area;
    S.area = area;
    document.body.classList.toggle('mode-preview', area === 'preview');
    // Decisions uses Learn's layout: a list in the sidebar, one page beside it.
    document.body.classList.toggle('area-learn', area !== 'review');
    renderHeader(); renderSidebar();
    if (area === 'preview') { renderPreview(); window.scrollTo({ top: B.scroll[B.view] || 0 }); }
    else if (area === 'learn') { renderLearn(); window.scrollTo({ top: 0 }); }
    else if (area === 'decisions') { renderDecisions(); window.scrollTo({ top: 0 }); }
    else { renderOverview(); window.scrollTo({ top: S.reviewScroll }); }
    syncUrl();
}

function showConcept(id) {
    if (!conceptById(id)) return;
    S.concept = id;
    S.learnTab = 'explain';
    renderSidebar(); renderLearn();
    window.scrollTo({ top: 0 });
    syncUrl();
}

function stepConcept(dir) {
    const cs = learnData()?.concepts || [];
    if (!cs.length) return;
    const i = cs.indexOf(currentConcept());
    showConcept(cs[(i + dir + cs.length) % cs.length].id);
}

function setLearnTab(tab) {
    const c = currentConcept();
    if (!c?.lesson || tab === S.learnTab) return;
    S.learnTab = tab;
    renderLearn();
}

function renderConceptList() {
    const l = learnData();
    const cs = l?.concepts || [];
    const lp = learnProgress();
    const hint = !l ? 'The ideas this change relies on, each with a lesson and a quiz.'
        : !cs.length ? 'Nothing to learn in this change.'
        : `Understood ${lp.passed} of ${lp.total}. A concept counts once you pass its quiz.`;
    const caption = `<div class="toc-caption"><div><b>Learn</b>${cs.length ? ` · ${cs.length} concept${pl(cs.length)}` : ''}</div><div class="hint">${hint}</div></div>`;
    const cur = currentConcept();
    const rows = cs.map(c => {
        const sc = quizScore(c);
        const [cls, icon, label] = S.learnBusy[c.id] ? ['busy', '', S.learnBusy[c.id].phase === 'checking' ? CHECKING : 'Writing the lesson']
            : sc.passed ? ['passed', '✓', 'Quiz passed']
            : c.lesson ? ['ready', '○', sc.answered ? `Quiz: ${sc.right} of ${sc.total} right` : 'Lesson ready']
            : ['empty', '·', 'Lesson not written yet'];
        return `<button class="concept-row${c === cur ? ' current' : ''}" data-concept="${esc(c.id)}">
            <span class="concept-status ${cls}" title="${esc(label)}" aria-label="${esc(label)}">${icon}</span>
            <span class="concept-main"><span class="concept-title">${richText(c.title, false)}</span><span class="concept-kind">${esc(c.kind)}</span></span>
        </button>`;
    }).join('');
    const missing = cs.filter(c => !c.lesson && !S.learnBusy[c.id]).length;
    const actions = S.static || !l ? '' : `<div class="concept-actions">
        ${missing > 1 ? `<button class="plain-btn" data-action="learn-all">Write all ${missing} lessons</button>` : ''}
        <button class="link-btn" data-action="learn-start">Look for concepts again…</button>
    </div>`;
    return caption + `<div class="concept-list">${rows}</div>` + actions;
}

function renderLearn() {
    const panel = document.getElementById('learn-panel');
    const l = learnData();
    if (S.learnBusy.outline) {
        panel.innerHTML = `<div class="learn-page">${busyHtml('Looking for concepts', S.learnBusy.outline)}</div>`;
        return;
    }
    if (!l) { panel.innerHTML = learnIntroHtml(); return; }
    if (!l.concepts?.length) {
        panel.innerHTML = `<div class="learn-page learn-empty">
            <h2>Nothing to learn here</h2>
            <p>${richText(l.nothing || 'Nothing in this change needs background to review.')}</p>
            <p class="muted">Checked by ${esc(modelLabel(l.model))} ${ago(l.saved_at)}.</p>
            ${S.static ? '' : '<button class="plain-btn" data-action="learn-start">Look again…</button>'}
        </div>`;
        return;
    }
    const c = currentConcept();
    S.concept = c.id;
    panel.innerHTML = conceptPageHtml(c);
    mountFrames(panel);
    // Lessons are written the first time their concept is opened, through the same provider that found the
    // concepts. If that changed (an API key set since, say), the page asks first with its "Write the lesson"
    // button, so a lesson never goes to a paid API on its own.
    const llm = S.data.capabilities?.llm;
    if (!c.lesson && !S.learnBusy[c.id] && !S.learnErrors[c.id] && !S.static && llm && llm === learnData()?.provider) runLearn(c.id);
}

function learnIntroHtml() {
    return `<div class="learn-page learn-empty">
        <h2>Learn the ideas behind this change</h2>
        <p>perspica finds the technical concepts this change relies on, like an architecture choice, an algorithm, a concurrency pattern or a formula. It explains each one in words, with a diagram or animation when one helps, ties it to this change's code, and quizzes you on it. Use it before you approve a change, or to understand one afterwards. If the change needs no background, it says so.</p>
        ${S.static ? '<p class="muted">No lessons were written before this page was saved.</p>'
            : '<button class="accent-btn primary" data-action="learn-start">Find concepts…</button>'}
    </div>`;
}

const CHECKING = 'Checking the lesson against the code';
const TIDYING = 'Tidying the figure\'s layout';

/** `job` names a lesson whose label switches to CHECKING once its second pass starts. */
function busyHtml(what, busy, job, note = 'Usually 1 to 3 minutes. You can keep reviewing meanwhile.') {
    const label = busy.phase === 'checking' ? CHECKING : busy.phase === 'layout' ? TIDYING : what;
    return `<div class="learn-busy"><span class="spinner" aria-hidden="true"></span>
        <span><span${job ? ` data-busy-label="${esc(job)}"` : ''}>${esc(label)}</span> with ${esc(modelLabel(busy.model))}… <span data-since="${busy.started}">${Math.round((Date.now() - busy.started) / 1000)}s</span></span>
        <span class="muted">${esc(note)}</span></div>`;
}

function conceptPageHtml(c) {
    const sc = quizScore(c);
    const n = c.lesson?.quiz?.length || 0;
    const tabs = c.lesson ? `<div class="learn-tabs" role="tablist" aria-label="Lesson">
            <button class="learn-tab${S.learnTab === 'explain' ? ' active' : ''}" data-learn-tab="explain" role="tab" aria-selected="${S.learnTab === 'explain'}" title="Explanation (e)">Explain</button>
            <button class="learn-tab${S.learnTab === 'quiz' ? ' active' : ''}" data-learn-tab="quiz" role="tab" aria-selected="${S.learnTab === 'quiz'}" title="Quiz (q)"${n ? '' : ' disabled'}>Quiz${n ? `<span class="tab-count${sc.passed ? ' done' : ''}">${sc.answered ? `${sc.right}/${n}` : n}</span>` : ''}</button>
        </div>` : '';
    const alts = c.chosen_over?.length ? `<div class="learn-alts"><div class="ov-label">Likely chosen over</div><ul>${c.chosen_over.map(a => `<li>${mdInline(a)}</li>`).join('')}</ul></div>` : '';
    return `<article class="learn-page">
        <header class="learn-head">
            <span class="chip">${esc(c.kind)}</span>
            <h2>${richText(c.title, false)}</h2>
            <p class="learn-why">${mdInline(c.why_here)}</p>
            ${alts}
        </header>
        ${tabs}
        <div class="learn-body">${lessonBodyHtml(c)}</div>
    </article>`;
}

function lessonBodyHtml(c) {
    if (S.learnBusy[c.id]) return busyHtml('Writing the lesson', S.learnBusy[c.id], c.id, 'Usually a few minutes: the lesson is written, then checked against the code. You can keep reviewing meanwhile.');
    if (!c.lesson) {
        if (S.static) return '<p class="muted">This lesson wasn\'t written before the page was saved.</p>';
        const err = S.learnErrors[c.id];
        return `<div class="learn-pending">
            ${err ? `<p class="learn-error">Couldn't write the lesson: ${esc(truncate(err, 400))}</p>` : ''}
            <button class="accent-btn primary" data-action="learn-lesson" data-concept="${esc(c.id)}">${err ? 'Try again' : 'Write the lesson'}</button>
        </div>`;
    }
    return S.learnTab === 'quiz' && c.lesson.quiz?.length ? quizHtml(c) : explainHtml(c);
}

/** Read top to bottom by every level: the gist, the intuition, the picture, then the mechanics and this change. */
function explainHtml(c) {
    const L = c.lesson;
    const fig = L.interactive && S.frameFailed[c.id] ? frameFailedNote(c.id).outerHTML : L.interactive ? `<figure class="learn-figure">
            <figcaption>${L.interactive.kind ? `<span class="chip">${esc(L.interactive.kind)}</span>` : ''}<b>${esc(L.interactive.title)}</b>${L.interactive.caption ? `<span>${esc(L.interactive.caption)}</span>` : ''}</figcaption>
            <iframe class="learn-frame" sandbox="allow-scripts" referrerpolicy="no-referrer" data-frame="${esc(c.id)}" title="${esc(L.interactive.title)}"></iframe>
        </figure>` : '';
    const section = (label, html) => html ? `<section class="learn-section"><div class="ov-label">${label}</div>${html}</section>` : '';
    const points = L.key_points?.length ? `<ul>${L.key_points.map(k => `<li>${mdInline(k)}</li>`).join('')}</ul>` : '';
    const here = L.in_this_change ? `<div class="learn-card in-change"><div class="ov-label">In this change</div>${mdBlocks(L.in_this_change)}</div>` : '';
    const next = L.quiz?.length ? `<button class="accent-btn" data-learn-tab="quiz">Quiz yourself (${L.quiz.length} question${pl(L.quiz.length)})</button>` : '';
    return `${L.tldr ? `<p class="learn-tldr">${mdInline(L.tldr)}</p>` : ''}
        ${L.intuition ? `<div class="learn-text learn-intuition">${mdBlocks(L.intuition)}</div>` : ''}
        ${fig}
        ${section(L.intuition ? 'How it works' : '', `<div class="learn-text">${mdBlocks(L.explanation)}</div>`)}
        ${here}${conceptTopicsHtml(c)}${section('Key points', points)}
        ${L.sources?.length ? section('Read more', `<ul class="learn-sources">${L.sources.map(x => `<li><a href="${esc(x.url)}" target="_blank" rel="noopener noreferrer">${esc(x.title)}</a> <span class="muted">${esc(new URL(x.url).host)}</span></li>`).join('')}</ul>`) : ''}
        <div class="learn-foot">${next}<span class="muted">Written by ${esc(modelLabel(L.model))} ${ago(L.saved_at)}. Model-written, so check it against the code.</span>
            ${S.static ? '' : `<button class="link-btn" data-action="learn-rewrite" data-concept="${esc(c.id)}">Rewrite…</button>`}</div>`;
}

function quizHtml(c) {
    const qs = c.lesson.quiz;
    const ans = S.quiz[quizKey(c)]?.answers || {};
    const sc = quizScore(c);
    const items = qs.map((q, i) => {
        const picked = ans[i];
        const done = picked !== undefined;
        const choices = q.choices.map((ch, k) => {
            const cls = !done ? '' : k === q.answer ? ' correct' : k === picked ? ' wrong' : ' faded';
            // Plain code, not links: a link button can't sit inside the choice's button.
            return `<button class="quiz-choice${cls}" data-quiz="${i}:${k}"${done ? ' disabled' : ''}><span class="quiz-letter">${'ABCDE'[k]}</span><span>${mdInline(ch, false)}</span></button>`;
        }).join('');
        const verdict = !done ? '' : `<div class="quiz-explain ${picked === q.answer ? 'right' : 'wrong'}"><b>${picked === q.answer ? 'Right.' : `Not quite. The answer is ${'ABCDE'[q.answer]}.`}</b> ${mdInline(q.explanation)}</div>`;
        return `<div class="quiz-q"><div class="quiz-n">Question ${i + 1} of ${qs.length}</div><p class="quiz-text">${mdInline(q.question)}</p><div class="quiz-choices">${choices}</div>${verdict}</div>`;
    }).join('');
    const cs = learnData().concepts;
    const more = cs.length > 1 ? '<button class="plain-btn" data-action="learn-next">Next concept</button>' : '';
    const result = sc.answered < sc.total ? '' : `<div class="quiz-result${sc.passed ? ' passed' : ''}">
        <b>${sc.right} of ${sc.total} right.</b> ${sc.passed ? 'Counted as understood.' : `You need ${Math.ceil(sc.total * LEARN_PASS)} to count it as understood. Re-read the explanation, then start over.`}
        ${S.pr?.pr?.require_author && sc.right < sc.total ? '<span class="setup-note">This repo needs every question right before your pull request merges. Start over to retake it.</span>' : ''}
        <span class="quiz-actions"><button class="plain-btn" data-quiz-reset>Start over</button>${more}</span></div>`;
    // A weak quiz is a reason to rewrite too, so the footer is here as well.
    const foot = `<div class="learn-foot"><span class="muted">Written by ${esc(modelLabel(c.lesson.model))} ${ago(c.lesson.saved_at)}.</span>
        ${S.static ? '' : `<button class="link-btn" data-action="learn-rewrite" data-concept="${esc(c.id)}">Rewrite…</button>`}</div>`;
    return `<div class="quiz">${items}${result}</div>${foot}`;
}

function answerQuiz(qi, choice) {
    const c = currentConcept();
    if (!c?.lesson?.quiz?.[qi]) return;
    const entry = S.quiz[quizKey(c)] || (S.quiz[quizKey(c)] = { answers: {} });
    if (entry.answers[qi] !== undefined) return;
    entry.answers[qi] = choice;
    store.set('quiz:' + sourceKey(), S.quiz);
    saveQuizAnswers([{ concept: quizKey(c), question: c.lesson.quiz[qi].question, choice }]);
    const y = window.scrollY;
    renderLearn(); renderSidebar(); renderHeader();
    window.scrollTo(0, y);
}

function resetQuiz() {
    const c = currentConcept();
    if (!c) return;
    // Kept as an empty entry, so answers saved elsewhere don't fill it in again on reload.
    S.quiz[quizKey(c)] = { answers: {} };
    store.set('quiz:' + sourceKey(), S.quiz);
    renderLearn(); renderSidebar(); renderHeader();
    window.scrollTo({ top: 0 });
}

/** Model-written inline text: `code` (linked to the change it names, unless `links` is false) and **bold**. */
function mdInline(s, links = true) {
    return richText(s || '', links).replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>');
}

/** Model-written text: paragraphs split by blank lines, and "- " or "1. " lists, which may follow a paragraph line directly. */
function mdBlocks(s) {
    const out = [];
    for (const block of String(s || '').split(/\n\s*\n/)) {
        let para = [], list = null;
        const flushPara = () => { if (para.length) out.push(`<p>${mdInline(para.join(' '))}</p>`); para = []; };
        const flushList = () => { if (list) out.push(`<${list.tag}>${list.items.map(i => `<li>${mdInline(i)}</li>`).join('')}</${list.tag}>`); list = null; };
        for (const line of block.split('\n').map(l => l.trim()).filter(Boolean)) {
            const m = line.match(/^(?:([-*•])|(\d+)[.)]) (.*)$/);
            if (!m) { flushList(); para.push(line); continue; }
            const tag = m[1] ? 'ul' : 'ol';
            flushPara();
            if (list?.tag !== tag) { flushList(); list = { tag, items: [] }; }
            list.items.push(m[3]);
        }
        flushPara(); flushList();
    }
    return out.join('');
}

/** Shown instead of an interactive piece that crashed or drew nothing. */
function frameFailedNote(id) {
    const el = document.createElement('div');
    el.className = 'learn-figure-failed';
    el.innerHTML = `<span>The interactive piece for this lesson didn't run, so it's hidden. The text below is unaffected.</span>${S.static ? '' : `<button class="link-btn" data-action="learn-rewrite" data-concept="${esc(id)}">Rewrite…</button>`}`;
    return el;
}

/** Load each interactive piece into its frame, in the current theme's colors. */
function mountFrames(root) {
    root?.querySelectorAll('iframe.learn-frame').forEach(f => {
        const html = conceptById(f.dataset.frame)?.lesson?.interactive?.html;
        if (html) f.srcdoc = frameDoc(html);
    });
}

/**
 * The page for a model-written piece. The frame is sandboxed without same-origin
 * access, so its script can't reach this page or perspica's local API. The policy
 * below also blocks every request, so nothing it shows can be sent anywhere. That
 * matters because the code under review can steer what the model writes.
 */
/* kit:start */
// Base styles and a step player for Learn's interactive pieces. They load before the model's own markup,
// so a piece looks consistent with no CSS of its own, and its CSS still wins where it has some.
const LEARN_KIT_CSS = `*,*::before,*::after{box-sizing:border-box}
button,select{font:12px/1.3 var(--font);color:var(--fg);background:var(--bg);border:1px solid var(--border);border-radius:6px;padding:4px 10px;cursor:pointer}
button:hover:not(:disabled){background:var(--bg-alt)}
button[aria-pressed="true"],button.on{background:color-mix(in srgb,var(--accent) 12%,var(--bg));border-color:var(--accent);color:var(--accent)}
button:disabled{opacity:.45;cursor:default}
input[type=range]{accent-color:var(--accent);vertical-align:middle}
input[type=checkbox],input[type=radio]{accent-color:var(--accent)}
.k-row{display:flex;flex-wrap:wrap;gap:6px 8px;align-items:center;margin-bottom:10px}
.k-spacer{flex:1}
.k-seg{display:inline-flex}.k-seg>button{border-radius:0}.k-seg>button+button{margin-left:-1px}
.k-seg>button:first-child{border-radius:6px 0 0 6px}.k-seg>button:last-child{border-radius:0 6px 6px 0}
.k-seg>button[aria-pressed="true"],.k-seg>button.on{position:relative;z-index:1}
.k-grid{display:grid;grid-template-columns:1fr 1fr;gap:12px}
@media (max-width:520px){.k-grid{grid-template-columns:1fr}}
.k-panel{border:1px solid var(--border);border-radius:8px;padding:10px 12px;background:var(--bg);min-width:0}
.k-panel-head{display:flex;justify-content:space-between;gap:8px;align-items:baseline;font-weight:600;font-size:13px;margin-bottom:8px}
.k-label{font-size:12px;color:var(--fg-muted)}
.k-tag{display:inline-block;font-size:11px;font-weight:600;padding:1px 7px;border-radius:999px;border:1px solid currentColor}
.k-good{color:var(--good)}.k-bad{color:var(--bad)}.k-warn{color:var(--warn)}.k-accent{color:var(--accent)}.k-muted{color:var(--fg-muted)}
.k-fill-good{background:color-mix(in srgb,var(--good) 12%,transparent);border-color:color-mix(in srgb,var(--good) 55%,transparent)}
.k-fill-bad{background:color-mix(in srgb,var(--bad) 12%,transparent);border-color:color-mix(in srgb,var(--bad) 55%,transparent)}
.k-fill-warn{background:color-mix(in srgb,var(--warn) 14%,transparent);border-color:color-mix(in srgb,var(--warn) 55%,transparent)}
.k-fill-accent{background:color-mix(in srgb,var(--accent) 12%,transparent);border-color:color-mix(in srgb,var(--accent) 55%,transparent)}
.k-mono,.k-code{font-family:var(--mono);font-size:12px}
.k-code{white-space:pre}
.k-codeblock{font:12px/1.55 var(--mono);white-space:normal;background:var(--bg-alt);border:1px solid var(--border);border-radius:6px;padding:8px 0;overflow-x:auto;margin:0}
.k-codeblock>span{display:block;padding:0 10px;white-space:pre}
.k-codeblock>.k-hl{background:color-mix(in srgb,var(--accent) 14%,transparent);box-shadow:inset 2px 0 var(--accent)}
.k-codeblock>.k-add{background:color-mix(in srgb,var(--good) 13%,transparent)}
.k-codeblock>.k-del{background:color-mix(in srgb,var(--bad) 12%,transparent)}
.k-status{margin-top:10px;font-size:13px;line-height:1.45}
.k-key{font-weight:700;font-variant-numeric:tabular-nums;letter-spacing:-.01em}
.k-t{transition:all .32s ease}
svg{overflow:visible}
svg text{font-family:var(--font);font-size:12px;fill:var(--fg)}
svg .k-mono{font-family:var(--mono)}
svg .k-node{fill:var(--bg);stroke:var(--border);stroke-width:1}
svg .k-edge{stroke:var(--fg-muted);stroke-width:1.25;fill:none}
@media (prefers-reduced-motion:reduce){*{transition:none!important;animation:none!important}}`;
const LEARN_KIT_JS = `window.Kit={steps(total,show,opts={}){if(Kit._stop)Kit._stop();let i=Math.min(opts.start||0,total-1),timer=0;const ms=opts.interval||1200;
const q=n=>document.querySelector('[data-kit="'+n+'"]');
const sync=()=>{const p=q('play');if(p)p.textContent=timer?'Pause':(i>=total-1?'Replay':'Play');const c=q('count');if(c)c.textContent=(i+1)+' / '+total;};
const go=n=>{i=Math.max(0,Math.min(total-1,n));show(i);sync();};
const stop=()=>{clearInterval(timer);timer=0;sync();};
const play=()=>{if(timer)return stop();if(i>=total-1)go(0);timer=setInterval(()=>{if(i>=total-1)stop();else go(i+1);},ms);sync();};
q('play')&&(q('play').onclick=play);
q('step')&&(q('step').onclick=()=>{stop();go(i>=total-1?0:i+1);});
Kit._stop=stop;go(i);return{go,play,stop,get index(){return i;}};}};`;
// Runs in a figure drawn off screen, and posts what a reader would trip over: text overlapping other text,
// text cut off at the edge, text too small to read, a figure wider than its frame.
const LEARN_LINT_JS = `addEventListener('load',()=>setTimeout(()=>{const P=[],de=document.documentElement,W=de.clientWidth;
if(de.scrollWidth>W+2)P.push('the figure is '+de.scrollWidth+'px wide in a '+W+'px frame, so it scrolls sideways');
const hidden=el=>{for(let e=el;e&&e!==de;e=e.parentElement){const s=getComputedStyle(e);if(s.visibility==='hidden'||+s.opacity<0.15)return true;}return false;};
const name=t=>'"'+(t.length>40?t.slice(0,40)+'…':t)+'"',at=b=>' (at x '+Math.round(b.left)+', y '+Math.round(b.top)+')';
const boxes=[],small=new Set(),shrunk=new Set(),cut=new Set(),pairs=new Set();
const w=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT);let n;
while((n=w.nextNode())){const t=n.textContent.replace(/\\s+/g,' ').trim();const el=n.parentElement;
if(!t||!el||el.closest('script,style,noscript')||hidden(el))continue;
const r=document.createRange();r.selectNodeContents(n);const rs=[...r.getClientRects()].filter(b=>b.width>1&&b.height>1);if(!rs.length)continue;
let px=parseFloat(getComputedStyle(el).fontSize)||13;const svg=el.ownerSVGElement;
if(el instanceof SVGGraphicsElement){const m=el.getScreenCTM();if(m)px*=Math.hypot(m.a,m.b);}
if(px<10.5&&!el.closest('math')){small.add(name(t)+' ('+Math.round(px)+'px)');
const vb=svg&&svg.viewBox&&svg.viewBox.baseVal;const sw=svg&&svg.getBoundingClientRect().width;
if(vb&&vb.width&&sw&&sw<vb.width*0.95)shrunk.add('an SVG drawn '+Math.round(vb.width)+' units wide is shown at '+Math.round(sw)+'px, so its text shrinks');}
for(const b of rs){if(b.right>W+2||b.left<-2)cut.add(name(t)+at(b));boxes.push({b,t,el});}}
for(let i=0;i<boxes.length;i++)for(let j=i+1;j<boxes.length;j++){const a=boxes[i],c=boxes[j];if(a.el===c.el)continue;
const x=Math.min(a.b.right,c.b.right)-Math.max(a.b.left,c.b.left),y=Math.min(a.b.bottom,c.b.bottom)-Math.max(a.b.top,c.b.top);
if(x>2&&y>2&&x*y>0.25*Math.min(a.b.width*a.b.height,c.b.width*c.b.height))pairs.add(name(a.t)+' overlaps '+name(c.t)+at(a.b));}
pairs.forEach(p=>P.push(p));cut.forEach(t=>P.push(t+' is cut off at the edge'));
if(small.size)P.push('text too small to read: '+[...small].slice(0,4).join(', '));shrunk.forEach(s=>P.push(s));
parent.postMessage({perspicaLint:P.slice(0,10)},'*');},1200));`;
/* kit:end */

function frameDoc(html) {
    const cs = getComputedStyle(document.documentElement);
    const v = n => cs.getPropertyValue(n).trim();
    const vars = `--bg:${v('--bg-0')};--bg-alt:${v('--bg-1')};--fg:${v('--text-0')};--fg-muted:${v('--text-2')};--border:${v('--border')};--accent:${v('--accent')};--good:${v('--risk-low')};--bad:${v('--risk-high')};--warn:${v('--risk-med')};--font:${v('--font-sans')};--mono:${v('--font-mono')}`;
    const policy = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; form-action 'none'; base-uri 'none'";
    // A piece that throws while it starts, or draws nothing, tells the page so it can be hidden. Errors
    // after it has settled (a bug in one button, say) don't count: the rest of the piece still works.
    const watcher = `<script>(()=>{let settled=false,told=false;const fail=r=>{if(settled||told)return;told=true;parent.postMessage({perspicaFrameFailed:String(r).slice(0,200)},'*');};
addEventListener('error',e=>fail(e.message||'script error'));addEventListener('unhandledrejection',()=>fail('unhandled promise rejection'));
addEventListener('load',()=>setTimeout(()=>{const b=document.body;const drawn=b&&(b.innerText.trim().length>0||[...b.querySelectorAll('svg,canvas,img')].some(el=>{const r=el.getBoundingClientRect();return r.width*r.height>100;}));if(!drawn)fail('nothing drawn');settled=true;},800));})()<\/script>`;
    // Our head goes first, so the policy and the watcher apply before any of the model's markup runs.
    const head = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}">${watcher}<style>:root{color-scheme:${cs.colorScheme || 'dark'};${vars}}html,body{margin:0;background:transparent;color:var(--fg);font:13px/1.45 var(--font)}\n${LEARN_KIT_CSS}</style><script>${LEARN_KIT_JS}<\/script></head>`;
    // Its own policy would stack on ours and could block its own script. A refresh could navigate the frame away.
    const body = html.replace(/^\s*<!doctype[^>]*>/i, '').replace(/<meta[^>]*http-equiv\s*=\s*["']?(refresh|content-security-policy)[^>]*>/gi, '');
    // The piece reports its height, so the frame fits it without a scrollbar.
    // It also passes on perspica's shortcut keys it didn't use itself, so they work after a click inside it.
    const sizer = `<script>(()=>{const post=()=>parent.postMessage({perspicaFrameHeight:Math.ceil(document.documentElement.getBoundingClientRect().height)},'*');new ResizeObserver(post).observe(document.documentElement);addEventListener('load',post);post();
addEventListener('keydown',e=>{if(e.defaultPrevented||e.metaKey||e.ctrlKey||e.altKey||/INPUT|TEXTAREA|SELECT/.test(e.target.tagName)||!'lejkqtb?'.includes(e.key))return;parent.postMessage({perspicaKey:e.key},'*');});})()<\/script>`;
    return head + body + sizer;
}

function onFrameMessage(e) {
    const frame = [...document.querySelectorAll('iframe.learn-frame')].find(f => f.contentWindow === e.source);
    const fromFrame = !!frame;
    if (frame && typeof e.data?.perspicaFrameFailed === 'string') {
        console.warn('perspica: an interactive piece failed and was hidden:', e.data.perspicaFrameFailed);
        S.frameFailed[frame.dataset.frame] = e.data.perspicaFrameFailed;
        frame.closest('.learn-figure')?.replaceWith(frameFailedNote(frame.dataset.frame));
        return;
    }
    if (fromFrame && typeof e.data?.perspicaKey === 'string' && e.data.perspicaKey.length === 1) {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: e.data.perspicaKey }));
        return;
    }
    const h = e.data?.perspicaFrameHeight;
    if (typeof h !== 'number' || !isFinite(h)) return;
    for (const f of document.querySelectorAll('iframe.learn-frame')) {
        if (f.contentWindow === e.source) f.style.height = Math.max(FRAME_MIN_H, Math.min(FRAME_MAX_H, h)) + 'px';
    }
}

/** Ask which model to use, then find the concepts. */
function startLearn() {
    if (S.static || S.learnBusy.outline) return;
    const cap = S.data.capabilities || {};
    if (!cap.llm) { showSetup('', true); return; }
    const l = learnData();
    const saved = store.get('learn', {});
    const models = cap.models || [];
    const usual = saved.model && (models.some(m => m.id === saved.model) || !models.length) ? saved.model : (cap.learn_model || cap.model);
    const model = l ? strongerModel(l.model) || usual : usual;
    const reqs = S.data.source?.sessions?.requirements?.length || 0;
    const over = cap.context_budget && cap.context_chars > cap.context_budget;
    const tokens = n => `about ${Math.round(n / 4000)}K tokens`;
    showDialog({
        title: l ? 'Look for concepts again' : 'Find concepts in this change',
        body: `<p class="muted">Lists the technical concepts this change relies on, or says there are none. Each concept's lesson, interactive piece and quiz are written the first time you open it, one request each.</p>
            ${l?.concepts?.some(c => c.lesson) ? '<p class="setup-note">This replaces the current concepts and their lessons.</p>' : ''}
            ${l ? `<p class="muted">The current list is from ${esc(modelLabel(l.model))}. A stronger model may find a better one.</p>` : ''}
            <label class="field-label">Model <span class="muted">via ${esc(cap.llm)}</span></label>${modelFieldHtml('ln-model', model, false)}
            <p class="muted">A stronger model writes better interactive pieces.</p>
            <label class="check"><input type="checkbox" id="ln-text"${saved.text ? ' checked' : ''}> Text only, with no interactive pieces. Lessons come faster.</label>
            ${over ? `<div class="size-note"><p>This change has <b>${cap.context_chars.toLocaleString()}</b> characters of changed code. By default ${esc(cap.llm)} gets the first ${cap.context_budget.toLocaleString()} (${tokens(cap.context_budget)}).</p>
                <label class="check"><input type="checkbox" id="ln-full"${saved.full ? ' checked' : ''}> Send all of it (${tokens(cap.context_chars)}), for the lessons too</label></div>` : ''}
            <details class="sent"><summary>What gets sent to ${esc(cap.llm)}</summary><ul>
                <li>the classified changes (names, locations) and the changed code, never whole files</li>
                <li>for each lesson, the changed code of the files that concept appears in</li>
                ${reqs ? `<li>your ${reqs} prompt${pl(reqs)} from the coding-agent session that made the change (turn off with <code>--no-sessions</code>)</li>` : ''}
                ${S.data.source?.pr_title || S.data.source?.label?.includes('..') ? '<li>the PR description or commit messages</li>' : ''}
            </ul></details>`,
        actions: [
            { label: 'Cancel' },
            { label: l ? 'Look again' : 'Find concepts', primary: true, onClick: () => {
                const m = document.getElementById('ln-model')?.value.trim() || cap.model;
                store.set('learn', { model: m, full: !!document.getElementById('ln-full')?.checked, text: !!document.getElementById('ln-text')?.checked });
                runLearn(null);
            } },
        ],
    });
}

// ── Decisions ──────────────────────────────────────────────────────────

function decisionsData() { return S.data.decisions || null; }
function currentTopic() {
    const ts = decisionsData()?.topics || [];
    return ts.find(t => t.id === S.topic) || ts[0] || null;
}
const ownDecisions = t => t.decisions.filter(d => d.who === 'agent').length;

/** "Claude Code", "Codex", or "the agent" when the sessions are from both. */
function agentName() {
    const kinds = new Set((S.data.source?.sessions?.sessions || []).map(s => s.agent));
    return kinds.size === 1 && kinds.has('codex') ? 'Codex' : kinds.size === 1 ? 'Claude Code' : 'the agent';
}
const capitalized = s => s.charAt(0).toUpperCase() + s.slice(1);

function showTopic(id) {
    S.topic = id;
    if (S.area !== 'decisions') { setArea('decisions'); return; }
    renderSidebar(); renderDecisions();
    window.scrollTo({ top: 0 });
    syncUrl();
}

function stepTopic(dir) {
    const ts = decisionsData()?.topics || [];
    if (!ts.length) return;
    const i = ts.indexOf(currentTopic());
    showTopic(ts[(i + dir + ts.length) % ts.length].id);
}

function renderTopicList() {
    const d = decisionsData();
    const ts = d?.topics || [];
    const hint = !d ? 'How this change was decided, from your coding-agent sessions.'
        : !ts.length ? 'Nothing here needed a decision worth reviewing.'
        : `How this change was decided, from your ${esc(agentName())} session.`;
    const cur = currentTopic();
    const rows = ts.map(t => {
        const own = ownDecisions(t), look = t.decisions.some(x => x.look);
        const sub = (own ? `${own} of ${agentName()}'s own` : 'Decided with you') + (look ? ' · worth a look' : '');
        return `<button class="concept-row${t === cur ? ' current' : ''}" data-topic="${esc(t.id)}">
            <span class="concept-status topic-dot${own ? ' own' : ''}" aria-hidden="true"></span>
            <span class="concept-main"><span class="concept-title">${esc(t.title)}</span><span class="concept-kind${own ? ' own' : ''}">${esc(sub)}</span></span>
        </button>`;
    }).join('');
    const again = S.static || !d ? '' : '<div class="concept-actions"><button class="link-btn" data-action="decisions-start">Look again…</button></div>';
    return `<div class="toc-caption"><div><b>Decisions</b>${ts.length ? ` · ${ts.length} topic${pl(ts.length)}` : ''}</div><div class="hint">${hint}</div></div>
        <div class="concept-list">${rows}</div>${again}`;
}

function renderDecisions() {
    const panel = document.getElementById('learn-panel');
    const d = decisionsData();
    if (S.decisionsBusy) {
        panel.innerHTML = `<div class="learn-page">${busyHtml('Reading your session', S.decisionsBusy, null, 'Usually 1 to 2 minutes. You can keep reviewing meanwhile.')}</div>`;
        return;
    }
    if (!d) { panel.innerHTML = decisionsIntroHtml(); return; }
    if (!d.topics.length) {
        panel.innerHTML = `<div class="learn-page learn-empty">
            <h2>Nothing to review here</h2>
            <p>The session didn't settle anything a reviewer needs to weigh in on: no design choices, trade-offs or changes of course.</p>
            <p class="muted">Checked by ${esc(modelLabel(d.model))} ${ago(d.saved_at)}.</p>
        </div>`;
        return;
    }
    panel.innerHTML = topicPageHtml(currentTopic(), d);
}

function decisionsIntroHtml() {
    const found = S.data.source?.sessions?.sessions?.length > 0;
    const body = `<p>perspica reads the Claude Code or Codex session that made this change and shows how it was decided. Related choices are grouped into topics. Each topic separates what you decided from what the agent decided on its own, and shows the moments that settled it, quoted word for word from the session.</p>`;
    if (S.static) return `<div class="learn-page learn-empty"><h2>How this change was decided</h2>${body}<p class="muted">Saved pages leave this out, since it quotes your own sessions.</p></div>`;
    if (!found) return `<div class="learn-page learn-empty"><h2>How this change was decided</h2>${body}
        <p class="muted">No Claude Code or Codex session on this machine edited these files. Decisions works for your own changes, made with an agent on this computer. Other people's pull requests don't have their sessions here.</p></div>`;
    return `<div class="learn-page learn-empty"><h2>How this change was decided</h2>${body}
        <button class="accent-btn primary" data-action="decisions-start">Find decisions…</button></div>`;
}

function topicPageHtml(t, d) {
    const agent = agentName();
    const mine = t.decisions.filter(x => x.who !== 'agent');
    const own = t.decisions.filter(x => x.who === 'agent');
    const day = ts => new Date(ts).toLocaleString(undefined, { month: 'short', day: 'numeric' });
    const clock = ts => new Date(ts).toLocaleString(undefined, { hour: 'numeric', minute: '2-digit' });
    // A topic settled over several days needs the day next to each decision's time.
    const days = new Set([...t.timeline.map(m => m.ts), ...t.decisions.map(x => x.at).filter(Boolean)].map(day)).size;
    const time = ts => days > 1 ? `${day(ts)}, ${clock(ts)}` : clock(ts);
    const item = x => {
        const code = x.code.slice(0, 2).map(c => `<button class="code-link" data-goto="${esc(c.file)}:${c.line}" title="${esc(c.file)}:${c.line}, in Review"><code>${esc(c.name)}</code></button>`).join(' ');
        const when = x.unseen ? '<span class="ev-tag unseen" title="It\'s in the change, but the session never discusses it">not discussed</span>'
            : x.moment != null ? `<button class="moment-link" data-moment="${x.moment}">${esc(time(t.timeline[x.moment].ts))}</button>`
            : x.at ? `<span class="muted">${esc(time(x.at))}</span>` : '';
        const tag = x.who === 'approved' ? '<span class="ev-tag agreed" title="Proposed by the agent, agreed by you">you agreed</span>' : '';
        return `<li><span>${mdInline(x.title)}</span> ${tag} ${code} ${when}${x.look ? `<div class="dec-look">${mdInline(x.look)}</div>` : ''}</li>`;
    };
    const WHO = { you: 'You', agent: capitalized(agent), notes: `${capitalized(agent)}'s notes`, run: 'Command output' };
    const moments = t.timeline.map((m, i) => {
        const newDay = i === 0 || day(t.timeline[i - 1].ts) !== day(m.ts);
        const turn = /changed course|turning point/i.test(m.label || '');
        const quote = m.who === 'run' ? esc(m.quote) : (/^[a-z]/.test(m.quote) ? '…' : '') + mdInline(m.quote);
        return `${newDay ? `<li class="ev-day">${esc(day(m.ts))}</li>` : ''}<li class="ev who-${esc(m.who)}${turn ? ' turn' : ''}" id="moment-${i}">
            <div class="ev-meta"><span class="ev-who">${esc(WHO[m.who] || m.who)}</span><time datetime="${esc(m.ts)}">${esc(clock(m.ts))}</time>${m.label ? `<span class="ev-label${turn ? ' turn' : ''}">${esc(m.label)}</span>` : ''}</div>
            <blockquote class="${m.who === 'run' ? 'mono' : ''}">${quote}</blockquote>
        </li>`;
    }).join('');
    const concepts = (learnData()?.concepts || []).filter(c => topicConcept(t, c));
    const open = t.open.length ? `<div class="learn-card dec-open"><div class="ov-label">Left open</div><ul>${t.open.map(o => `<li>${mdInline(o)}</li>`).join('')}</ul></div>` : '';
    const next = d.topics.length > 1 ? '<button class="plain-btn" data-action="topic-next">Next topic</button>' : '';
    return `<article class="learn-page">
        <header class="learn-head">
            <span class="chip">${t.decisions.length} decision${pl(t.decisions.length)}</span>
            <h2>${esc(t.title)}</h2>
            <p class="learn-why">${mdInline(t.summary)}</p>
            ${concepts.map(c => `<button class="link-btn" data-concept="${esc(c.id)}">Learn: ${richText(c.title, false)}</button>`).join('')}
        </header>
        <div class="dec-split">
            <div class="learn-card dec-mine"><div class="ov-label">What you decided</div>${mine.length ? `<ul>${mine.map(item).join('')}</ul>` : `<p class="muted">Nothing. ${esc(capitalized(agent))} settled this topic on its own.</p>`}</div>
            <div class="learn-card dec-own"><div class="ov-label">What ${esc(agent)} decided on its own</div>${own.length ? `<ul>${own.map(item).join('')}</ul><p class="muted">You weren't asked about these, so they're worth checking in the diff.</p>` : '<p class="muted">Nothing. Every choice here was yours or agreed with you.</p>'}</div>
        </div>
        ${t.timeline.length ? `<section class="learn-section"><div class="ov-label">How it was decided</div>
            <p class="muted dec-lede">${t.timeline.length} moment${pl(t.timeline.length)} from the session. Every quote is checked word for word against the transcript.</p>
            <ol class="dec-line">${moments}</ol></section>` : ''}
        ${open}
        <div class="learn-foot">${next}<span class="muted">Found by ${esc(modelLabel(d.model))} ${ago(d.saved_at)}, from ${d.events} session events. The topics and who decided what are model-written, so check them against the code.</span></div>
    </article>`;
}

function flashMoment(i) {
    const el = document.getElementById('moment-' + i);
    if (!el) return;
    el.scrollIntoView({ behavior: scrollBehavior(), block: 'center' });
    el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash');
}

/** Whether a topic and a Learn concept are about the same code: the concept names a symbol the topic's decisions point at. */
function topicConcept(t, c) {
    const text = `${c.title} ${c.why_here}`;
    return t.decisions.some(x => x.code.some(r => {
        const name = r.name.split(/[.:#/]/).pop();
        return name.length > 2 && new RegExp(`(^|[^\\w$])${name.replace(/[$]/g, '\\$')}([^\\w$]|$)`).test(text);
    }));
}

function conceptTopicsHtml(c) {
    const ts = (decisionsData()?.topics || []).filter(t => topicConcept(t, c));
    if (!ts.length) return '';
    return `<div class="dec-pointer"><span>How this was decided:</span>${ts.map(t => `<button class="link-btn" data-topic="${esc(t.id)}">${esc(t.title)}</button>${ownDecisions(t) ? `<span class="muted">${ownDecisions(t)} of ${esc(agentName())}'s own</span>` : ''}`).join('')}</div>`;
}

/** A Review step in reading order, when a topic's decisions point at its function. */
function topicChip(g) {
    if (!g.flow) return '';
    const t = (decisionsData()?.topics || []).find(t => t.decisions.some(x => x.code.some(r => r.file === g.flow.file && r.name.split(/[.:#/]/).pop() === g.label)));
    return t ? `<button class="tag dec-chip" data-topic="${esc(t.id)}" title="How this was decided: ${esc(t.title)}">decisions</button>` : '';
}

function startDecisions() {
    if (S.static || S.decisionsBusy) return;
    const cap = S.data.capabilities || {};
    if (!cap.llm) { showSetup('', true); return; }
    const d = decisionsData();
    const saved = store.get('decisions', {});
    const models = cap.models || [];
    const model = saved.model && (models.some(m => m.id === saved.model) || !models.length) ? saved.model : cap.model;
    const n = S.data.source?.sessions?.sessions?.length || 0;
    showDialog({
        title: d ? 'Look for decisions again' : 'Find how this change was decided',
        body: `<p class="muted">Reads the ${n === 1 ? 'session' : `${n} sessions`} that made this change and groups what was decided into topics, with quotes from the session. One request.</p>
            ${d ? '<p class="setup-note">This replaces the current topics.</p>' : ''}
            <label class="field-label">Model <span class="muted">via ${esc(cap.llm)}</span></label>${modelFieldHtml('dc-model', model, false)}
            <details class="sent" open><summary>What gets sent to ${esc(cap.llm)}</summary><ul>
                <li>your messages to ${esc(agentName())} in ${n === 1 ? 'that session' : 'those sessions'}, its replies and notes, and its commands on the changed files, up to their last edit</li>
                <li>the classified changes and the changed code, never whole files</li>
                ${S.data.source?.label?.includes('..') ? '<li>the commit messages</li>' : ''}
            </ul><p class="muted">Turn off reading sessions with <code>--no-sessions</code>.</p></details>`,
        actions: [
            { label: 'Cancel' },
            { label: d ? 'Look again' : 'Find decisions', primary: true, onClick: () => {
                const m = document.getElementById('dc-model')?.value.trim() || cap.model;
                store.set('decisions', { model: m });
                runDecisions(m);
            } },
        ],
    });
}

async function runDecisions(model) {
    if (S.decisionsBusy) return;
    S.decisionsBusy = { started: Date.now(), model };
    setFaviconBusy(true);
    const ticker = setInterval(() => document.querySelectorAll('[data-since]').forEach(el => { el.textContent = Math.round((Date.now() - +el.dataset.since) / 1000) + 's'; }), 1000);
    renderHeader();
    if (S.area === 'decisions') { renderSidebar(); renderDecisions(); }
    try {
        const resp = await postJson('/api/decisions', { model });
        const r = await resp.json().catch(() => ({ error: `HTTP ${resp.status}` }));
        if (!resp.ok || r.error) throw new Error(r.error || `HTTP ${resp.status}`);
        S.data.decisions = r.decisions;
        S.topic = r.decisions.topics[0]?.id || null;
        const n = r.decisions.topics.length;
        toast(n ? `Found ${n} topic${pl(n)} in ${r.decisions.seconds}s.` : 'Nothing in the session needs reviewing.', 'ok');
    } catch (e) {
        toast('Couldn\'t find the decisions: ' + truncate(e.message, 300), 'error', 9000);
    } finally {
        clearInterval(ticker);
        S.decisionsBusy = null;
        if (!S.running && !Object.keys(S.learnBusy).length) setFaviconBusy(false);
        renderHeader();
        if (S.area === 'decisions') { renderSidebar(); renderDecisions(); syncUrl(); }
        else if (S.area === 'review') renderMain(true);
    }
}

/** How capable a Claude model is, for suggesting a step up. Other providers' models aren't ranked. */
function modelRank(id) {
    const m = String(id || '').toLowerCase();
    return /fable|mythos/.test(m) ? 4 : /opus/.test(m) ? 3 : /sonnet/.test(m) ? 2 : /haiku/.test(m) ? 1 : 0;
}

/** The next stronger model the provider offers, or none when `id` is already the strongest. */
function strongerModel(id) {
    const rank = modelRank(id);
    if (!rank) return null;
    const up = (S.data.capabilities?.models || []).filter(m => modelRank(m.id) > rank);
    up.sort((a, b) => modelRank(a.id) - modelRank(b.id));
    return up[0]?.id || null;
}

/** Ask which model to rewrite one lesson with. Only that lesson is replaced. */
function rewriteLesson(id) {
    const c = conceptById(id);
    if (!c || S.static || S.learnBusy[id]) return;
    const cap = S.data.capabilities || {};
    if (!cap.llm) { showSetup('', true); return; }
    const was = c.lesson?.model;
    const model = strongerModel(was) || was || cap.model;
    const answered = Object.keys(S.quiz[quizKey(c)]?.answers || {}).length;
    showDialog({
        title: 'Rewrite this lesson',
        body: `<p class="muted">Writes the lesson, interactive piece and quiz for <b>${richText(c.title, false)}</b> again. The other concepts and their lessons stay as they are.</p>
            <label class="field-label">Model <span class="muted">via ${esc(cap.llm)}</span></label>${modelFieldHtml('rw-model', model, false)}
            ${was ? `<p class="muted">This version is from ${esc(modelLabel(was))}.${strongerModel(was) ? '' : ' That\'s already the strongest model offered; rewriting with it gives a new take, not a better model.'}</p>` : ''}
            ${answered ? '<p class="setup-note">Your quiz answers for this concept are cleared, since the questions change.</p>' : ''}`,
        actions: [
            { label: 'Cancel' },
            { label: 'Rewrite', primary: true, onClick: () => {
                const m = document.getElementById('rw-model')?.value.trim() || cap.model;
                delete S.learnErrors[id];
                runLearn(id, m);
            } },
        ],
    });
}

function writeLesson(id) {
    if (!S.data.capabilities?.llm) { showSetup('', true); return; }
    delete S.learnErrors[id];
    runLearn(id);
}

/** Write the lessons not written yet, two at a time. */
async function writeAllLessons() {
    if (!S.data.capabilities?.llm) { showSetup('', true); return; }
    const todo = (learnData()?.concepts || []).filter(c => !c.lesson && !S.learnBusy[c.id]).map(c => c.id);
    const worker = async () => { while (todo.length) await runLearn(todo.shift()); };
    await Promise.all([worker(), worker()]);
}

let learnTicker = 0;
/** Draws a figure off screen at the page's width and at phone width, and returns what the layout check found. */
function lintFigure(html) {
    const page = Math.min(820, document.querySelector('.learn-page')?.clientWidth || 760);
    return Promise.all([...new Set([page, 380])].map(w => new Promise(resolve => {
        const f = document.createElement('iframe');
        f.setAttribute('sandbox', 'allow-scripts');
        f.setAttribute('aria-hidden', 'true');
        f.tabIndex = -1;
        f.style.cssText = `position:fixed;left:-10000px;top:0;width:${w}px;height:900px;border:0;opacity:0;pointer-events:none`;
        const done = found => { removeEventListener('message', on); clearTimeout(timer); f.remove(); resolve(found.map(p => `at ${w}px wide, ${p}`)); };
        const on = e => { if (e.source === f.contentWindow && Array.isArray(e.data?.perspicaLint)) done(e.data.perspicaLint.map(String)); };
        const timer = setTimeout(() => done([]), 8000);
        addEventListener('message', on);
        f.srcdoc = frameDoc(html).replace('</head>', `<script>${LEARN_LINT_JS}<\/script></head>`);
        document.body.appendChild(f);
    }))).then(r => r.flat());
}

/** Before a new figure is shown, fixes what the layout check finds in it. The checking pass reads the figure as text,
 *  so it can't see these. A fix is kept only when the check finds fewer problems after it, and a second round runs
 *  only while the first one helped. */
async function tidyFigure(c, model) {
    let html = c.lesson.interactive.html, problems = await lintFigure(html), better = null;
    const post = body => postJson('/api/learn/layout', { concept: c.id, ...body })
        .then(resp => resp.json().then(r => resp.ok ? r : null, () => null)).catch(() => null);
    for (let round = 0; round < 2 && problems.length; round++) {
        const busy = S.learnBusy[c.id];
        if (busy) {
            busy.phase = 'layout';
            document.querySelectorAll('[data-busy-label]').forEach(el => { if (el.dataset.busyLabel === c.id) el.textContent = TIDYING; });
        }
        const r = await post({ problems, html, model });
        if (!r?.fixes || !r.html) break;
        const left = await lintFigure(r.html);
        if (left.length >= problems.length) break;
        html = better = r.html;
        problems = left;
    }
    if (!better) return;
    const saved = await post({ save: true, html: better, saved_at: c.lesson.saved_at });
    if (saved?.lesson) c.lesson = saved.lesson;
}

/** Asks the server which lessons have reached their checking pass, and relabels them. */
async function pollLearnStatus() {
    let status;
    try {
        const r = await fetch('/api/learn/status');
        if (!r.ok) return;
        status = await r.json();
    } catch { return; }
    for (const [job, busy] of Object.entries(S.learnBusy)) {
        if (status[job] !== 'checking' || busy.phase === 'checking') continue;
        busy.phase = 'checking';
        document.querySelectorAll('[data-busy-label]').forEach(el => { if (el.dataset.busyLabel === job) el.textContent = CHECKING; });
    }
}

/** Find the concepts (no `concept`), or write one concept's lesson. */
/** `model` overrides the one chosen when the concepts were found (for a rewrite). */
async function runLearn(concept, model) {
    const job = concept || 'outline';
    if (S.learnBusy[job]) return;
    const saved = store.get('learn', {});
    model = model || saved.model || S.data.capabilities?.learn_model || S.data.capabilities?.model;
    S.learnBusy[job] = { started: Date.now(), model };
    delete S.learnErrors[job];
    setFaviconBusy(true);
    if (!learnTicker) {
        let ticks = 0;
        learnTicker = setInterval(() => {
            document.querySelectorAll('[data-since]').forEach(el => { el.textContent = Math.round((Date.now() - +el.dataset.since) / 1000) + 's'; });
            if (++ticks % 2 === 0 && Object.keys(S.learnBusy).some(j => j !== 'outline')) pollLearnStatus();
        }, 1000);
    }
    const shown = () => S.area === 'learn' && (job === 'outline' || currentConcept()?.id === concept);
    renderHeader();
    if (S.area === 'learn') { renderSidebar(); if (shown()) renderLearn(); }
    try {
        const resp = await postJson('/api/learn', { model, full: !!saved.full, concept, text_only: !!saved.text });
        const r = await resp.json().catch(() => ({ error: `HTTP ${resp.status}` }));
        if (!resp.ok || r.error) throw new Error(r.error || `HTTP ${resp.status}`);
        if (concept) {
            const c = conceptById(concept);
            if (c) {
                // A rewritten lesson has new questions, so old answers no longer fit.
                if (c.lesson) { delete S.quiz[quizKey(c)]; store.set('quiz:' + sourceKey(), S.quiz); }
                delete S.frameFailed[concept];
                c.lesson = r.lesson;
                if (c.lesson?.interactive?.html) await tidyFigure(c, model);
            }
            if (!shown()) toast(`The lesson on ${(c?.title || 'a concept').replace(/`/g, '')} is ready.`, 'ok');
        } else {
            S.data.learn = r.learn;
            S.concept = r.learn.concepts[0]?.id || null;
            S.learnTab = 'explain';
            const n = r.learn.concepts.length;
            toast(n ? `Found ${n} concept${pl(n)} in ${r.seconds}s.` : 'Nothing to learn in this change.', 'ok');
        }
    } catch (e) {
        if (concept) S.learnErrors[concept] = e.message;
        else toast('Couldn\'t find concepts: ' + truncate(e.message, 300), 'error', 9000);
    } finally {
        const wasShown = shown();
        delete S.learnBusy[job];
        if (!Object.keys(S.learnBusy).length) {
            clearInterval(learnTicker); learnTicker = 0;
            if (!S.running) setFaviconBusy(false);
        }
        renderHeader();
        // Re-render the page only when it shows this job, so a running interactive piece isn't reset.
        if (S.area === 'learn') { renderSidebar(); if (wasShown) renderLearn(); }
    }
}

// --- Mode / view switches ---
/** Pick another order. Keeps your place, unless you're still at the top of the page. */
function switchMode(mode) {
    if (mode === S.mode) return;
    const reading = document.getElementById('diff-scroll').getBoundingClientRect().top < 0;
    const at = reading ? order[S.currentHunk] : null;
    setMode(mode);
    if (!at || S.mode !== mode) return;
    const was = instantScroll;
    instantScroll = true;
    revealHunk(...at.split(':').map(Number), null, false);
    instantScroll = was;
}
function setMode(mode) {
    if (mode === 'flow' && !hasFlow()) { toast('No call flow in this diff.'); return; }
    const prev = S.mode;
    S.mode = mode;
    if ((mode === 'flow') !== (prev === 'flow')) buildGroups();
    if (mode === 'intent' && !groups.length) { S.mode = prev; buildGroups(); toast('Nothing to group.'); return; }
    store.set('mode', mode);
    if (mode !== 'files') store.set('lastGrouped', mode);
    foldSections();
    S.focus = sinceFocus();
    renderSidebar();
    S.currentHunk = -1;
    renderHeader(); renderOverview(); renderMain();
    window.scrollTo({ top: 0 });
    syncUrl();
}
function setView(view) {
    if (view === S.view) return;
    S.view = view; store.set('view', view);
    renderHeader(); renderMain(true);
}
function setHideNoise(on) {
    S.hideNoise = on; store.set('hideNoise', on);
    S.expandedNoise.clear();
    renderHeader(); renderOverview(); renderMain(true);
}
function setWrap(on) {
    S.wrap = on; store.set('wrap', on);
    applyBodyClasses();
    document.getElementById('wrap-toggle').checked = on;
}
function toggleViewMenu() {
    const menu = document.getElementById('view-menu');
    const open = menu.classList.toggle('hidden') === false;
    document.getElementById('view-btn').setAttribute('aria-expanded', String(open));
}
function closeViewMenu() {
    document.getElementById('view-menu').classList.add('hidden');
    document.getElementById('view-btn').setAttribute('aria-expanded', 'false');
}
function applyBodyClasses() {
    document.body.classList.toggle('wrap', S.wrap);
    document.body.classList.toggle('sidebar-collapsed', store.get('sidebarCollapsed', false) && !isMobile());
}
function isMobile() { return window.matchMedia('(max-width: 860px)').matches; }
/** Split view needs room; narrow screens always get unified. */
function viewMode() { return isMobile() ? 'unified' : S.view; }
function toggleSidebar() {
    if (isMobile()) { document.body.classList.toggle('sidebar-open'); return; }
    const c = !document.body.classList.contains('sidebar-collapsed');
    document.body.classList.toggle('sidebar-collapsed', c);
    store.set('sidebarCollapsed', c);
}
function closeMobileSidebar() { document.body.classList.remove('sidebar-open'); }

function toggleTheme() {
    const root = document.documentElement;
    const cur = root.getAttribute('data-theme') || (window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark');
    const next = cur === 'dark' ? 'light' : 'dark';
    root.setAttribute('data-theme', next);
    try { localStorage.setItem('perspica-theme', next); } catch {}
    if (S.area === 'learn') mountFrames(document.getElementById('learn-panel'));
}

// --- Events ---
function setupListeners() {
    document.getElementById('mode-toggle').addEventListener('click', e => { const b = e.target.closest('[data-mode]'); if (b) switchMode(b.dataset.mode); });
    document.getElementById('area-toggle').addEventListener('click', e => { const b = e.target.closest('[data-area]'); if (b) setArea(b.dataset.area); });
    window.addEventListener('message', onFrameMessage);
    document.getElementById('view-toggle').addEventListener('click', e => { const b = e.target.closest('[data-view]'); if (b) setView(b.dataset.view); });
    document.getElementById('noise-toggle').addEventListener('change', e => setHideNoise(e.target.checked));
    document.getElementById('analyze-btn').addEventListener('click', () => { if (!S.static) startAnalysis(); });
    document.getElementById('post-btn').addEventListener('click', () => { if (!S.static) startPost(); });
    document.getElementById('wrap-toggle').addEventListener('change', e => setWrap(e.target.checked));
    document.getElementById('theme-toggle').addEventListener('click', () => { toggleTheme(); closeViewMenu(); });
    document.getElementById('help-btn').addEventListener('click', () => document.getElementById('shortcut-modal').classList.toggle('hidden'));
    document.getElementById('view-btn').addEventListener('click', e => { e.stopPropagation(); toggleViewMenu(); });
    document.getElementById('view-menu').addEventListener('click', e => e.stopPropagation());
    document.addEventListener('click', closeViewMenu);
    document.getElementById('sidebar-toggle').addEventListener('click', toggleSidebar);
    document.getElementById('sidebar-scrim').addEventListener('click', closeMobileSidebar);
    document.getElementById('prev-change').addEventListener('click', () => navigateChange(-1));
    document.getElementById('next-change').addEventListener('click', () => navigateChange(1));
    document.getElementById('unviewed-toggle').addEventListener('click', e => {
        S.onlyUnviewed = !S.onlyUnviewed;
        document.body.classList.toggle('only-unviewed', S.onlyUnviewed);
        e.currentTarget.setAttribute('aria-pressed', String(S.onlyUnviewed));
        applyFilter(document.getElementById('toc-filter').value);
    });
    const filter = document.getElementById('toc-filter');
    filter.addEventListener('input', e => applyFilter(e.target.value));
    // Escape and the clear button empty a search field without an input event.
    filter.addEventListener('search', e => applyFilter(e.target.value));
    document.querySelectorAll('.sidebar-tab').forEach(b => b.addEventListener('click', () => { S.tab = b.dataset.tab; renderSidebar(); }));
    document.querySelectorAll('.modal-backdrop').forEach(b => b.addEventListener('click', () => b.parentElement.classList.add('hidden')));

    // Delegated clicks for dynamic content.
    document.addEventListener('click', e => {
        const t = e.target;
        const a = t.closest('[data-action]');
        if (a) {
            const act = a.dataset.action;
            if (act === 'toggle-overview') { S.overviewCollapsed = !S.overviewCollapsed; store.set('overviewCollapsed', S.overviewCollapsed); document.getElementById('overview').classList.toggle('collapsed', S.overviewCollapsed); }
            else if (act === 'toggle-noise') setHideNoise(!S.hideNoise);
            else if (act === 'analyze' && !S.static) startAnalysis();
            else if (act === 'mode-intent') setMode('intent');
            else if (act === 'mode-flow') setMode('flow');
            else if (act === 'toggle-check') { S.checkOpen = !S.checkOpen; renderOverview(); }
            else if (act === 'copy-prompt') showPrompt();
            else if (act === 'clear-focus') clearFocus();
            else if (act === 'since') showSince(true);
            else if (act === 'finish-review') finishReview();
            else if (act === 'toggle-asked') { S.askedOpen = !S.askedOpen; renderOverview(); }
            else if (act === 'tab-changes') { S.tab = 'changes'; renderSidebar(); if (isMobile()) document.body.classList.add('sidebar-open'); }
            else if (act === 'learn-start') startLearn();
            else if (act === 'learn-lesson') writeLesson(a.dataset.concept);
            else if (act === 'learn-rewrite') rewriteLesson(a.dataset.concept);
            else if (act === 'learn-all') writeAllLessons();
            else if (act === 'learn-next') stepConcept(1);
            else if (act === 'decisions-start') startDecisions();
            else if (act === 'topic-next') stepTopic(1);
            return;
        }
        const cm = t.closest('[data-compare]');
        if (cm) { toggleCompare(cm); return; }
        const fo = t.closest('[data-focus]');
        if (fo) { focusOne(fo.dataset.focus); return; }
        const fw = t.closest('[data-flow]');
        if (fw) { focusFlow(+fw.dataset.flow); return; }
        const fd = t.closest('[data-finding]');
        if (fd) { showFinding(+fd.dataset.finding); return; }
        const tp = t.closest('[data-topic]');
        if (tp) { showTopic(tp.dataset.topic); closeMobileSidebar(); return; }
        const mo = t.closest('[data-moment]');
        if (mo) { flashMoment(+mo.dataset.moment); return; }
        const at = t.closest('[data-goto]');
        if (at) { setArea('review'); setTimeout(() => restoreFromUrl(at.dataset.goto), 0); return; }
        const lc = t.closest('[data-concept]');
        if (lc) { showConcept(lc.dataset.concept); closeMobileSidebar(); return; }
        const lt = t.closest('[data-learn-tab]');
        if (lt) { setLearnTab(lt.dataset.learnTab); return; }
        const qa = t.closest('[data-quiz]');
        if (qa) { const [qi, choice] = qa.dataset.quiz.split(':').map(Number); answerQuiz(qi, choice); return; }
        if (t.closest('[data-quiz-reset]')) { resetQuiz(); return; }
        const run = t.closest('[data-open-run]');
        if (run) {
            const box = run.closest('.noise-run');
            const keys = box.dataset.run.split(',');
            keys.forEach(k => S.expandedNoise.add(k));
            box.outerHTML = keys.map(k => { const [fi, hi] = k.split(':').map(Number); return renderHunk(fi, hi, box.dataset.withFile === '1'); }).join('');
            keys.forEach(k => { const el = document.getElementById('h-' + k.replace(':', '-')); if (el) hunkObserver?.observe(el); });
            return;
        }
        const rq = t.closest('[data-req]');
        if (rq) {
            S.overviewCollapsed = false; S.askedOpen = true; renderOverview();
            const li = document.getElementById('req-' + rq.dataset.req);
            if (li) { li.scrollIntoView({ block: 'center', behavior: 'smooth' }); li.classList.remove('flash'); void li.offsetWidth; li.classList.add('flash'); }
            return;
        }
        const copy = t.closest('[data-copy]');
        if (copy) { e.stopPropagation(); copyText(copy.dataset.copy, copy); return; }
        if (t.closest('.viewed-toggle')) return; // handled by change event
        const jf = t.closest('[data-jump-file]');
        if (jf) { jumpToFile(fileByPath.get(jf.dataset.jumpFile), +jf.dataset.jumpLine || 0); return; }
        const sn = t.closest('[data-show-noise]');
        if (sn) {
            const key = sn.dataset.showNoise; S.expandedNoise.add(key);
            const [fi, hi] = key.split(':').map(Number);
            const el = document.getElementById(`h-${fi}-${hi}`);
            el.outerHTML = renderHunk(fi, hi, grouped());
            hunkObserver?.observe(document.getElementById(`h-${fi}-${hi}`));
            return;
        }
        const ex = t.closest('[data-expand]');
        if (ex) { expandGap(ex, t.closest('[data-dir]')?.dataset.dir || 'all'); return; }
        const ie = t.closest('[data-inline-expand]');
        if (ie) { ie.nextElementSibling?.classList.remove('hidden'); ie.remove(); return; }
        const gf = t.closest('[data-goto-file]');
        if (gf) { const fi = +gf.dataset.gotoFile; setMode('files'); setTimeout(() => jumpToFile(fi), 0); return; }
        const st = t.closest('[data-section-toggle]');
        if (st) {
            const section = st.closest('.section');
            const c = section.classList.toggle('collapsed');
            c ? S.collapsedSections.add(section.dataset.key) : S.collapsedSections.delete(section.dataset.key);
            if (!c) renderSectionBody(section);
            return;
        }
        // Sidebar
        const mk = t.closest('[data-mark]');
        if (mk) {
            const [kind, i] = mk.dataset.mark.split(':'), on = mk.getAttribute('aria-pressed') !== 'true';
            setViewed(kind, +i, on);
            return;
        }
        const fileRow = t.closest('.tree-file');
        if (fileRow) { jumpToFile(+fileRow.dataset.fi); markCurrentTreeRow(fileRow); return; }
        const dirRow = t.closest('[data-dir]');
        if (dirRow) { dirRow.parentElement.classList.toggle('collapsed'); return; }
        const entry = t.closest('[data-entry]');
        if (entry) {
            if (S.area === 'learn') { setArea('review'); setTimeout(() => jumpToEntry(+entry.dataset.entry), 0); return; }
            jumpToEntry(+entry.dataset.entry); return;
        }
        const cf = t.closest('[data-check-fold]');
        if (cf) {
            const key = cf.dataset.checkFold, shut = !S.checkShut[key];
            S.checkShut[key] = shut; store.set('checkShut', S.checkShut);
            cf.setAttribute('aria-expanded', String(!shut));
            cf.parentElement.classList.toggle('shut', shut);
            return;
        }
        const gt = t.closest('[data-group-toggle]');
        if (gt) { gt.closest('.toc-group').classList.toggle('collapsed'); return; }
        const jg = t.closest('[data-jump-group]');
        if (jg) {
            const gi = +jg.dataset.jumpGroup;
            if (!grouped()) setMode('intent');
            closeMobileSidebar();
            setTimeout(() => jumpToGroup(gi), 0);
        }
    });
    document.addEventListener('change', e => {
        const v = e.target.closest('[data-viewed]');
        if (v) { setViewed(v.dataset.viewed[0], +v.dataset.viewed.slice(1), v.checked); return; }
        const ck = e.target.closest('[data-check]');
        if (ck) { setChecked(ck.dataset.check, ck.checked, ck); return; }
    });
    document.addEventListener('keydown', e => {
        if (e.key === 'Enter' && e.target.matches('.expand[data-expand]')) { expandGap(e.target); return; }
        const modalOpen = [...document.querySelectorAll('.modal')].find(m => !m.classList.contains('hidden'));
        if (e.key === 'Escape') {
            if (!document.getElementById('view-menu').classList.contains('hidden')) { closeViewMenu(); return; }
            if (modalOpen) { modalOpen.classList.add('hidden'); e.preventDefault(); return; }
            if (document.body.classList.contains('sidebar-open')) { closeMobileSidebar(); return; }
            if (e.target.id === 'toc-filter') { e.target.value = ''; applyFilter(''); e.target.blur(); return; }
            if (e.target.tagName === 'INPUT') { e.target.blur(); return; }
            if (S.focus && S.area === 'review') { clearFocus(); e.preventDefault(); return; }
        }
        if (modalOpen || e.metaKey || e.ctrlKey || e.altKey) return;
        if (['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName)) return;
        if (S.area === 'preview') {
            const fn = { ...previewKeys, x: switchApp, l: () => setArea('learn'), d: () => setArea('decisions'), b: toggleSidebar, t: toggleTheme, '?': () => document.getElementById('shortcut-modal').classList.toggle('hidden') }[e.key];
            if (fn) { fn(); e.preventDefault(); }
            return;
        }
        if (S.area === 'decisions') {
            const decisionKeys = { x: switchApp,
                d: () => setArea('review'), l: () => setArea('learn'), j: () => stepTopic(1), k: () => stepTopic(-1),
                b: toggleSidebar, t: toggleTheme,
                '?': () => document.getElementById('shortcut-modal').classList.toggle('hidden'),
            };
            const fn = decisionKeys[e.key];
            if (fn) { fn(); e.preventDefault(); }
            return;
        }
        if (S.area === 'learn') {
            const learnKeys = { x: switchApp,
                l: () => setArea('review'), d: () => setArea('decisions'), j: () => stepConcept(1), k: () => stepConcept(-1),
                e: () => setLearnTab('explain'), q: () => setLearnTab('quiz'),
                b: toggleSidebar, t: toggleTheme,
                '?': () => document.getElementById('shortcut-modal').classList.toggle('hidden'),
            };
            const fn = learnKeys[e.key];
            if (fn) { fn(); e.preventDefault(); }
            return;
        }
        const keys = {
            l: () => setArea('learn'), d: () => setArea('decisions'), x: switchApp,
            j: () => navigateChange(1), k: () => navigateChange(-1),
            n: () => jumpSection(1), p: () => jumpSection(-1),
            f: () => switchMode('files'), i: () => switchMode('intent'), r: () => switchMode('flow'),
            u: () => setView('unified'), s: () => setView('split'),
            o: () => {
                if (S.focus) { clearFocus(); return; }
                const i = grouped() ? currentGroupIdx() : currentFileIdx();
                if (i >= 0) focusOne((grouped() ? 'g' : 'f') + i);
            },
            m: () => setHideNoise(!S.hideNoise),
            w: () => setWrap(!S.wrap),
            b: toggleSidebar, t: toggleTheme,
            v: () => {
                // Sections: mark the one being read and go to the next unviewed one.
                if (grouped() && groups.length) {
                    const gi = currentGroupIdx();
                    if (gi < 0) return;
                    const on = !isViewed('g', gi);
                    setViewed('g', gi, on);
                    if (!on) return;
                    const inFocus = groups.findIndex((_, i) => S.focus?.keys.has('g' + i) && !isViewed('g', i));
                    const next = inFocus >= 0 ? inFocus : groups.findIndex((_, i) => i > gi && !isViewed('g', i));
                    const any = next >= 0 ? next : groups.findIndex((_, i) => !isViewed('g', i));
                    if (any >= 0) jumpToGroup(any, true); else toast('All sections viewed.');
                    return;
                }
                const fi = currentFileIdx();
                if (fi < 0) return;
                const on = !isViewed('f', fi);
                setViewed('f', fi, on);
                // Marking viewed moves on to the next unviewed file (Gerrit's "reviewed, next").
                if (on && S.mode === 'files') {
                    const ord = fileOrder(), rest = ord.slice(ord.indexOf(fi) + 1).concat(ord);
                    const next = rest.find(i => !isViewed('f', i));
                    if (next !== undefined) jumpToFile(next); else toast('All files viewed.');
                }
            },
            '/': () => { if (isMobile()) document.body.classList.add('sidebar-open'); document.getElementById('toc-filter').focus(); },
            '?': () => document.getElementById('shortcut-modal').classList.toggle('hidden'),
        };
        const fn = keys[e.key];
        // Keyboard moves jump instantly: smooth scrolls pile up when a key is held.
        if (fn) { instantScroll = true; try { fn(); } finally { instantScroll = false; } e.preventDefault(); }
    });
    window.matchMedia('(max-width: 860px)').addEventListener('change', () => { closeMobileSidebar(); applyBodyClasses(); if (S.view === 'split') renderMain(true); });
}

function markCurrentTreeRow(row) {
    document.querySelectorAll('.tree-row.current').forEach(r => r.classList.remove('current'));
    row.classList.add('current');
}

function setupSidebarResize() {
    const handle = document.getElementById('sidebar-resize');
    const sidebar = document.getElementById('sidebar');
    // A variable on the page, not the sidebar's own width: the header's tabs line up with it too.
    const setWidth = w => document.documentElement.style.setProperty('--sidebar-width', w + 'px');
    const saved = store.get('sidebarWidth', 0);
    if (saved) setWidth(saved);
    handle.addEventListener('mousedown', (e) => {
        e.preventDefault();
        const startX = e.clientX, startW = sidebar.offsetWidth;
        handle.classList.add('dragging');
        const move = (ev) => setWidth(Math.max(200, Math.min(560, startW + ev.clientX - startX)));
        const up = () => {
            handle.classList.remove('dragging');
            store.set('sidebarWidth', sidebar.offsetWidth);
            document.removeEventListener('mousemove', move); document.removeEventListener('mouseup', up);
        };
        document.addEventListener('mousemove', move); document.addEventListener('mouseup', up);
    });
}

// --- UI helpers: toast, dialog, clipboard ---
function toast(msg, kind = '', ms = 4500) {
    const area = document.getElementById('toast-area');
    const el = document.createElement('div');
    el.className = 'toast ' + kind;
    el.innerHTML = `<span>${esc(msg)}</span><button class="x" aria-label="Dismiss">✕</button>`;
    el.querySelector('.x').onclick = () => el.remove();
    area.appendChild(el);
    [...area.querySelectorAll('.toast:not(#stale-notice)')].slice(0, -3).forEach(old => old.remove());
    setTimeout(() => el.remove(), ms);
}

/** Send JSON to the server. It says which code the page shows, since another tab may have refreshed the review. */
function postJson(path, body, options = {}) {
    return fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Perspica-Key': S.data?.key || '' }, body: JSON.stringify(body), ...options });
}

// --- When the code changes while the review is open ---
const CHECK_EVERY = 4000;
const stale = {
    last: null,        // the code as of the last check, which has to hold still before the notice shows
    dismissed: null,   // the code that was there when the notice was dismissed
    quietUntil: 0,     // and how long to leave it at that, since an agent may be writing more
};

function watchForChanges() {
    if (S.static || !S.data.can_change) return;
    const check = async () => {
        if (document.hidden) return;
        let now;
        try { now = await (await fetch('/api/changed')).json(); } catch { return; }
        if (!now.key) return;
        const steady = now.key === stale.last;
        stale.last = now.key;
        if (now.key === S.data.key) { document.getElementById('stale-notice')?.remove(); return; }
        if (!steady || now.key === stale.dismissed || Date.now() < stale.quietUntil) return;
        showStale(now);
    };
    const loop = () => setTimeout(async () => { await check(); loop(); }, CHECK_EVERY);
    check().then(loop);
    document.addEventListener('visibilitychange', check);
}

function showStale(now) {
    const n = now.files.length, first = now.files[0];
    const where = !n ? '' : `<span class="where">${esc(first)}</span>${n > 1 ? ` and ${n - 1} other file${pl(n - 1)}` : ''}`;
    const kept = [hasLlmGroups() && 'analysis', learnData()?.concepts?.length && 'lessons', S.data.decisions && 'decisions'].filter(Boolean);
    let el = document.getElementById('stale-notice');
    if (el?.dataset.key === now.key) return;
    if (!el) {
        el = document.createElement('div');
        el.id = 'stale-notice';
        el.className = 'toast';
        el.setAttribute('role', 'status');
        document.getElementById('toast-area').appendChild(el);
    }
    el.dataset.key = now.key;
    el.innerHTML = `<div class="stale-text"><strong>The code has changed</strong>${where ? `<div>${where}</div>` : ''}${
        kept.length ? `<div>Your ${kept.join(' and ')} will need another run.</div>` : ''}</div>
        <div class="stale-actions"><button class="plain-btn" data-stale="later">Not now</button><button class="accent-btn primary" data-stale="refresh">Refresh</button></div>`;
    el.querySelector('[data-stale="later"]').onclick = () => {
        stale.dismissed = now.key;
        stale.quietUntil = Date.now() + 2 * 60 * 1000;
        el.remove();
    };
    el.querySelector('[data-stale="refresh"]').onclick = e => refreshReview(e.currentTarget);
}

/** Review the code as it is now. The page reloads, and the URL brings you back to where you were. */
async function refreshReview(btn, sure = false) {
    // Both versions stop with it. preview.js isn't in an exported page, and neither is this button.
    if (!sure) { clearing('Clear and refresh', () => refreshReview(btn, true), true); return; }
    btn.disabled = true;
    btn.textContent = 'Refreshing…';
    try {
        await sendProgress();
        const resp = await postJson('/api/refresh', {});
        if (!resp.ok) throw new Error((await resp.json()).error);
        if (progressTimer) await sendProgress();
        location.reload();
    } catch (e) {
        toast(truncate(e.message || 'Couldn\'t reach perspica. Is it still running?', 300), 'error', 9000);
        btn.disabled = false;
        btn.textContent = 'Refresh';
    }
}

// --- Posting the review on your pull request ---
/** The author's quiz answers, kept by the server so a PR comment can carry their first-try score. */
function saveQuizAnswers(answers) {
    if (S.static || !answers.length) return;
    postJson('/api/quiz', { answers, key: S.data.key }).catch(() => {});
}

/** Answers saved by the server, from `perspica learn` or another browser, for concepts this browser hasn't
 *  started. The latest answer to each question is the one shown. */
function mergeSavedQuiz(answers) {
    for (const c of learnData()?.concepts || []) {
        const k = quizKey(c);
        if (S.quiz[k]) continue;
        const entry = { answers: {} };
        (c.lesson?.quiz || []).forEach((q, i) => {
            const mine = answers.filter(a => a.concept === k && a.question === q.question);
            if (mine.length) entry.answers[i] = mine[mine.length - 1].choice;
        });
        if (Object.keys(entry.answers).length) S.quiz[k] = entry;
    }
}

/** Answers given in this browser before the server kept them. The server keeps the first it sees. */
function localQuizAnswers() {
    const out = [];
    for (const c of learnData()?.concepts || []) {
        const ans = S.quiz[quizKey(c)]?.answers || {};
        (c.lesson?.quiz || []).forEach((q, i) => { if (ans[i] !== undefined) out.push({ concept: quizKey(c), question: q.question, choice: ans[i] }); });
    }
    return out;
}

async function loadPr(fresh = false) {
    try {
        const resp = await postJson('/api/pr', { fresh });
        S.pr = await resp.json();
    } catch { S.pr = null; }
    renderPostButton();
    return S.pr;
}

function renderPostButton() {
    const btn = document.getElementById('post-btn');
    if (!btn) return;
    const pr = S.pr?.available && S.pr.pr;
    btn.classList.toggle('hidden', !pr?.own || !!S.static);
    if (!pr) return;
    btn.textContent = pr.comment ? `Update PR #${pr.number}…` : `Post to PR #${pr.number}…`;
    btn.title = pr.problem || `Post this review as a comment on ${pr.repo}#${pr.number}`;
}

async function startPost() {
    saveQuizAnswers(localQuizAnswers());
    const st = await loadPr(true);
    const pr = st?.pr;
    if (!st?.available || !pr) { toast(st?.error || 'No pull request to post to.', 'error'); return; }
    // Saved answers arrive just before the score is asked for.
    const score = st.score || { right: 0, answered: 0, total: 0 };
    const set = st.settings || {};
    const concerns = S.data.concerns?.length || 0;
    const lessons = (learnData()?.concepts || []).filter(c => c.lesson).length;
    const done = score.total > 0 && score.answered === score.total;
    // `forced`: the repo requires it, so it's ticked and can't be unticked.
    const opt = (id, on, label, note, disabled = false, sub = false, forced = false) =>
        `<label class="check${sub === 'sub2' ? ' sub sub2' : sub ? ' sub' : ''}${disabled && !forced ? ' off' : ''}"><input type="checkbox" id="${id}"${(on && !disabled) || forced ? ' checked' : ''}${disabled ? ' disabled' : ''}><span>${label}${note ? `<span class="opt-note">${note}</span>` : ''}</span></label>`;
    showDialog({
        title: `${pr.comment ? 'Update' : 'Post'} perspica's comment on PR #${pr.number}`,
        body: `<p class="muted">One comment on <b>${esc(pr.repo)}#${pr.number}</b>, from your GitHub account${pr.me ? ` (${esc(pr.me)})` : ''}. Posting again updates it. Nothing from your agent sessions goes in: no prompts, no Decisions.</p>
            ${pr.problem ? `<p class="setup-note">${esc(pr.problem)}</p>` : ''}
            <div class="post-options">
                ${opt('po-concerns', set.concerns, 'Concerns', concerns ? `${concerns} from Analyze` : 'None yet. Analyze first.', !concerns)}
                ${opt('po-lessons', set.lessons || pr.require_author, 'Lessons and quiz', (lessons ? `${lessons} lesson${pl(lessons)}, ${score.total} question${pl(score.total)}` : 'None yet. Open Learn first.') + (pr.require_author ? '. Always included in this repo.' : ''), !lessons || pr.require_author, false, pr.require_author && !!lessons)}
                ${opt('po-score', set.quiz_score || pr.require_author, 'My quiz score, as a badge', (done ? (score.tries > 1 ? `${score.latest} of ${score.total} right on try ${score.tries}, ${score.right} the first time` : `${score.right} of ${score.total} right first try`) : score.total ? `Answer all ${score.total} questions in Learn first. ${score.answered} so far.` : '') + (pr.require_author ? '. Always included in this repo, which needs every question right before merging.' : ''), !done || pr.require_author, true, pr.require_author && done)}
                ${opt('po-ask', set.ask_quiz || set.require_quiz, 'Ask reviewers to take the quiz', 'Suggested in the comment. It\'s optional for them.', !lessons, true)}
                ${opt('po-require', set.require_quiz, 'Wait for a reviewer to pass before merging', pr.action ? 'The perspica check waits until one passes. Make it a required check to block merging.' : 'Needs the perspica check in this repo: run <code>perspica github init</code>', !pr.action || !lessons || !(set.ask_quiz || set.require_quiz), 'sub2')}
            </div>
            <div id="po-notes" class="post-notes"></div>
            <div class="field-label">Preview <span class="muted" id="po-size"></span></div>
            <div class="post-preview" id="po-preview"><span class="muted">Loading…</span></div>`,
        actions: [
            { label: 'Cancel' },
            { label: pr.comment ? 'Update comment' : 'Post comment', primary: true, busy: 'Posting…', onClick: () => postComment(pr) },
        ],
    });
    const box = document.querySelector('#dialog .post-options');
    const sync = () => {
        const l = document.getElementById('po-lessons');
        const ask = document.getElementById('po-ask');
        for (const id of ['po-score', 'po-ask', 'po-require']) {
            const el = document.getElementById(id);
            const off = !l.checked || (id === 'po-score' ? !done || pr.require_author : id === 'po-require' ? !pr.action || !ask.checked : false);
            const forced = id === 'po-score' && pr.require_author && done && l.checked;
            el.disabled = off; if (forced) el.checked = true;
            el.closest('label').classList.toggle('off', off && !forced);
        }
        updatePostPreview();
    };
    box.addEventListener('change', sync);
    if (pr.problem) document.querySelector('#dialog-actions .primary').disabled = true;
    updatePostPreview();
}

function postSettings() {
    const on = id => { const el = document.getElementById(id); return !!el && el.checked && !el.disabled; };
    const prev = S.pr?.settings || {};
    // A choice that can't be made now (no concerns yet, say) keeps what was saved, for next time.
    const keep = (id, key) => document.getElementById(id)?.disabled ? !!prev[key] : on(id);
    return { concerns: keep('po-concerns', 'concerns'), lessons: keep('po-lessons', 'lessons'), quiz_score: keep('po-score', 'quiz_score'), ask_quiz: keep('po-ask', 'ask_quiz'), require_quiz: keep('po-require', 'require_quiz') };
}

let previewTimer = 0, previewSeq = 0;
function updatePostPreview() {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(async () => {
        const seq = ++previewSeq;
        const box = document.getElementById('po-preview');
        if (!box) return;
        try {
            const settings = postSettings();
            // What's posted leaves out choices that can't apply now.
            for (const [id, key] of [['po-concerns', 'concerns'], ['po-lessons', 'lessons'], ['po-score', 'quiz_score'], ['po-ask', 'ask_quiz'], ['po-require', 'require_quiz']]) if (document.getElementById(id)?.disabled) settings[key] = false;
            const resp = await postJson('/api/pr/preview', { settings });
            const p = await resp.json();
            if (seq !== previewSeq) return;
            if (!resp.ok) throw new Error(p.error || `HTTP ${resp.status}`);
            box.innerHTML = p.html || `<pre>${esc(p.markdown)}</pre>`;
            document.getElementById('po-size').textContent = `${p.chars.toLocaleString()} of 65,536 characters`;
            document.getElementById('po-notes').innerHTML = (p.notes || []).map(n => `<p class="setup-note">${richText(n, false)}</p>`).join('');
        } catch (e) { if (seq === previewSeq) box.innerHTML = `<p class="setup-note">Couldn't build the preview: ${esc(e.message)}</p>`; }
    }, 150);
}

async function postComment(pr) {
    const settings = postSettings();
    const sent = { ...settings };
    for (const [id, key] of [['po-concerns', 'concerns'], ['po-lessons', 'lessons'], ['po-score', 'quiz_score'], ['po-ask', 'ask_quiz'], ['po-require', 'require_quiz']]) if (document.getElementById(id)?.disabled) sent[key] = false;
    // Saved as chosen; sent as it can apply.
    try {
        const resp = await postJson('/api/pr/post', { settings: sent });
        const r = await resp.json();
        if (!resp.ok) throw new Error(r.error || `HTTP ${resp.status}`);
        await loadPr();
        showDialog({
            title: r.updated ? 'Comment updated' : 'Comment posted',
            body: `<p>perspica's comment is on <a href="${esc(r.url)}" target="_blank" rel="noopener">${esc(pr.repo)}#${pr.number}</a>.</p>
                ${pr.action ? '' : '<p class="muted">Add the perspica check to this repo with <code>perspica github init</code>. It grades the reviewer quiz and gives every pull request a summary.</p>'}`,
            actions: [{ label: 'Close', primary: true }],
        });
    } catch (e) {
        document.getElementById('po-notes').innerHTML = `<p class="setup-note">Not posted: ${esc(e.message)}</p>`;
    }
}

function showDialog({ title, body, actions }) {
    const dlg = document.getElementById('dialog');
    document.getElementById('dialog-title').textContent = title;
    document.getElementById('dialog-body').innerHTML = body;
    const act = document.getElementById('dialog-actions');
    act.innerHTML = '';
    for (const a of actions) {
        const b = document.createElement('button');
        b.className = a.primary ? 'accent-btn primary' : 'plain-btn';
        b.textContent = a.label;
        // `busy`: the action is async and the dialog stays open, showing it, until it settles.
        b.onclick = async () => {
            if (!a.busy) { dlg.classList.add('hidden'); a.onClick?.(); return; }
            b.disabled = true; b.textContent = a.busy;
            try { await a.onClick?.(); } finally { b.disabled = false; b.textContent = a.label; }
        };
        act.appendChild(b);
    }
    dlg.classList.remove('hidden');
    act.lastChild?.focus();
}

async function copyText(text, btn) {
    try {
        await navigator.clipboard.writeText(text);
        btn.classList.add('copied'); btn.innerHTML = IC.check;
        setTimeout(() => { btn.classList.remove('copied'); btn.innerHTML = IC.copy; }, 1200);
    } catch { toast('Clipboard unavailable'); }
}

// --- Text helpers ---
/** Model-written text: `code` spans rendered as code, linked to the change when they name one (and `links`). */
function richText(s, links = true) {
    return esc(s).replace(/`([^`\n]{1,120})`/g, (_, code) => {
        const id = links ? entryIdByName(code) : undefined;
        return id === undefined ? `<code>${code}</code>` : `<button class="code-link" data-entry="${id}" title="Go to this change"><code>${code}</code></button>`;
    });
}

/** Changed item named by `name` (escaped), matching the full name or its last segment. */
function entryIdByName(name) {
    if (!nameIndex) {
        nameIndex = new Map();
        for (const e of E.values()) {
            const full = (e.short || String(e.text).split(/: | → /)[0]).replace(/^[+−~] /, '').replace(/ \([^)]*\)$/, '');
            for (const k of [full, full.split(/::|\./).pop()]) if (k && !nameIndex.has(esc(k))) nameIndex.set(esc(k), e.id);
        }
    }
    const key = name.replace(/\(\)$/, '');
    return nameIndex.get(key) ?? nameIndex.get(key.split(/::|\./).pop());
}

function esc(s) { return s == null ? '' : String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
function pl(n) { return n === 1 ? '' : 's'; }
function truncate(s, n) { s = String(s ?? ''); return s.length > n ? s.slice(0, n - 1) + '…' : s; }
function shortPath(p) { if (!p) return ''; const parts = p.split('/'); return parts.length > 3 ? '…/' + parts.slice(-2).join('/') : p; }
function baseName(p) { return (p || '').split('/').pop(); }
function splitLines(s) { if (!s) return []; const l = s.split('\n'); if (l[l.length - 1] === '') l.pop(); return l; }
function fileCounts(fi) {
    let add = 0, del = 0;
    for (const h of S.data.results[fi].hunks) for (const c of h.changes) { if (c.kind === 'added') add++; else if (c.kind === 'removed') del++; }
    return { add, del };
}

const IC = {
    copy: '<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M0 6.75C0 5.784.784 5 1.75 5h1.5a.75.75 0 0 1 0 1.5h-1.5a.25.25 0 0 0-.25.25v7.5c0 .138.112.25.25.25h7.5a.25.25 0 0 0 .25-.25v-1.5a.75.75 0 0 1 1.5 0v1.5A1.75 1.75 0 0 1 9.25 16h-7.5A1.75 1.75 0 0 1 0 14.25Z"/><path d="M5 1.75C5 .784 5.784 0 6.75 0h7.5C15.216 0 16 .784 16 1.75v7.5A1.75 1.75 0 0 1 14.25 11h-7.5A1.75 1.75 0 0 1 5 9.25Zm1.75-.25a.25.25 0 0 0-.25.25v7.5c0 .138.112.25.25.25h7.5a.25.25 0 0 0 .25-.25v-7.5a.25.25 0 0 0-.25-.25Z"/></svg>',
    check: '<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M13.78 4.22a.75.75 0 0 1 0 1.06l-7.25 7.25a.75.75 0 0 1-1.06 0L2.22 9.28a.75.75 0 0 1 1.06-1.06L6 10.94l6.72-6.72a.75.75 0 0 1 1.06 0Z"/></svg>',
};

// --- Syntax highlighting (lazy, whole-file context) ---
const LANG_MAP = { TypeScript: 'typescript', Tsx: 'typescript', Python: 'python', Rust: 'rust', Go: 'go', Java: 'java', C: 'c', Scala: 'scala', CSharp: 'csharp', Kotlin: 'kotlin', Php: 'php', Ruby: 'ruby' };
const EXT_MAP = { js: 'javascript', mjs: 'javascript', cjs: 'javascript', json: 'json', css: 'css', html: 'xml', xml: 'xml', svg: 'xml', md: 'markdown', yml: 'yaml', yaml: 'yaml', sh: 'bash', toml: 'ini', ini: 'ini', sql: 'sql', rb: 'ruby', kt: 'kotlin', kts: 'kotlin', swift: 'swift', cpp: 'cpp', hpp: 'cpp', cs: 'csharp', php: 'php' };
const MAX_HIGHLIGHT_CHARS = 400_000;

function fileLang(fi) {
    const f = S.data.files[fi];
    if (LANG_MAP[f.language]) return LANG_MAP[f.language];
    return EXT_MAP[(f.new_path.split('.').pop() || '').toLowerCase()] || null;
}

/** highlight.js misses regexes inside `${…}`, so one holding a backtick starts a string that runs on for pages. */
function teachRegexInTemplates() {
    if (typeof hljs === 'undefined') return;
    const regex = { className: 'regexp', begin: /(?<=[(,=:[!&|?]\s*)\/(?![*\/])(?:[^\/\\\n[]|\\.|\[(?:[^\]\\\n]|\\.)*\])+\/[a-z]*/, relevance: 0 };
    for (const lang of ['javascript', 'typescript']) {
        const seen = new Set();
        const walk = (mode) => {
            if (!mode || typeof mode !== 'object' || seen.has(mode)) return;
            seen.add(mode);
            if ((mode.className || mode.scope) === 'subst' && Array.isArray(mode.contains)) mode.contains.unshift(regex);
            for (const m of [...(mode.contains || []), ...(mode.variants || []), mode.starts]) walk(m);
        };
        walk(hljs.getLanguage(lang));
    }
}
teachRegexInTemplates();

function highlightFile(fi) {
    if (hlCache.has(fi)) return hlCache.get(fi);
    let entry = null;
    const lang = fileLang(fi);
    const f = S.data.files[fi];
    if (typeof hljs !== 'undefined' && lang && hljs.getLanguage(lang) && (f.old_source.length + f.new_source.length) < MAX_HIGHLIGHT_CHARS) {
        try {
            entry = {
                old: splitHighlighted(hljs.highlight(f.old_source || '', { language: lang, ignoreIllegals: true }).value),
                new: splitHighlighted(hljs.highlight(f.new_source || '', { language: lang, ignoreIllegals: true }).value),
            };
        } catch { entry = null; }
    }
    hlCache.set(fi, entry);
    return entry;
}

// Split highlighted HTML into lines, re-opening spans that cross line breaks.
function splitHighlighted(html) {
    const out = [];
    let open = [];
    for (const raw of html.split('\n')) {
        let line = open.join('') + raw;
        const tags = raw.match(/<span[^>]*>|<\/span>/g) || [];
        for (const t of tags) t === '</span>' ? open.pop() : open.push(t);
        out.push(line + '</span>'.repeat(open.length));
    }
    return out;
}

function hl(fi, side, lineNum, text, lang) {
    const cache = highlightFile(fi);
    const lines = cache && (side === 'old' ? cache.old : cache.new);
    if (lines && lineNum > 0 && lineNum <= lines.length) {
        const cached = lines[lineNum - 1];
        // Guard against misaligned lines (e.g. CRLF handling differences).
        if (plainLen(cached) === (text || '').length) return cached;
    }
    return esc(text || '');
}

function plainLen(html) {
    return html.replace(/<[^>]*>/g, '').replace(/&(#\d+|#x[\da-f]+|\w+);/gi, 'x').length;
}

// --- Word diff ---
function wordDiff(a, b) {
    let p = 0; const min = Math.min(a.length, b.length);
    while (p < min && a[p] === b[p]) p++;
    let s = 0;
    while (s < min - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
    return { prefix: p, delA: a.length - p - s, delB: b.length - p - s };
}

function wordHtml(fi, side, lineNum, text, wd, type, lang) {
    const len = type === 'del' ? wd.delA : wd.delB;
    const base = hl(fi, side, lineNum, text, lang);
    // Skip highlighting when the whole line changed (no signal) or nothing did.
    if (len === 0 || len === (text || '').length) return base;
    return wrapRange(base, wd.prefix, wd.prefix + len, type === 'del' ? 'word-del' : 'word-add');
}

// Wrap plain-text range [from, to) of an HTML string in a span, counting
// entities as one character and closing/reopening across tag boundaries.
function wrapRange(html, from, to, cls) {
    let out = '', pos = 0, inside = false;
    const open = `<span class="${cls}">`;
    for (let i = 0; i < html.length;) {
        if (html[i] === '<') {
            const end = html.indexOf('>', i);
            const tag = html.slice(i, end + 1);
            out += inside ? '</span>' + tag + open : tag;
            i = end + 1;
            continue;
        }
        if (pos === from && !inside && from < to) { out += open; inside = true; }
        let ch = html[i];
        if (ch === '&') { const end = html.indexOf(';', i); if (end > i && end - i < 10) ch = html.slice(i, end + 1); }
        out += ch;
        i += ch.length;
        pos++;
        if (pos === to && inside) { out += '</span>'; inside = false; }
    }
    if (inside) out += '</span>';
    return out;
}

init();
