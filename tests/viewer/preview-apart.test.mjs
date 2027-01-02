// Preview with components and frames, with pages that never stop moving, and with one error on many pages.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CHROME } from './browser.mjs';
import { openShop, plan } from './shop.mjs';

// The browser of someone whose computer is dark.
const dark = join(mkdtempSync(join(tmpdir(), 'perspica-dark-')), 'chrome');
writeFileSync(dark, `#!/bin/sh\nexec "${CHROME}" --force-dark-mode "$@"\n`);
chmodSync(dark, 0o755);

let page, write, behavior, run, close;
before(async () => { ({ page, write, behavior, run, close } = await openShop(7974, { env: { CHROME: dark } })); });
after(() => close?.());

test('gets into components and frames, by itself and in the app', async () => {
    const steps = [{ fill: 'my-field', with: 'Ada' }, { click: 'my-field button:has-text("Keep")' }, { wait: 'text=Kept Ada' },
        { fill: 'iframe >> input', with: 'Bo' }, { fill: 'iframe >> select', with: 'Large' }, { click: 'text=Inside' }, { wait: 'p:has-text("In the frame Bo Largetrue")' }];
    write('.perspica/preview.json', JSON.stringify({ ...plan, checks: [{ title: 'Apart', page: '/apart', steps }, { title: 'Asleep', page: '/asleep', steps: [{ click: 'button' }, { wait: 'text=Awake' }] }] }));
    assert.equal((await run((await behavior()).plan_id)).status, 200);
    const [{ before, after }] = (await behavior()).results.checks;
    assert.deepEqual([before.stuck, after.stuck], [undefined, undefined], after.text);
    assert.equal((await behavior()).results.checks[1].after.stuck, undefined);
    assert.match(after.text, /Kept Ada[\s\S]*The shop name[\s\S]*In the frame Bo Largetrue/);
    assert.doesNotMatch(after.text, /teal|createElement/);
    await page.reload();
    await page.until('B.items.length');
    assert.match(await page.run('B.items[0].summary'), /Shop name.*The shop name/);
    for (const [at, title] of [['/apart', 'Apart'], ['/asleep', 'Asleep']]) {
        await page.run(`openApp({ page: '${at}', check: '${title}', take: true })`);
        await page.until(`B.trying === '${title}' && B.states.filter(s => s?.done || s?.stuck || s?.failed).length === 2`, 'both to end', 30000);
        assert.deepEqual((await page.run('B.states')).map(s => s.done), [true, true], title);
    }
});

test('waits for an app that says it is not there yet', async () => {
    write('.perspica/preview.json', JSON.stringify({ ...plan, start: { ...plan.start, ready: '/soon' }, checks: [{ title: 'Open', request: { path: '/soon' } }] }));
    assert.equal((await run((await behavior()).plan_id)).status, 200);
    const [{ before, after }] = (await behavior()).results.checks;
    assert.deepEqual([before.text, after.text], ['Open', 'Open']);
});

test('leaves out what never stops moving, and asks once about the same new error', async () => {
    write('.perspica/preview.json', JSON.stringify({ ...plan, checks: [
        { title: 'Ball', expect: 'same', page: '/ball' }, { title: 'Ball that should change', expect: 'change', page: '/ball' }, { title: 'Title over a ball', page: '/moving' }, { title: 'One more ball', expect: 'same', page: '/balls' },
        ...['a', 'b', 'c'].map(n => ({ title: `Wrong ${n}`, expect: 'same', page: `/wrong/${n}` })),
    ] }));
    assert.equal((await run((await behavior()).plan_id)).status, 200);
    await page.reload();
    await page.until('B.items.length');
    const items = await page.run('B.items.map(it => ({ flag: it.flag, summary: it.summary, boxes: it.pic?.boxes.length, alike: alike(it).length }))');
    assert.deepEqual(items.map(it => it.flag), ['same', 'missing', 'differs', 'unexpected', 'broke', 'broke', 'broke']);
    assert.match(items[0].summary, /never stops moving, and that part isn't compared/);
    assert.match(items[1].summary, /Try it in the app to see/);
    assert.match(items[2].summary, /Shop.*The shop/);
    assert.deepEqual(items.map(it => it.alike).slice(4), [3, 3, 3]);
});

/** Takes a check's steps in App, and says how both versions ended. */
const open = async (at, title) => {
    await page.run(`openApp({ page: '${at}', check: '${title}', take: true })`);
    await page.until(`B.trying === '${title}' && B.states.filter(over).length === 2`, 'both to end', 15000).catch(async e => { throw new Error(`${title}: ${e.message} ${JSON.stringify(await page.run('[B.states, B.openError, B.urls]'))}`); });
    return page.run('B.states');
};

test('opens drawings, pictures and apps that look at where they were opened from', async () => {
    const steps = [{ click: '#box' }, { wait: 'text=Opened' }];
    write('.perspica/preview.json', JSON.stringify({ ...plan, checks: [{ title: 'Drawing', page: '/drawing.svg', steps }, { title: 'Careful', page: '/not-in-itself', steps: [{ wait: 'text=Welcome' }] }, { title: 'Dot', page: '/dot.gif', steps: [{ wait: 'img' }] }, { title: 'Dot by itself', page: '/dot.gif' }, { title: 'Cells', page: '/cells' }, { title: 'Strict', page: '/strict', steps: [{ click: 'text=Go on' }, { wait: 'pre' }] }] }));
    assert.equal((await run((await behavior()).plan_id)).status, 200);
    assert.deepEqual((await behavior()).results.checks.map(c => c.after.stuck ?? c.after.error), Array(6).fill(undefined));
    assert.match((await behavior()).results.checks[4].after.text, /In all\s+7 48\s+Every word/);
    await page.reload();
    await page.until('B.items.length');
    assert.deepEqual((await open('/drawing.svg', 'Drawing')).map(s => s.done), [true, true]);
    assert.deepEqual((await open('/not-in-itself', 'Careful')).map(s => s.done), [true, true]);
    assert.deepEqual((await open('/strict', 'Strict')).map(s => s.done), [true, true]);
    for (const s of await open('/dot.gif', 'Dot')) assert.match(s.why, /steps can't be taken in one/);
    assert.deepEqual((await open('/dot.gif', 'Dot by itself')).map(s => s.done), [true, true]);
});

test('clicks, types and moves around in a run and in App the way a person would', async () => {
    write('.perspica/preview.json', JSON.stringify({ ...plan, checks: [{ title: 'Keys', expect: 'same', page: '/keys', steps: [{ press: 'Tab' }, { press: 'Tab' }, { press: 'Enter' }, { wait: 'text=Opened with Enter' }] }, { title: 'Slider', page: '/slider', steps: [{ click: '#at' }, { wait: 'text=Held and let go' }] }, { title: 'Editor', page: '/editor', steps: [{ fill: '#note', with: 'A new one.' }, { wait: 'text=Only the new one' }, { click: '#more' }, ...['c', 'Enter', 'd', 'e', 'Backspace', 'f', 'ArrowLeft', 'g'].map(press => ({ press })), { wait: 'text=Now abc/dgf' }] }, { title: 'Map', page: '/map', steps: [{ click: 'button' }, { wait: 'text=Found it' }] }] }));
    assert.equal((await run((await behavior()).plan_id)).status, 200);
    assert.deepEqual((await behavior()).results.checks.map(c => c.after.stuck ?? c.after.error), Array(4).fill(undefined));
    await page.reload();
    await page.until('B.items.length');
    assert.deepEqual((await open('/editor', 'Editor')).map(s => s.done), [true, true]);
    assert.deepEqual((await open('/map', 'Map')).map(s => s.done), [true, true]);
    assert.deepEqual((await open('/slider', 'Slider')).map(s => s.done), [true, true]);
    assert.deepEqual((await open('/keys', 'Keys')).map(s => s.done), [true, true]);
    assert.equal(await page.run(`B.items.find(i => i.check.title === 'Keys').flag`), 'same');
});

test('a page keeps its cookies in App when it loads parts of itself, and may do what it may elsewhere', async () => {
    write('.perspica/preview.json', JSON.stringify({ ...plan, checks: [{ title: 'Parts', page: '/parts', steps: [{ wait: 'text=Known' }] }, { title: 'Allowed', page: '/may', steps: [{ wait: 'text=May do it all' }] }] }));
    assert.equal((await run((await behavior()).plan_id)).status, 200);
    assert.equal((await behavior()).results.checks[0].after.stuck, undefined);
    await page.reload();
    await page.until('B.data?.plan');
    assert.deepEqual((await open('/parts', 'Parts')).map(s => [s.done, s.why]), [[true, undefined], [true, undefined]]);
    assert.deepEqual((await open('/may', 'Allowed')).map(s => s.done), [true, true]);
});

test('fills an editor that selects its own text a moment later', async () => {
    write('.perspica/preview.json', JSON.stringify({ ...plan, checks: [{ title: 'Lines', expect: 'same', page: '/lines', steps: [{ fill: '#line', with: 'new' }, { wait: 'text=It says new.' }] }] }));
    assert.equal((await run((await behavior()).plan_id)).status, 200);
    assert.equal((await behavior()).results.checks[0].after.stuck, undefined);
});

test('a time from just now is known in a picture, and one from long ago is compared', async () => {
    write('.perspica/preview.json', JSON.stringify({ ...plan, checks: [{ title: 'Stamped', expect: 'same', page: '/stamped' }] }));
    assert.equal((await run((await behavior()).plan_id)).status, 200);
    // The time in the name, and the number in front of ms, which is an element of its own.
    assert.equal((await behavior()).results.checks[0].after.ages.length, 2);
});

test("doesn't take a second time that went wrong for what differs every time", async () => {
    const out = (text, more) => JSON.stringify({ kind: 'page', text, ms: 1, status: 200, problems: [], ...more });
    const r = await page.run(`compareOutputs(${out('Tea')}, ${out('', { error: 'It was gone.' })}, ${out('Tea')})`);
    assert.deepEqual(r, await page.run(`compareOutputs(${out('Tea')}, ${out('Tea')}, ${out('Tea')})`));
});

test('shows pages as they are by day, also on a computer that is dark', async () => {
    write('.perspica/preview.json', JSON.stringify({ ...plan, checks: [{ title: 'Evening', page: '/evening', steps: [{ wait: 'text=It is light' }] }] }));
    assert.equal((await run((await behavior()).plan_id)).status, 200);
    assert.equal((await behavior()).results.checks[0].after.text.trim(), 'It is light');
});
