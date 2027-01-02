// Preview with people signed in and steps taken on pages, by perspica and in the App view.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { openShop, plan } from './shop.mjs';

let repo, page, git, write, behavior, run, text, press, close;
before(async () => { ({ repo, page, git, write, behavior, run, text, press, close } = await openShop(7994)); });
after(() => close?.());

test('signs in, starts every check signed out, and copies submodules', async () => {
    const login = { request: { method: 'POST', path: '/login' }, keep: { TOKEN: 'data.token' } };
    write('.perspica/preview.json', JSON.stringify({ ...plan, logins: { ada: login }, checks: [
        { title: 'As ada', as: 'ada', page: '/me' }, { title: 'Signed out', page: '/me' }, { title: 'Signed out again', page: '/me' },
        { title: 'With the token', as: 'ada', request: { path: '/token', headers: { Authorization: 'Bearer ${TOKEN}' } } },
        { title: 'The submodule', command: 'cat lib/lib.txt' },
    ] }));
    const id = (await behavior()).plan_id;
    assert.equal((await run(id)).status, 200);
    const got = (await behavior()).results.checks.map(c => c.after.text.trim().replace(/\s+/g, ' '));
    assert.deepEqual(got, ['ada visit 1', 'Nobody visit 1', 'Nobody visit 1', 'Bearer t1', 'from the submodule']);
});

test('opens both versions where a check ended, each signed in by itself', async () => {
    // Signing in to one after the other did would end the first one's, if they shared cookies.
    const again = [{ command: 'sleep 1' }, { click: 'a:has-text("again")' }, { wait: 'h1:has-text("Welcome")' }];
    write('.perspica/preview.json', JSON.stringify({ ...plan, logins: { ada: { page: '/sign', steps: [{ fill: '#who', with: 'ada' }, { click: 'button' }, { wait: 'h1:has-text("Welcome")' }] } }, checks: [
        { title: 'Stay signed in', asked: 'Say it is the shop', as: 'ada', page: '/home', steps: again },
        { title: 'Find the shop', expect: 'change', as: 'ada', page: '/home', steps: [...again, { wait: 'p:has-text("The shop")' }] },
    ] }));
    assert.equal((await run((await behavior()).plan_id)).status, 200);
    await page.reload();
    await page.until('B.items.length');
    await page.run(`showView('checks')`);
    assert.match(await text(), /Stay signed in[\s\S]*You asked for: Say it is the shop/);
    // The first step already looks different, since both pages say which shop it is.
    assert.deepEqual(await page.run('B.items[0].apart.map(a => a.n)'), [0, 1]);
    const states = async title => {
        await page.run(`openApp({ page: '/home', who: 'ada', check: ${JSON.stringify(title)}, take: true })`);
        await page.until(`B.states.filter(s => s?.done || s?.stuck || s?.failed).length === 2`, 'both to end', 30000);
        return page.run('B.states');
    };
    assert.deepEqual((await states('Stay signed in')).map(s => s.done), [true, true]);
    const [old, now] = await states('Find the shop');
    assert.deepEqual([old.stuck, now.done], [4, true]);
    assert.match(await page.run(`document.querySelector('#preview-app .before').innerText`), /Stopped at step 4\. p:has-text\("The shop"\) never appeared/);
    // A phone's width is laid out as one.
    await press('[data-width="390"]');
    assert.equal(await page.run(`document.querySelector('#preview-app iframe').getBoundingClientRect().width`), 390);
    assert.deepEqual(page.errors, []);
});

test('passes on web sockets, and only answers this machine', async () => {
    const [port] = (await behavior()).ports;
    assert.equal(await new Promise((ok, no) => { const s = new WebSocket(`ws://127.0.0.1:${port}/`); s.onmessage = e => { ok(e.data); s.close(); }; s.onerror = () => no(new Error('no socket')); }), 'hi');
    const { request } = await import('node:http');
    assert.equal(await new Promise(ok => request({ port, host: '127.0.0.1', headers: { Host: 'evil.example' } }, r => ok(r.statusCode)).end()), 403);
});

test('saves the pictures of what is wrong for the agent, where git ignores them', async () => {
    await page.run(`(markPreview(1, 'no'), picturesForAgent().then(p => { window.told = previewFeedback(p); }))`);
    await page.until('window.told');
    const [, before, after] = (await page.run('told')).match(/Look at (\S+) \(before\) and (\S+) \(after\)\. They differ at \d+,/);
    for (const f of [before, after]) assert.equal(readFileSync(join(repo, f)).subarray(1, 4).toString(), 'PNG');
    assert.doesNotMatch(git('status', '--porcelain', '-uall').toString(), /pictures/);
});

test('takes steps on a page of plain text, and runs an app that needs shared memory', async () => {
    write('.perspica/preview.json', JSON.stringify({ ...plan, checks: [
        { title: 'Nothing there', page: '/me', steps: [{ wait: 'h1' }] },
        { title: 'Only text', page: '/nowhere', steps: [{ wait: 'pre:has-text("{}")' }] },
        { title: 'Shared memory', page: '/memory', steps: [{ wait: 'h1:has-text("It works")' }] },
    ] }));
    await page.until(`B.data.plan?.checks.length === 3`);
    await page.run(`(agree(true), showView('app'), 1)`);
    // The ones that are up were started for checks with a login.
    await press('#preview-state [data-b="start"], .b-page [data-b="start"]');
    await page.until('B.data.step');
    await page.until('isUp() && !B.data.step && !B.opening', 'both versions', 60000);
    const both = async title => {
        await press(`.b-check .concept-title[data-title="${title}"]`);
        await page.until(`B.trying === '${title}' && !B.opening`);
        await press('.b-try [data-b="take"]');
        // The viewer is loaded again for the last one, and goes on by itself.
        await page.until(`B.trying === '${title}' && B.took && !B.opening && B.states.length === 2 && B.states.every(s => s?.done || s?.stuck)`, 'both to end', 40000).catch(async e => {
            throw new Error(`${e.message}. ${await page.run(`JSON.stringify({ states: B.states, trying: B.trying, took: B.took, opening: !!B.opening, error: B.openError, pending: B.pending, ports: B.data?.ports, urls: B.urls, apart: crossOriginIsolated, again: sessionStorage.getItem('preview-again') })`)}`);
        });
        return page.run(`B.states.map(s => s.why || 'done')`);
    };
    assert.deepEqual(await both('Only text'), ['done', 'done']);
    assert.equal(await page.run('crossOriginIsolated'), false);
    assert.deepEqual(await both('Shared memory'), ['done', 'done']);
    assert.equal(await page.run('crossOriginIsolated'), true);
    // The other pages, which don't ask for it, are still shown.
    assert.deepEqual(await both('Nothing there'), ['done', 'done']);
    assert.deepEqual(page.errors, []);
});

test('uses fields, lists, dates and shortcuts like a person, in a run and in App', async () => {
    const says = t => ({ wait: `#said:has-text("${t}.")` });
    write('.perspica/preview.json', JSON.stringify({ ...plan, checks: [{ title: 'Fields', page: '/fields', steps: [
        { click: 'main >> text=Coffee' }, says('picked main'), { fill: '#seek', with: 'foam' }, says('found foam'), { press: 'ControlOrMeta+a' }, { press: 'x' }, says('found x'), { fill: '#old' }, says('emptied'),
        { fill: '#size', with: 'Large' }, says('size l'), { fill: '#day', with: '2026-12-24' }, says('day 2026-12-24'), { press: 'Control+z' }, says('undone'), { press: 'ArrowDown' }, says('down'),
        { click: '#far' }, says('far 30'), { press: 'Home' }, says('far 10'), { press: 'Right' }, says('far 15'), { press: 'End' }, says('far 50'),
    ] }] }));
    assert.equal((await run((await behavior()).plan_id)).status, 200);
    const { after } = (await behavior()).results.checks[0];
    assert.equal(after.stuck ?? null, null, after.text);
    // The phone's width picked earlier would be kept.
    await page.run(`store.set('preview-width', undefined)`);
    await page.reload();
    await page.until('B.items.length');
    await page.run(`openApp({ page: '/fields', check: 'Fields', take: true })`);
    await page.until(`B.states.filter(s => s?.done || s?.stuck || s?.failed).length === 2`, 'both to end', 40000);
    assert.deepEqual((await page.run('B.states')).map(s => s.done || s.why), [true, true]);
    // As wide as it was run at.
    assert.equal(await page.run(`document.querySelector('#preview-app iframe').offsetWidth`), 1200);
    assert.match(await page.run(`plainStep({ click: 'main >> text=Coffee' })`), /^Click <b>Coffee<\/b>$/);
});

test('does not type where nobody can, and says so', async () => {
    write('.perspica/preview.json', JSON.stringify({ ...plan, checks: [{ title: 'Shut', page: '/fields', steps: [{ fill: '#shut', with: 'Tea' }] }] }));
    assert.equal((await run((await behavior()).plan_id)).status, 200);
    assert.equal((await behavior()).results.checks[0].after.stuck, '#shut is there, but nobody can type in it.');
    await page.reload();
    await page.until('B.items.length');
    await page.run(`openApp({ page: '/fields', check: 'Shut', take: true })`);
    await page.until(`B.states.filter(s => s?.done || s?.stuck || s?.failed).length === 2`, 'both to end', 40000);
    assert.deepEqual((await page.run('B.states')).map(s => s.why), Array(2).fill('#shut is there, but nobody can type in it.'));
});

test('does not click what is hidden, and says so', async () => {
    write('.perspica/preview.json', JSON.stringify({ ...plan, checks: [{ title: 'Hidden', page: '/fields', size: [390, 700], steps: [{ click: '#menu' }] }] }));
    assert.equal((await run((await behavior()).plan_id)).status, 200);
    assert.equal((await behavior()).results.checks[0].after.stuck, "#menu is there, but it's hidden.");
    await page.reload();
    await page.until('B.items.length');
    await page.run(`openApp({ page: '/fields', check: 'Hidden', take: true })`);
    await page.until(`B.states.filter(s => s?.done || s?.stuck || s?.failed).length === 2`, 'both to end', 40000);
    assert.deepEqual((await page.run('B.states')).map(s => s.why), Array(2).fill("#menu is there, but it's hidden."));
});
