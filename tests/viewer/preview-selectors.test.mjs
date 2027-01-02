// How Preview finds things on a page, what it says when it can't, and an app that doesn't start.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { openShop, plan } from './shop.mjs';

let page, write, behavior, run, close;
before(async () => { ({ page, write, behavior, run, close } = await openShop(7978)); });
after(() => close?.());

test('says when a selector is not one', async () => {
    write('.perspica/preview.json', JSON.stringify({ ...plan, checks: [{ title: 'Odd', page: '/', steps: [{ click: 'button:nope(1)' }] }, { title: 'Second', page: '/', steps: [{ click: 'button >> nth=1' }] }] }));
    assert.equal((await run((await behavior()).plan_id)).status, 200);
    const [odd, second] = (await behavior()).results.checks.map(c => c.after.stuck);
    assert.match(odd, /isn't a selector/);
    assert.match(second, /There's no button >> nth=1 to click/);
});

test('finds what is inside something with certain words, and waits for late numbers', async () => {
    const good = ['li:has-text("two") i', 'li:has-text("two") > i', 'ul li:has-text("Two"):not(.gone) i:has-text("of 9")', 'ul :has-text("one") b', ':has-text("of 9")'];
    write('.perspica/preview.json', JSON.stringify({ ...plan, checks: [
        { title: 'There', page: '/late', steps: good.map(wait => ({ wait })) },
        { title: 'Not there', page: '/late', steps: [{ wait: 'li:has-text("one") i' }] },
    ] }));
    assert.equal((await run((await behavior()).plan_id)).status, 200);
    const [there, not] = (await behavior()).results.checks.map(c => c.after);
    assert.equal(there.stuck ?? null, null);
    assert.match(there.text.replace(/\s+/g, ' '), /One 7 Two 8/);
    assert.match(not.stuck, /never appeared/);
});

test('waits for words until they can be seen', async () => {
    const wait = (title, words) => ({ title, page: '/early', steps: [{ wait: 'text=' + words }] });
    write('.perspica/preview.json', JSON.stringify({ ...plan, checks: [wait('Late', 'Late beans'), wait('List', 'In a list'), wait('No box', 'Without a box'), wait('Script', 'Kept in a script'), wait('Hidden', 'Kept hidden'), wait('Pattern', '/^(Early|Late) beans$/'), wait('Any case', '/LATE b/i'), wait('No match', '/LATE b/')] }));
    assert.equal((await run((await behavior()).plan_id)).status, 200);
    const after = (await behavior()).results.checks.map(c => c.after);
    assert.match(after[0].text, /Late beans/);
    assert.deepEqual(after.map(o => /never appeared/.test(o.stuck)), [false, false, false, true, true, false, false, true]);
});

test('says what went wrong on a page where a step got stuck', async () => {
    write('.perspica/preview.json', JSON.stringify({ ...plan, checks: [{ title: 'Breaks', expect: 'same', page: '/breaks', steps: [{ wait: 'text=Green' }] }] }));
    assert.equal((await run((await behavior()).plan_id)).status, 200);
    await page.reload();
    await page.until(`document.querySelector('[data-b="fold"]')`);
    await page.run(`document.querySelector('.b-error') || document.querySelector('[data-b="fold"]').click()`);
    await page.until(`document.querySelector('.b-error')`);
    const why = /text=Green never appeared\.\nThe page had an error: ReferenceError: menu is not defined/;
    assert.match(await page.run(`document.querySelector('.b-error').textContent`), why);
    assert.match(await page.run('brokenChecks()'), why);
});

test('an app that ends as it starts gets a second try, and it says so', async () => {
    // Fails the first time in each copy, and never again.
    const run1 = '[ -e tried ] || { touch tried; echo no luck; exit 1; }; exec node app.mjs';
    write('.perspica/preview.json', JSON.stringify({ ...plan, start: { ...plan.start, run: run1 }, checks: [{ title: 'Up', request: { path: '/api/ok' } }] }));
    assert.equal((await run((await behavior()).plan_id)).status, 200);
    assert.deepEqual((await behavior()).results.stumbled, ['old version', 'new version']);
    write('.perspica/preview.json', JSON.stringify({ ...plan, start: { ...plan.start, run: 'echo no luck; exit 1' }, checks: [{ title: 'Up', request: { path: '/api/ok' } }] }));
    assert.match((await (await run((await behavior()).plan_id)).json()).error, /The old version doesn't start\. It stopped as it started[\s\S]*no luck/);
});

test('the new version gets a second try at what the old one did twice', async () => {
    // It fails once, only in the new version, which is the one with what isn't committed.
    const once = '[ ! -e note.txt ] || [ -e gone-wrong ] || { touch gone-wrong; echo bad luck; exit 3; }; echo fine';
    write('.perspica/preview.json', JSON.stringify({ ...plan, setup: ['rm -f gone-wrong tried; true'], checks: [{ title: 'Unlucky', expect: 'same', command: once }, { title: 'Always', expect: 'same', command: '[ ! -e note.txt ] || { echo no; exit 4; }' }] }));
    assert.equal((await run((await behavior()).plan_id)).status, 200);
    const [unlucky, always] = (await behavior()).results.checks.map(c => c.after);
    assert.deepEqual([unlucky.status, unlucky.text.trim(), unlucky.first_try.trim()], [0, 'fine', 'bad luck']);
    assert.deepEqual([always.status, always.first_try], [4, undefined]);
});

test('the new version is looked at again before it counts as different', async () => {
    const say = (file, text) => `[ ! -e note.txt ] || [ -e ${file} ] || { touch ${file}; echo ${text}; exit 0; }; echo fine`;
    write('.perspica/preview.json', JSON.stringify({ ...plan, setup: ['rm -f once meant; true'], checks: [
        { title: 'Once', expect: 'same', command: say('once', 'odd') }, { title: 'Always', expect: 'same', command: '[ ! -e note.txt ] || echo more; echo fine' }, { title: 'Meant', expect: 'change', command: say('meant', 'odd') },
    ] }));
    assert.equal((await run((await behavior()).plan_id)).status, 200);
    const after = (await behavior()).results.checks.map(c => c.after);
    assert.deepEqual(after.map(o => [o.text.trim(), o.differed_once]), [['fine', true], ['more\nfine', undefined], ['odd', undefined]]);
    await page.reload();
    await page.until('B.items.length');
    assert.deepEqual(await page.run('B.items.map(i => i.flag)'), ['same', 'unexpected', 'planned']);
    assert.match(await page.run('document.getElementById("learn-panel").textContent'), /was different at “Once” the first time, and the same as the old one the second/);
});

test('an app that ends when its input does stays up', async () => {
    write('.perspica/preview.json', JSON.stringify({ ...plan, start: { ...plan.start, run: 'node app.mjs & a=$!; cat > /dev/null; kill $a' }, checks: [{ title: 'Up', request: { path: '/api/ok' } }] }));
    assert.equal((await run((await behavior()).plan_id)).status, 200);
    assert.deepEqual((await behavior()).results.checks.map(c => c.after.status), [200]);
});

test('a random tip is not a change in the picture, and one that took its place for good is', async () => {
    write('.perspica/preview.json', JSON.stringify({ ...plan, checks: [{ title: 'Tip', expect: 'same', page: '/tip' }, { title: 'Stays', expect: 'same', page: '/tip-stays' }] }));
    assert.equal((await run((await behavior()).plan_id)).status, 200);
    assert.deepEqual((await behavior()).results.checks.map(c => !!c.after.chance), [true, false]);
    await page.reload();
    await page.until('B.items.length');
    assert.deepEqual(await page.run('B.items.map(i => [i.flag, !!i.pic?.boxes.length])'), [['same', false], ['unexpected', true]]);
});

test('what is drawn a bit differently every time is not a change, and what is added beside it is', async () => {
    write('.perspica/preview.json', JSON.stringify({ ...plan, checks: [{ title: 'Drawn', expect: 'same', page: '/drawn' }, { title: 'Meant', expect: 'change', page: '/drawn' }, { title: 'More', expect: 'same', page: '/drawn-more' }] }));
    assert.equal((await run((await behavior()).plan_id)).status, 200);
    assert.deepEqual((await behavior()).results.checks.map(c => [c.before.image !== c.again.image, !!c.after.image_again]), [[true, true], [true, true], [true, true]]);
    await page.reload();
    await page.until('B.items.length');
    assert.deepEqual(await page.run('B.items.map(i => i.flag)'), ['same', 'missing', 'unexpected']);
});
