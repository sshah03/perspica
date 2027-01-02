// How the checks and using both versions by hand go together.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { openBrowser } from './browser.mjs';
import { openShop, plan, PERSPICA } from './shop.mjs';

let page, repo, write, behavior, pids, text, press, close, started;
before(async () => { ({ page, repo, write, behavior, pids, text, press, close } = await openShop(7976)); });
after(() => close?.());

const checks = [
    { title: 'Add a note', about: 'Someone adds a note, and it is counted.', expect: 'same', page: '/notes', steps: [{ click: 'button:has-text("Add note")' }, { wait: '#n:has-text("1 saved")' }] },
    { title: 'Read the notes', expect: 'same', page: '/notes' },
    { title: 'Send a note', expect: 'same', request: { method: 'POST', path: '/notes' } },
    { title: 'Read them again', expect: 'same', request: { path: '/notes' } },
    { title: 'See the shop', expect: 'change', page: '/' },
    { title: 'Wait for a count', expect: 'same', page: '/counts-itself', steps: [{ wait: '#n:has-text("1 saved")' }] },
    { title: 'Still up', expect: 'same', request: { path: '/api/ok' } },
];
const state = () => page.run(`document.getElementById('preview-state').innerText.replace(/\\s+/g, ' ')`);
const asked = () => page.run(`!document.getElementById('dialog').classList.contains('hidden') ? document.getElementById('dialog').innerText : ''`);
const up = () => page.until(`isUp() && !B.data.step && !B.opening`, 'both versions', 60000);
/** How many notes each version has. */
const notes = async () => Promise.all((await behavior()).ports.map(async p => +/(\d+) saved/.exec(await (await fetch(`http://127.0.0.1:${p}/notes`)).text())[1]));

test('every check starts with fresh data, and so do both versions afterwards', async () => {
    write('.perspica/preview.json', JSON.stringify({ ...plan, checks }));
    await page.until(`document.querySelector('.b-page [data-b="run"]')`);
    assert.equal(await state(), '');
    await press('.b-page [data-b="run"]');
    await press('#dialog-actions .primary');
    await page.until(`/Stop$/.test(document.getElementById('preview-state').innerText.trim())`);
    await page.until(`document.querySelector('.b-card')`, 'the results', 150000);
    const saved = (await behavior()).results.checks.slice(0, 4).map(c => [c.before, c.again, c.after].map(o => +/(\d+) saved/.exec(o.text)[1]));
    assert.deepEqual(saved, [[1, 1, 1], [0, 0, 0], [1, 1, 1], [0, 0, 0]]);
    // Two starts more in each of the three passes. A page that sends something by itself needs none. The new
    // version differs at both checks that save, so each of them is started once more to be sure, and the old
    // version goes through all of it again.
    started = pids().length;
    assert.equal(started, 3 * 3 + 2 + 2 + 3);
    assert.deepEqual(await notes(), [0, 0]);
    // Stop belongs to it everywhere. Start fresh is only where there is something to clear.
    assert.equal(await state(), 'Stop both versions');
});

test('a check can be tried by hand in the app, or its steps taken', async () => {
    await page.run(`foldGroup('same', false)`);
    await page.run(`(B.open[B.items.find(i => i.check.title === 'Add a note').key] = true, renderPreview())`);
    await press('.b-card:not(.folded) [data-b="try"]');
    await page.until(`B.view === 'app'`);
    await up();
    assert.equal(await state(), 'Start fresh Stop');
    const side = () => page.run(`document.getElementById('sidebar').innerText`);
    assert.match(await side(), /Add a note\s+Someone adds a note, and it is counted\.\s+Click Add note\s+Wait for 1 saved\s+Do the steps for me/);
    assert.deepEqual(await notes(), [0, 0]);
    // Nothing had been done in them, so they didn't have to start again.
    assert.equal(pids().length, started);
    await press('[data-b="take"]');
    await page.until('B.took');
    await page.until(`B.states.filter(s => s?.done).length === 2`, 'the steps', 30000);
    assert.deepEqual(await notes(), [1, 1]);
    assert.equal(await page.run(`document.querySelectorAll('.b-steps .done').length`), 2);
    assert.match(await side(), /Start over/);
    // Steps that changed since they were shown aren't taken.
    const other = await page.run(`postJson('/api/preview/open', { page: '/notes', check: 'Add a note', take: true, plan: 'other' }).then(r => r.status)`);
    assert.equal(other, 409);
    // Those are the check's steps and not someone's work, so nothing is asked.
    await press('.b-try [data-b="try"]');
    await page.until(`!B.took`);
    await up();
    assert.equal(await asked(), '');
    assert.deepEqual(await notes(), [0, 0]);
    started += 2;
    assert.equal(pids().length, started);
});

test('a difference can be answered from the app', async () => {
    await press('.b-check .concept-title[data-title="See the shop"]');
    await page.until(`B.trying === 'See the shop' && B.urls && !B.opening`);
    assert.match(await page.run(`document.querySelector('.b-try').innerText`), /Is the saved difference what you want\? See it\s+Yes\s+No/);
    // There are no steps to take when opening the page is all of it.
    assert.equal(await page.run(`!!document.querySelector('[data-b="take"]')`), false);
    await press('.b-try [data-b="ok"]');
    assert.equal(await page.run(`document.querySelector('.b-try [data-b="ok"]').getAttribute('aria-pressed')`), 'true');
    // The other four are still open, and it's still the app that's shown.
    assert.equal(await page.run(`B.view + previewOpen().length`), 'app4');
    await press('.b-check .concept-title[data-title="Add a note"]');
    await page.until(`B.trying === 'Add a note' && B.urls && !B.opening`);
});

test('asks before clearing what someone did by hand', async () => {
    await page.until(`document.querySelectorAll('#preview-app iframe').length === 2`);
    await new Promise(r => setTimeout(r, 1000));
    const box = await page.run(`(() => { const r = document.querySelector('#preview-app .before iframe').getBoundingClientRect(); return [r.width, r.height]; })()`);
    assert.ok(box[0] > 100 && box[1] > 100, String(box));
    const scale = await page.run(`(() => { const f = document.querySelector('#preview-app .before iframe'); return f.getBoundingClientRect().width / f.offsetWidth; })()`);
    await page.tap('#preview-app .before iframe', 50 * scale, 125 * scale);
    for (const end = Date.now() + 8000; !(await behavior()).changed && Date.now() < end;) await new Promise(r => setTimeout(r, 100));
    assert.deepEqual([(await behavior()).changed, await notes()], [true, [1, 0]]);
    assert.deepEqual(await notes(), [1, 0]);
    await press('#preview-state [data-b="start"]');
    await page.until(`!document.getElementById('dialog').classList.contains('hidden')`);
    assert.match(await asked(), /Clear what you did in App and API\?\s+Both versions start again with fresh data\. Your results and answers stay\.\s+Cancel\s+Start fresh/);
    await press('#dialog-actions button');
    assert.deepEqual(await notes(), [1, 0]);
    await press('#preview-state [data-b="start"]');
    await page.until(`!document.getElementById('dialog').classList.contains('hidden')`);
    await press('#dialog-actions .primary');
    await page.until(`!isUp() || B.data.step`);
    await up();
    assert.deepEqual(await notes(), [0, 0]);
    assert.ok((await behavior()).results);
});

test('only a button or picking a check starts them, and not opening App', async () => {
    const off = async () => { await new Promise(r => setTimeout(r, 500)); assert.equal(await page.run(`!!B.data.step || isUp()`), false); };
    await press('#preview-state [data-b="stop"]');
    await page.until(`!isUp() && !document.getElementById('preview-state').innerText`);
    assert.match(await text(), /Both versions are off[\s\S]*Start both versions/);
    await page.run(`(showView('checks'), showView('app'))`);
    await off();
    await page.reload();
    await page.until(`B.view === 'app' && document.querySelector('.b-page [data-b="start"]')`);
    await off();
    await page.run(`showView('api')`);
    await off();
    await page.run(`showView('app')`);
    await press('.b-check .concept-title[data-title="Read the notes"]');
    await page.until(`isUp() && B.urls && !B.opening && B.trying === 'Read the notes'`, 'the check that was picked', 60000);
    // Nothing was built again for it.
    assert.deepEqual((await behavior()).build[0], [false, false]);
    assert.equal(await page.run(`document.querySelectorAll('#preview-app iframe').length`), 2);
});

test('stopping is no error, and a check picked right after it starts them again', async () => {
    const error = () => page.run(`B.error || B.openError || document.querySelector('.b-failed')?.innerText || ''`);
    // Stopped while a check has both start again.
    await press('#preview-state [data-b="start"]');
    await page.until(`B.data.step`);
    await up();
    await page.run(`document.querySelector('.b-check .concept-title[data-title="Read the notes"]').click()`);
    await press('#preview-state [data-b="halt"]');
    await page.until(`!isUp() && !B.opening && !B.data.step`, 'both off', 60000);
    assert.equal(await error(), '');
    assert.match(await text(), /Both versions are off/);
    // Stopped while they start.
    await press('.b-page [data-b="start"]');
    await press('#preview-state [data-b="halt"]');
    await page.until(`!isUp() && !B.data.step`, 'both off again', 60000);
    assert.equal(await error(), '');
    // Start fresh, a check and Stop, faster than either can begin.
    await press('.b-page [data-b="start"]');
    await up();
    await page.until(`document.querySelector('#preview-state [data-b="start"]')`);
    await page.run(`(document.querySelector('#preview-state [data-b="start"]').click(), document.querySelector('.b-check .concept-title[data-title="Read the notes"]').click(), 1)`);
    await press('#preview-state [data-b="halt"]');
    await page.until(`!isUp() && !B.data.step && !B.opening`, 'both off once more', 60000);
    await new Promise(r => setTimeout(r, 1500));
    assert.deepEqual([await page.run(`isUp() || !!B.data.step`), (await behavior()).ports, await error()], [false, null, '']);
    // And a check picked while they're still stopping.
    await press('.b-page [data-b="start"]');
    await up();
    await press('#preview-state [data-b="stop"]');
    await page.until(`(() => { if (isUp()) return false; document.querySelector('.b-check .concept-title[data-title="Read the notes"]').click(); return true; })()`);
    await page.until(`isUp() && B.urls && !B.opening && !B.data.step && B.trying === 'Read the notes'`, 'the check that was picked', 60000);
    assert.equal(await error(), '');
});

test('notices when another window starts both again', async () => {
    const was = (await behavior()).ports, { plan_id } = await behavior(), headers = { 'Content-Type': 'application/json' };
    const url = await page.run('location.origin');
    const r = await fetch(`${url}/api/preview/run`, { method: 'POST', headers, body: JSON.stringify({ plan: plan_id, only_start: true }) });
    assert.equal(await r.text(), '{"ok":true}');
    const now = (await behavior()).ports;
    assert.notDeepEqual(now, was);
    await page.until(`String(B.data.ports) === '${now}' && [...document.querySelectorAll('#preview-app iframe')].every((f, i) => f.src.includes(':' + B.data.ports[i] + '/'))`, 'the ones that are up now', 15000);
});

test('a request is filled in and not sent, and new checks do not stop what runs', async () => {
    const before = pids().length;
    await page.run(`(showView('checks'), B.open[B.items.find(i => i.check.title === 'Send a note').key] = true, renderPreview())`);
    await press('.b-card:not(.folded) [data-b="edit"]');
    await page.until(`document.querySelector('.b-req')`);
    assert.deepEqual(await notes(), [0, 0]);
    await page.run(`document.querySelector('.b-req').requestSubmit()`);
    await page.until(`document.querySelector('.b-status')`);
    assert.deepEqual(await notes(), [1, 1]);
    write('.perspica/preview.json', JSON.stringify({ ...plan, checks: [...checks, { title: 'One more', expect: 'same', page: '/notes' }] }));
    await page.until(`B.data.plan.checks.length === 8`);
    assert.equal(pids().length, before);
    await page.run(`showView('checks')`);
    assert.match(await text(), /The checks have changed since/);
    // It can be tried without running the checks. This clears the note, so it's asked first.
    await page.run(`tryCheck('One more')`);
    await page.until(`!document.getElementById('dialog').classList.contains('hidden')`);
    await press('#dialog-actions .primary');
    await page.until(`B.trying === 'One more' && B.urls && !B.opening`, 'the new check', 30000);
    assert.deepEqual(await notes(), [0, 0]);
    assert.equal(await page.run('B.openError ?? null'), null);
});

test('asking for the steps while both are starting again waits for them', async () => {
    write('.perspica/preview.json', JSON.stringify({ ...plan, checks: [...checks, { title: 'Pick from the menu', page: '/menu', steps: [{ click: '#open' }, { wait: '#menu' }, { command: 'sleep 0.3' }, { click: '#pick' }, { wait: '#said:has-text("2 picked")' }] }] }));
    await page.until(`checksOf('page').some(c => c.title === 'Pick from the menu')`, 'the new check', 15000);
    const took = async title => { await page.until(`!B.opening && B.trying === '${title}' && B.states.length === 2 && B.states.every(s => s?.done || s?.stuck)`, 'the steps', 40000); return page.run(`JSON.stringify([B.states.map(s => s.stuck || 0), B.error ?? null, B.openError ?? null, isUp()])`); };
    const open = (title, path) => page.run(`(openApp({ page: '${path}', check: '${title}' }), openApp({ page: '${path}', check: '${title}', take: true }), 1)`);
    await open('Add a note', '/notes');
    assert.equal(await took('Add a note'), '[[0,0],null,null,true]');
    // Both are used now, so this one has to start them again while the steps are asked for.
    const before = pids().length;
    await open('Pick from the menu', '/menu');
    assert.equal(await took('Pick from the menu'), '[[0,0],null,null,true]');
    assert.equal(pids().length, before + 2);
    // What was asked for first can also get there last. Then it's too late for it.
    const ask = (nth, take) => page.run(`postJson('/api/preview/open', { page: '/menu', check: 'Pick from the menu', take: ${take}, plan: B.data.plan_id, window: 'another', nth: ${nth} }).then(r => r.status)`);
    assert.equal(await ask(2, true), 200);
    const then = pids().length;
    assert.equal(await ask(1, false), 409);
    assert.equal(pids().length, then);
    await open('Add a note', '/notes');
    assert.equal(await took('Add a note'), '[[0,0],null,null,true]');
});

test('a check that only waits does not make the next one start both again', async () => {
    write('.perspica/preview.json', JSON.stringify({ ...plan, checks: [...checks, { title: 'Look at the notes', page: '/notes', steps: [{ wait: 'text=saved' }] }, { title: 'Look at the menu', page: '/menu', steps: [{ wait: '#open' }] }] }));
    await page.until(`checksOf('page').some(c => c.title === 'Look at the menu')`, 'the new checks', 15000);
    const look = async (title, path) => { await page.run(`(openApp({ page: '${path}', check: '${title}', take: true }), 1)`); await page.until(`!B.opening && B.trying === '${title}' && B.states.length === 2 && B.states.every(s => s?.done)`, 'the steps', 40000); };
    await look('Look at the notes', '/notes');
    const before = pids().length;
    await look('Look at the menu', '/menu');
    assert.equal(pids().length, before);
});

test('a version that stops by itself says so, and the other one stays', async () => {
    await page.run(`showView('app')`);
    process.kill(pids().at(-1));
    await page.until(`downNow().length`, 'the one that stopped', 15000);
    // The pane says it. The header does too where the pane isn't in view.
    assert.equal(await state(), 'Start fresh Stop');
    const gone = await page.run('downNow()[0]');
    await press(`#preview-app [data-show="${['after', 'before'][gone]}"]`);
    assert.equal(await state(), `The ${['old', 'new'][gone]} version stopped Start fresh Stop`);
    await press('#preview-app [data-show="both"]');
    assert.deepEqual(await page.run(`[...document.querySelectorAll('#preview-app figure')].map(f => +!f.querySelector('.b-down').hidden).sort()`), [0, 1]);
    assert.match(await page.run(`document.querySelector('.b-down:not([hidden])').innerText`), /version stopped\s+It ended by itself/);
    await page.run(`showView('api')`);
    assert.match(await page.run(`document.getElementById('b-down').innerText`), /version stopped/);
    // What was done in them is gone already, so nothing is asked.
    await press('#preview-state [data-b="start"]');
    assert.equal(await asked(), '');
    await page.until(`isUp() && !B.data.step && !downNow().length`, 'both again', 60000);
    assert.equal(await page.run(`document.getElementById('b-down').hidden`), true);
});

test('groups fold in the list and on the page, and stay that way', async () => {
    await page.run(`showView('checks')`);
    const shown = () => page.run(`['.toc-group', '.b-group'].map(s => [...document.querySelectorAll(s)].map(g => !!g.querySelector('.concept-row, .b-card').offsetParent))`);
    const [list, cards] = await shown();
    assert.deepEqual([list.at(-1), list[0], cards[0]], [false, true, true]);
    await press('.toc-head[data-b="fold-list"]');
    await press('.b-bar [data-b="fold-group"]');
    await page.run(`(showView('app'), showView('checks'))`);
    assert.deepEqual((await shown()).map(g => g[0]), [false, false]);
    // Going to a check opens the group it's in.
    await page.run('goToCheck(ordered()[0].i, true)');
    assert.deepEqual((await shown()).map(g => g[0]), [false, true]);
});

test('a saved page can have what the checks showed, for reading only', async () => {
    const out = join(repo, '../page.html'), save = (...more) => execFileSync(PERSPICA, ['--branch', 'main', '--no-sessions', '--format', 'html', '--out', out, ...more], { cwd: repo, stdio: 'pipe' });
    const saved = await openBrowser();
    try {
        save();
        await saved.goto(`file://${out}`);
        assert.equal(await saved.run(`!!document.getElementById('app-mode')`), false);
        save('--with-checks');
        await saved.goto(`file://${out}`);
        await saved.run(`document.querySelector('[data-app="preview"]').click()`);
        await saved.until(`document.querySelectorAll('.b-card').length >= 7`);
        assert.match(await saved.run(`document.getElementById('b-top').innerText`), /with the one after it/);
        const buttons = await saved.run(`[...document.querySelectorAll('#preview-tabs button, #preview-state button, .b-page [data-b]')].filter(b => b.checkVisibility()).map(b => b.dataset.viewTab || b.dataset.b)`);
        assert.deepEqual([...new Set(buttons)].filter(b => !['fold', 'fold-group', 'zoom', 'look'].includes(b)), ['checks']);
        assert.deepEqual(saved.errors, []);
    } finally { await saved.close(); }
});

test('results stay after the code changes, and only the new version is built again', async () => {
    await up();
    await press('#preview-state [data-b="stop"]');
    await page.until(`!isUp()`);
    write('note.txt', 'changed since\n');
    const now = await page.run(`fetch('/api/refresh', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).then(r => r.status)`);
    assert.equal(now, 200);
    await page.reload();
    await page.until('B.items.length');
    const d = await behavior();
    assert.deepEqual([d.build[0], d.earlier, d.results.checks.length], [[false, true], true, 7]);
    await page.run(`showView('checks')`);
    assert.match(await text(), /These results are from before your latest changes/);
    await page.run(`showView('app')`);
    // That takes a build, so it waits for the button.
    assert.match(await text(), /This builds the new version first/);
    assert.deepEqual(page.errors, []);
});
