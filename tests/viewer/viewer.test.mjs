// The viewer in a real browser, on a small repository made for the test.
// Run it with `cargo build && node --test tests/viewer/*.test.mjs`.
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { openBrowser } from './browser.mjs';

const PERSPICA = resolve(process.env.PERSPICA || 'target/debug/perspica');
let repo, server, url, page;

const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: repo });
const write = (path, text) => { mkdirSync(join(repo, path, '..'), { recursive: true }); writeFileSync(join(repo, path), text); };
/** A function long enough that three of them don't fit on one screen. */
const fn = (name, first, last) => `def ${name}(order):\n    ${first}\n${Array.from({ length: 30 }, (_, i) => `    order.log("${name} step ${i}")\n`).join('')}    return ${last}\n`;

async function serve() {
    server = spawn(PERSPICA, ['--branch', 'main', '--web', '--no-open', '--no-sessions', '--port', '7993'], {
        cwd: repo, stdio: ['ignore', 'ignore', 'pipe'],
        env: { ...process.env, ANTHROPIC_API_KEY: '', OPENAI_API_KEY: '', OLLAMA_HOST: '127.0.0.1:9' },
    });
    url = await new Promise((ok, fail) => {
        let text = '';
        server.stderr.on('data', d => { text += d; const m = text.match(/Serving (\S+)/); if (m) ok(m[1]); });
        server.once('exit', () => fail(new Error(`perspica stopped: ${text}`)));
    });
}

before(async () => {
    repo = mkdtempSync(join(tmpdir(), 'perspica-viewer-'));
    git('init', '-q', '-b', 'main');
    write('shop/tax.py', fn('add_tax', 'rate = 1', 'order.total * rate'));
    write('shop/ship.py', fn('add_shipping', 'cost = 1', 'order.total + cost'));
    write('shop/checkout.py', 'from shop.tax import add_tax\nfrom shop.ship import add_shipping\n\n\n' + fn('checkout', 'order.open()', 'add_tax(order) + add_shipping(order)'));
    write('shop/report.py', 'from shop.tax import add_tax\n\n\ndef report(order):\n    return add_tax(order)\n');
    git('add', '.');
    git('commit', '-qm', 'Start');
    git('checkout', '-qb', 'work');
    write('shop/tax.py', fn('add_tax', 'rate = 2', 'order.total * rate').replace('(order)', '(order, region)'));
    write('shop/ship.py', fn('add_shipping', 'cost = 2', 'order.total + cost'));
    write('shop/checkout.py', 'from shop.tax import add_tax\nfrom shop.ship import add_shipping\n\n\n' + fn('checkout', 'order.lock()', 'add_tax(order, "EU") + add_shipping(order)'));
    git('commit', '-qam', 'Tax by region');
    await serve();
    page = await openBrowser();
});

after(async () => {
    await page?.close();
    if (server && server.exitCode === null) { const gone = new Promise(r => server.once('exit', r)); server.kill(); await gone; }
    if (repo) rmSync(repo, { recursive: true, force: true });
});

beforeEach(async () => {
    // Every test starts with nothing viewed and no saved view.
    await fetch(url + '/api/progress', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"progress":null}' });
    await page.goto(url);
    await page.run('localStorage.clear()');
    await page.goto(url + '/?fresh');
    page.errors.length = 0;
});

const current = () => page.run('order[S.currentHunk]');
const top = () => page.run('Math.round(window.scrollY)');
/** Where a change is on the screen. */
const screenTop = key => page.run(`document.getElementById('h-${key.replace(':', '-')}').getBoundingClientRect().top`);

test('opens in reading order and lists the missed call', async () => {
    assert.equal(await page.run('S.mode'), 'flow');
    assert.match(await page.run(`document.getElementById('toc-content').innerText`), /checkout[\s\S]*add_tax[\s\S]*add_shipping/);
    assert.match(await page.run(`document.querySelector('.check-card').innerText`), /shop\/report\.py:5/);
    assert.deepEqual(page.errors, []);
});

test('the Before merging card folds, and stays folded', async () => {
    const shown = () => page.run(`!!document.querySelector('.check-card .check-row').offsetParent`);
    for (const what of ['all', 'breaks']) {
        const fold = () => page.run(`document.querySelector('[data-check-fold="${what}"]').click()`);
        assert.equal(await shown(), true);
        await fold();
        await page.run('renderOverview()');
        assert.equal(await shown(), false);
        await fold();
    }
});

test('j and k move between changes', async () => {
    await page.key('j');
    const first = await current();
    await page.key('j');
    const second = await current();
    assert.notEqual(second, first);
    await page.key('k');
    assert.equal(await current(), first);
    assert.deepEqual(page.errors, []);
});

test('viewed marks are still there after a reload', async () => {
    await page.key('j');
    await page.key('v');
    await page.until(`groups.some((_, i) => isViewed('g', i))`, 'a viewed section');
    await page.until(`fetch('/api/diff').then(r => r.json()).then(d => !!d.progress)`, 'the saved progress');
    await page.reload();
    assert.equal(await page.run(`groups.filter((_, i) => isViewed('g', i)).length`), 1);
    assert.deepEqual(page.errors, []);
});

test('pressing the key of the current order leaves the page where it is', async () => {
    for (let i = 0; i < 3; i++) await page.key('j');
    const at = await top();
    assert.ok(at > 300, `should have scrolled, at ${at}`);
    await page.key('r');
    assert.equal(await top(), at);
});

test('switching the order keeps the change you were reading', async () => {
    for (let i = 0; i < 4; i++) await page.key('j');
    const key = await current();
    for (const [k, mode] of [['f', 'files'], ['i', 'intent'], ['r', 'flow']]) {
        await page.key(k);
        assert.equal(await page.run('S.mode'), mode);
        assert.equal(await current(), key, `after ${k}`);
        const y = await screenTop(key);
        assert.ok(y > 0 && y < 700, `the change is on screen after ${k}, at ${y}`);
    }
    assert.deepEqual(page.errors, []);
});

test('o shows one section and Escape shows them all', async () => {
    const shown = `[...document.querySelectorAll('#diff-scroll > .section')].filter(s => s.offsetParent).length`;
    const all = await page.run(shown);
    await page.key('j');
    await page.key('o');
    assert.equal(await page.run(shown), 1);
    await page.key('Escape');
    assert.equal(await page.run(shown), all);
    assert.deepEqual(page.errors, []);
});

const notice = () => page.run(`document.getElementById('stale-notice')?.innerText || ''`);
/** Coming back to the tab checks at once, so the tests don't wait for the next regular check. */
const waitForNotice = () => page.until(`document.dispatchEvent(new Event('visibilitychange')), !!document.getElementById('stale-notice')`, 'the notice');
const TAX = fn('add_tax', 'rate = 2', 'order.total * rate').replace('(order)', '(order, region)');

test('says when the code has changed, and refreshes in place', async () => {
    // Come back to the change being read, though the lines above it have moved.
    await page.run(`jumpToFile(fileByPath.get('shop/ship.py'))`);
    await page.key('j');
    await page.until(`location.hash.includes('at=')`, 'the place in the URL');
    const reading = await page.run('S.data.files[+order[S.currentHunk].split(":")[0]].new_path');
    write('shop/tax.py', '# Rates by region\n' + TAX.replace('rate = 2', 'rate = 3'));
    write('shop/new.py', 'def added():\n    return 1\n');
    try {
        await waitForNotice();
        assert.match(await notice(), /The code has changed\s+shop\/new\.py and 1 other file/);
        assert.equal(await page.run(`S.data.files.some(f => f.new_path === 'shop/new.py')`), false, 'nothing moves until you refresh');
        await page.click(`[data-stale="refresh"]`);
        assert.equal(await page.run(`S.data.files.some(f => f.new_path === 'shop/new.py')`), true);
        assert.equal(await page.run('S.data.files[+order[S.currentHunk].split(":")[0]].new_path'), reading);
        assert.equal(await notice(), '');
        assert.deepEqual(page.errors, []);

        // A tab from before the refresh can't ask for anything that needs the current code.
        const old = await fetch(url + '/api/analyze', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Perspica-Key': '0000000000000000' }, body: '{}' });
        assert.equal(old.status, 409);
    } finally {
        write('shop/tax.py', TAX);
        rmSync(join(repo, 'shop/new.py'));
        await fetch(url + '/api/refresh', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    }
});

test('Not now hides the notice, and undoing the edit needs no refresh', async () => {
    write('shop/tax.py', TAX.replace('rate = 2', 'rate = 4'));
    await waitForNotice();
    await page.run(`document.querySelector('[data-stale="later"]').click()`);
    assert.equal(await notice(), '');
    write('shop/tax.py', TAX);
    const now = await (await fetch(url + '/api/changed')).json();
    assert.equal(now.key, await page.run('S.data.key'));
    assert.deepEqual(now.files, []);
});

test('committing or touching the code that is open is not a change', async () => {
    const changed = async () => (await (await fetch(url + '/api/changed')).json()).key !== await page.run('S.data.key');
    const edited = TAX.replace('rate = 2', 'rate = 5');
    write('shop/tax.py', edited);
    assert.equal(await changed(), true);
    await fetch(url + '/api/refresh', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    await page.reload();
    assert.equal(await changed(), false);
    git('commit', '-qam', 'New rate');
    assert.equal(await changed(), false, 'after a commit');
    write('shop/tax.py', edited);
    write('shop/report.py', 'from shop.tax import add_tax\n\n\ndef report(order):\n    return add_tax(order)\n');
    assert.equal(await changed(), false, 'after writing the same text');
});
