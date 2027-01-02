// The Preview tab, on a small app that's run from before and after a change.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openShop, plan } from './shop.mjs';

const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
let repo, server, url, page, write, behavior, run, pids, text, press, close;
before(async () => { ({ repo, server, url, page, write, behavior, run, pids, text, press, close } = await openShop(7992)); });
after(() => close?.());

test('the two scripts share no names', () => {
    const names = file => readFileSync(`crates/perspica-cli/web/${file}`, 'utf8').match(/^(?:async )?(?:function|const|let|class) \*?\w+/gm).map(l => l.split(' ').pop());
    const all = [...names('app.js'), ...names('preview.js')];
    assert.deepEqual(all.filter((n, i) => all.indexOf(n) !== i), []);
});

test('knows a value that is another one each time, with its name right in front of it', async () => {
    const differs = (was, again, now) => page.run(`compareOutputs(...${JSON.stringify([was, again, now])}.map(text => ({ kind: 'text', text, status: 200, problems: [], headers: {} }))).then(c => c.lines.filter(l => l[0] !== ' ').map(l => l[1]))`);
    assert.deepEqual(await differs('id:aB3x\nevent:hi', 'id:c9Qz\nevent:hi', 'id:7dKe\nevent:hi'), []);
    assert.deepEqual(await differs('at 10:41:07 up', 'at 10:41:09 up', 'at 11:02:30 up'), []);
    assert.deepEqual(await differs('id:aB3x\nevent:hi', 'id:c9Qz\nevent:hi', 'id:7dKe\nevent:bye'), ['event:hi', 'event:bye']);
});

test('asks for checks when there are none, and finds the endpoint the change touches', async () => {
    await page.until(`document.querySelector('.b-setup')`);
    assert.match(await text(), /GET \/api\/total/);
    assert.doesNotMatch(await text(), /\/api\/ok/);
});

test('picks up the checks, and they are not part of the change', async () => {
    write('.perspica/preview.json', JSON.stringify(plan));
    await page.until(`document.querySelector('.b-page [data-b="run"]')`);
    assert.match(await text(), /5 checks ready/);
    const now = await (await fetch(url + '/api/changed')).json();
    assert.equal(now.key, (await (await fetch(url + '/api/diff')).json()).key);
    assert.deepEqual(pids(), []);
});

test('does not run checks that changed since they were shown', async () => {
    assert.equal((await run('something else')).status, 409);
    assert.deepEqual(pids(), []);
});

test('shows the commands first, then what came out differently', async () => {
    await press('[data-b="run"]');
    assert.match(await page.run(`document.getElementById('dialog-body').innerText`), /To build it\s+echo built > built\.txt\s+To start it\s+exec node app\.mjs\s+In the checks\s+echo hello/);
    assert.deepEqual(pids(), []);
    await press('#dialog-actions .primary');
    await page.until(`document.querySelector('.b-card, .b-error')`, 'the results', 150000);
    const items = Object.fromEntries((await page.run(`B.items.map(i => [i.check.title, { flag: i.flag, varies: i.varies, summary: i.summary, boxes: i.pic?.boxes.length, words: i.after.text }])`)));
    assert.deepEqual([items['Get the total'].flag, items['Get the total'].varies], ['unexpected', true]);
    assert.match(items['Get the total'].summary, /total.*was.*1250.*now.*12\.50/);
    assert.equal(items['Still up'].flag, 'same');
    assert.equal(items['Press Add'].flag, 'planned');
    assert.match(items['Press Add'].words, /The shop\s+2/);
    assert.ok(items['Press Add'].boxes > 0);
    assert.equal(items['Say hello'].flag, 'missing');
    // The new version has what isn't committed, and both have what was built and shared.
    assert.match(items['Read the files'].words, /^built\nsecret\nnot committed/);
    // What needs a decision comes first, in the page and in the sidebar.
    assert.deepEqual(await page.run('ordered().map(i => i.flag)'), ['unexpected', 'missing', 'differs', 'planned', 'same']);
    const titles = sel => page.run(`[...document.querySelectorAll('${sel}')].map(e => e.textContent)`);
    assert.deepEqual(await titles('.b-card h3'), await titles('.b-check .concept-title'));
    assert.match(await text(), /^1 unexpected difference and 1 expected difference missing/);
    // What was tried and what came out. The command and the code are there for whoever opens them.
    const first = await page.run(`document.querySelector('.b-card').innerText`);
    assert.match(first, /Get the total[\s\S]*One coffee is in the cart[\s\S]*total was 1250, now "12\.50"[\s\S]*Before\s+the answer to GET \/api\/total[\s\S]*After[\s\S]*Is this what you want\?[\s\S]*How this was checked/);
    assert.deepEqual(await page.run(`[...document.querySelectorAll('.b-card .b-out mark')].slice(0, 2).map(e => e.textContent)`), ['1250', '"12.50"']);
    // Those are open. The rest is a line each.
    assert.deepEqual(await titles('.b-card:not(.folded) h3'), ['Get the total', 'Say hello', 'Read the files']);
    assert.deepEqual(page.errors, []);
});

test('what the plan runs leaves the working tree alone', () => {
    assert.ok(!existsSync(join(repo, 'built.txt')));
    assert.equal(readFileSync(join(repo, '.env'), 'utf8'), 'secret\n');
});

test('a mark stays after a reload and goes into the feedback', async () => {
    await press('[data-b="no"][data-i="0"]');
    await page.run(`(() => { const n = document.querySelector('.b-note'); n.value = 'Keep cents'; n.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await new Promise(r => setTimeout(r, 1200));
    await page.reload();
    await page.until(`document.querySelector('.b-card.marked')`);
    assert.equal(await page.run(`document.getElementById('preview-copy').innerText`), 'Copy 1 problem…');
    assert.match(await page.run(`document.querySelector('.b-card.marked').innerText`), /You said it's wrong/);
    const said = await page.run('previewFeedback()');
    assert.match(said, /Get the total[\s\S]*Keep cents/);
    assert.doesNotMatch(said, /Say hello/);
});

test('the keys go through the checks and mark them, and a wrong check goes back to the agent', async () => {
    const left = () => page.run('previewOpen().length');
    const n = await left();
    await page.run(`document.querySelector('.b-card:not(.folded) .b-words')?.setAttribute('open', '')`);
    // The first one that isn't marked yet, and on to the next.
    for (const k of ['r', 'r']) await page.key(k);
    assert.equal(await left(), n - 1);
    assert.equal(await page.run('B.items[B.at].check.title'), 'Read the files');
    assert.match(await page.run(`document.querySelectorAll('.b-card.marked')[1].innerText`), /Say hello[\s\S]*You said it's fine/);
    await press('.b-check .mark.ok');
    assert.equal(await left(), n);
    await press('.b-card:not(.folded) [data-b="check"]');
    assert.match(await page.run('brokenChecks()'), /This check is wrong/);
    await press('.b-check .mark.check');
});

test('a check called wrong is brought up again once it does something else', async () => {
    const got = await page.run(`(async () => {
        const was = B.data, checks = structuredClone(was.results.checks);
        checks[0].after.text = checks[0].before.text;
        B.data = { ...was, results: { ...was.results, checks } };
        await compareAll(); renderPreview();
        const out = document.querySelector('.b-last').closest('.b-card').innerText;
        B.data = was; await compareAll(); renderPreview();
        return out;
    })()`);
    assert.match(got, /Get the total[\s\S]*You said No to this last time, and wrote “Keep cents”\. The difference is gone/);
});

test('sends a request to both versions', async () => {
    await press('[data-view-tab="api"]');
    await press('[data-b="ep"]');
    await page.run(`document.querySelector('.b-req').requestSubmit()`);
    await page.until(`document.querySelector('.b-status')`);
    assert.match(await page.run(`document.getElementById('b-reply').innerText`), /Before\s+200[\s\S]*After\s+200[\s\S]*1250[\s\S]*12\.50/);
});

test('Review and Preview each keep their place, and the open app is not loaded again', async () => {
    const shown = sel => page.run(`!!document.querySelector(${JSON.stringify(sel)})?.offsetParent`);
    await press('[data-view-tab="app"]');
    await page.until('B.urls && !B.opening');
    assert.ok(await shown('#preview-app iframe'));
    await page.run(`(window.frame = document.querySelector('#preview-app iframe'), 1)`);
    await press('[data-app="review"]');
    assert.ok(await shown('#diff-scroll') && !await shown('#preview-app iframe'));
    await press('[data-area="learn"]');
    assert.ok(await shown('#learn-panel'));
    await page.key('x');
    assert.ok(await page.run(`B.view === 'app' && frame === document.querySelector('#preview-app iframe') && !!frame.offsetParent`));
    await page.key('x');
    assert.equal(await page.run('S.area'), 'learn');
    assert.ok(await shown('#learn-panel') && !await shown('#preview-tabs'));
});

const look = js => page.run(js);
const out = o => ({ kind: 'text', status: 0, text: '', problems: [], ...o });
const compare = (before, again, after) => page.run(`compareOutputs(${JSON.stringify(out(before))}, ${JSON.stringify(out(again))}, ${JSON.stringify(out(after))}).then(c => ({ ...c, summary: c.summary.replace(/<[^>]+>/g, '') }))`);

test('lines that come in any order only count when they are new or gone', async () => {
    const same = await compare({ text: 'a\nb\nc' }, { text: 'c\na\nb' }, { text: 'b\na\nc' });
    assert.equal(same.differs, false);
    const more = await compare({ text: 'a\nb\nc' }, { text: 'c\na\nb' }, { text: 'b\nd\na\nc' });
    assert.equal(more.summary, 'New in the output: d.');
    // The last one in a list of JSON has no comma after it.
    const may = (at, ...can) => ({ kind: 'json', status: 200, text: JSON.stringify({ at: `2026-12-23T08:21:${at}`, can }) });
    const [old, again] = [may('10.29', 'lists:get', 'users:get', 'media:get', 'media:manage'), may('34.36', 'media:manage', 'lists:get', 'media:get', 'users:get')];
    assert.equal((await compare(old, again, may('58.11', 'users:get', 'media:manage', 'media:get', 'lists:get'))).differs, false);
    assert.deepEqual((await compare(old, again, may('58.11', 'users:get', 'users:manage', 'media:manage', 'media:get', 'lists:get'))).lines.filter(l => l[0] !== ' ').map(l => l.join('').replace(/\s|,/g, '')), ['+"users:manage"']);
});

test('does not talk about the order of a list when the new version refuses', async () => {
    const may = (...can) => ({ kind: 'json', status: 200, headers: { 'content-type': 'application/json' }, text: JSON.stringify({ data: { can } }) });
    const c = await compare(may('a', 'b', 'c'), may('c', 'a', 'b'), { ...may(), status: 403, text: '{"message":"No"}' });
    assert.deepEqual([c.unsteady, c.summary], [false, 'Answered 200, now 403. It says No.']);
});

test('a time that varies may also be one that something else always takes', async () => {
    const took = (...ms) => out({ text: ms.map((n, i) => `shelf ${i}\n~${n}ms`).join('\n') });
    assert.equal((await compare(took(3, 0, 0), took(0, 1, 0), took(0, 0, 0))).differs, false);
    // The last one was the same both times, so another time there is a change.
    assert.equal((await compare(took(3, 0, 0), took(1, 0, 0), took(2, 0, 7))).differs, true);
    assert.equal((await compare(took(3, 0), took(3, 0), took(3, 9))).differs, true);
});

test('taking 1 ms is no different from taking none', async () => {
    const parsed = (n, tea = 'Green tea') => ({ kind: 'page', status: 200, text: `${tea}\nParsed in ${n} ms. Rendered in 0 ms.` });
    assert.equal((await compare(parsed(0), parsed(0), parsed(1))).differs, false);
    assert.equal((await compare(parsed(0), parsed(0), parsed(1, 'Black tea'))).summary, 'Green tea is now Black tea.');
    assert.equal((await compare(parsed(0), parsed(0), parsed(900))).differs, true);
    assert.equal((await compare(...['in 2 days', 'in 2 days', 'in 3 days'].map(text => ({ kind: 'page', status: 200, text })))).differs, true);
});

test('does not blame the new version for what the old one does now and then', async () => {
    const fine = { ...out({ text: 'Beans' }), kind: 'page', status: 200 }, stuck = why => ({ ...fine, text: 'Nothing yet', problems: [why], stuck: why });
    const c = await compare(fine, stuck('text=Beans never appeared.'), stuck('text=Beans never appeared.'));
    assert.deepEqual([c.failed, c.differs, c.broken], ['text=Beans never appeared.', false, false]);
    assert.match(c.summary, /That also happened in the old version, one of the two times/);
    // Somewhere else is something else.
    const other = await compare(fine, stuck('text=Beans never appeared.'), stuck("There's no #add to click."));
    assert.deepEqual([!!other.failed, other.differs], [false, true]);
});

test('never says it is all the same when it could not compare them', async () => {
    const said = await page.run(`(async () => {
        const [was, data] = [B.items, B.data];
        const check = title => ({ check: { title, command: 'x', expect: 'same' }, before: ${JSON.stringify(out({ text: 'a' }))}, again: ${JSON.stringify(out({ text: 'a' }))}, after: ${JSON.stringify(out({ text: 'a' }))} }), odd = check('Odd');
        for (const o of [odd.before, odd.again, odd.after]) o.headers = { 'set-cookie': 5 };
        const say = [];
        try { for (const checks of [[check('Fine')], [check('Fine'), odd], [odd]]) { B.data = { ...data, results: { ...data.results, checks } }; await compareAll(); say.push([verdict(), B.items.map(i => i.flag).join(), B.items.map(i => /TypeError/.test(cardHtml(i))).join()]); } }
        finally { B.data = data; B.items = was; }
        return say;
    })()`);
    assert.deepEqual(said, [['It all works the same as before', 'same', 'false'], ["1 check didn't work, and the rest is the same as before", 'same,failed', 'false,true'], ['None of the checks worked', 'failed', 'true']]);
});

test('a value is named by what is beside it', async () => {
    const [yes, no] = ['yes', 'no'].map(v => ({ text: `Payee: Corner Shop\n  Cleared: ${v}` }));
    assert.equal((await compare(yes, yes, no)).summary, 'Cleared was yes, now no.');
    // A list whose order changes every time, where only the picture and the names tell which number is whose.
    const list = (values, rows) => ({ kind: 'page', status: 200, text: rows.join('\n'), values });
    const was = [['Payments', '80%'], ['Backups', '100%']], now = [['Payments', '100%'], ['Backups', '100%']];
    const rows = v => v.flatMap(([name, n]) => [n, name]);
    assert.equal((await compare(list(was, rows(was)), list(was, rows([...was].reverse())), list(now, rows(now)))).summary, 'Payments was 80%, now 100%.');
    // The same name twice doesn't tell which one it is.
    const twice = [['Payments', '80%'], ['Payments', '90%']];
    assert.doesNotMatch((await compare(list(twice, rows(twice)), list(twice, rows(twice)), list(now, rows(now)))).summary, /Payments was/);
});

test('a mark in a picture has to be there each time, and not in any run of the old version', async () => {
    const marks = await page.run(`(async () => {
        const draw = (...at) => { const c = document.createElement('canvas'); c.width = 600; c.height = 200; const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, 600, 200); x.fillStyle = '#036'; for (const n of at) x.fillRect(n * 60, 60, 24, 24); return c.toDataURL().split(',')[1]; };
        const count = async (...of) => (await pictureDiff(...of.slice(0, 3), [], null, null, ...of.slice(3))).boxes.length;
        const filled = color => { const c = document.createElement('canvas'); c.width = 600; c.height = 200; const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, 600, 200); x.fillStyle = color; x.fillRect(200, 60, 80, 40); return c.toDataURL().split(',')[1]; };
        const colors = [await count(...['#f0dcd6', '#f0dcdb', '#ffc4c4', '#e0f2c8'].map(filled)), await count(...['#f0dcd6', '#f0dcd6', '#ffc4c4', '#e0f2c8'].map(filled)), await count(...['#f0dcd6', '#f0dcdb', '#ffc4c4', '#ffc4c4'].map(filled))];
        return [colors, await count(draw(1), draw(3), draw(7)), await count(draw(1), draw(3), draw(7), draw(9)), await count(draw(1), draw(3), draw(7, 5), draw(9, 5)), await count(draw(1), draw(1), draw(1, 5), draw(1, 5), draw(1, 5)), await count(draw(1), draw(1), draw(1, 5), draw(1, 5), draw(3))];
    })()`);
    // Two that are nearly alike and two that aren't are picked at random. One that's always the same, or stays, isn't.
    assert.deepEqual(marks, [[0, 1, 1], 1, 0, 1, 0, 1]);
});

test('marks one digit in a picture, right around it', async () => {
    const boxes = await page.run(`(async () => {
        const draw = (n, dot) => { const c = document.createElement('canvas'); c.width = 900; c.height = 300; const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, 900, 300); x.fillStyle = '#000'; x.font = '14px sans-serif'; x.fillText('Total', 40, 40); x.fillText(n, 700, 200); x.fillRect(100, 100, n === '35.00' ? 60 : 90, 20); if (dot) x.fillRect(400, 250, 1, 2); return c.toDataURL().split(',')[1]; };
        return (await pictureDiff(draw('35.00'), draw('35.00'), draw('30.00', true))).boxes;
    })()`);
    // The bar and the digit, and not two stray pixels.
    assert.equal(boxes.length, 2);
    const [x, y, X, Y] = boxes[1];
    assert.ok(x > 680 && x <= 700 && X >= 725 && X < 745 && y > 180 && Y < 210, JSON.stringify(boxes));
});

test('an answer that became a refusal is one thing, and a new part comes with its value', async () => {
    const json = (status, v) => ({ kind: 'json', status, text: JSON.stringify(v, null, 2), headers: { 'content-type': 'application/json' } });
    const full = json(200, { name: 'Backup', tags: 'x' }), no = json(400, { error: 'name is too long' });
    assert.equal((await compare(full, full, no)).summary, 'Answered 200, now 400. It says name is too long.');
    assert.equal((await compare(no, no, full)).summary, 'Answered 400, now 200. It said name is too long before.');
    assert.equal(await page.run(`/<mark/.test(sidesHtml([['-', 'a'], ['+', 'b']], 3, '', true))`), false);
    assert.equal((await compare(full, full, json(200, { name: 'Backup', tags: 'x', on: true }))).summary, 'on (true) is new.');
});

test('how long ago something was is not a difference', async () => {
    const page = text => ({ kind: 'page', status: 200, text });
    assert.equal((await compare(page('Saved now\nnow'), page('Saved now\nnow'), page('Saved now\n11 seconds ago'))).differs, false);
    assert.equal((await compare(page('2 minutes ago'), page('2 minutes ago'), page('Dec 3'))).differs, true);
    // An hour can pass while the checks run. More than that is a difference.
    assert.equal((await compare(page('Seen 1 hour ago'), page('Seen 1 hour ago'), page('Seen 2 hours ago'))).differs, false);
    assert.equal((await compare(page('Seen 4h ago'), page('Seen 5h ago'), page('Seen 5h ago'))).differs, false);
    assert.equal((await compare(page('Seen 1 hour ago'), page('Seen 1 hour ago'), page('Seen 6 hours ago'))).differs, true);
});

test('how long an app has been running is not a difference', async () => {
    const json = v => ({ kind: 'json', status: 200, text: JSON.stringify(v) }), info = n => ({ kind: 'text', status: 0, text: `mode:one\nuptime_in_seconds:${n}\nport:1` });
    assert.equal((await compare(json({ uptime: 9, on: true }), json({ uptime: 9, on: true }), json({ uptime: 16, on: true }))).differs, false);
    assert.equal((await compare(info(2), info(2), info(3))).differs, false);
    const c = await compare(json({ uptime: 9, on: true }), json({ uptime: 9, on: true }), json({ uptime: 16, on: false }));
    assert.equal(c.summary.replace(/<[^>]+>/g, ''), 'on was true, now false.');
    // Milliseconds now, a day, and how much of the time a site was up.
    assert.equal((await compare(json({ uptime: 9 }), json({ uptime: 9 }), json({ uptime: 9000 }))).differs, true);
    assert.equal((await compare(info(2), info(2), info(86400))).differs, true);
    assert.equal((await compare(json({ uptime: '99.9%' }), json({ uptime: '99.9%' }), json({ uptime: '97.2%' }))).differs, true);
});

test('taking far longer is a difference, and far less is what a change can be for', async () => {
    const took = (...ms) => compare(...ms.map(ms => ({ text: 'a', ms }))), flag = (c, expect) => page.run(`flagOf(${JSON.stringify(c)}, ${JSON.stringify(expect)})`);
    const faster = await took(23900, 24100, 100), slower = await took(100, 400, 24000);
    assert.equal(faster.summary, 'It took 24 seconds before and takes less than a second now.');
    assert.deepEqual([await flag(faster, 'change'), await flag(faster, 'same')], ['planned', 'same']);
    assert.equal(slower.summary, 'It took less than a second before and takes 24 seconds now.');
    assert.deepEqual([await flag(slower, 'change'), await flag(slower, 'same')], ['planned', 'unexpected']);
    // One slow start, twice as long, and a few more milliseconds.
    for (const ms of [[24000, 100, 100], [100, 24000, 24000], [5000, 5000, 10000], [10, 10, 900]]) assert.equal((await took(...ms)).summary, '');
    assert.equal((await compare(...[1, 1, 30000].map(ms => ({ kind: 'page', status: 200, text: 'a', ms })))).differs, false);
});

test('what changes by itself while a page is watched is left out', async () => {
    const page = (earlier, text) => ({ kind: 'page', status: 200, earlier, text });
    const runs = last => compare(page('Served 21 times, 10:41:06\nTitle Menu', 'Served 25 times, 10:41:07\nTitle Menu'), page('Served 21 times, 10:43:11\nTitle Menu', 'Served 25 times, 10:43:12\nTitle Menu'), page('Served 20 times, 10:45:20\nTitle Menu', last));
    assert.equal((await runs('Served 24 times, 10:45:21\nTitle Menu')).differs, false);
    assert.equal((await runs('Served 24 times, 10:45:21\nTitle Shop')).summary, 'Title Menu is now Title Shop.');
    // Nothing in this line stays, and the old version was at the same point twice.
    const bar = (say, ...at) => page(...at.map(n => `Terminal\n${'|/-\\'[n % 4]} ${n}% ${'#'.repeat(n)} ${say}\nStop`));
    assert.equal((await compare(bar('', 22, 45), bar('', 23, 45), bar('', 20, 42))).differs, false);
    assert.equal((await compare(bar('Copying', 22, 45), bar('Copying', 23, 45), bar('Copying', 20, 42))).differs, false);
    assert.equal((await compare(bar('Copying', 22, 45), bar('Copying', 23, 45), bar('Failed', 20, 42))).differs, true);
    assert.equal((await compare(bar('', 22, 45), bar('', 23, 45), bar('', 20, 20))).differs, true);
    // Only the new version's words change by themselves here.
    const quiet = { kind: 'page', status: 200, text: 'Ready' };
    assert.equal((await compare(quiet, quiet, page('Loading 1', 'Loading 2'))).differs, true);
    // A message with the time it was sent, and a closing time.
    const sent = (at, closes = '18:00', say = 'Milk?') => ({ kind: 'page', status: 200, clock: [17 * 60 + at, 16 * 60 + at], text: `${say}\n17:${at}\nSent at 5:${at} PM\nCloses at ${closes}` });
    assert.equal((await compare(sent(35), sent(36), sent(37))).differs, false);
    assert.equal((await compare(sent(36), sent(36), sent(37))).differs, false);
    assert.equal((await compare(sent(36), sent(36), sent(37, '17:00'))).summary, 'Closes at 18:00 is now Closes at 17:00.');
    assert.equal((await compare(sent(36), sent(36), sent(37, '18:00', 'Tea?'))).summary, 'Milk? is now Tea?');
    assert.equal((await compare(...[35, 35, 37].map(at => ({ ...sent(at), clock: undefined })))).differs, true);
    // A line that's only a clock, next to a closing time.
    const clock = t => ({ kind: 'page', status: 200, text: `${t}\n18:00:00` });
    assert.equal((await compare(clock('19:42:23.588211'), clock('19:43:01.247928'), clock('19:43:44.775006'))).differs, false);
    assert.equal((await compare(clock('19:42:23'), clock('19:43:01'), { ...clock('19:43:44'), text: '19:43:44\n17:00:00' })).summary, 'No longer on the page: 18:00:00.');
});

test('says so when an answer is empty, or only one value', async () => {
    const said = async (a, b) => { const o = v => ({ kind: 'json', status: 200, text: JSON.stringify(v), headers: { 'content-type': 'application/json' } }); return (await compare(o(a), o(a), o(b))).summary; };
    assert.equal(await said({ user: 'kim' }, {}), 'The answer is empty now. user is gone.');
    assert.equal(await said([], { cups: 3 }), 'The answer was empty before. cups (3) is new.');
    assert.equal(await said(true, false), 'The answer was true, now false.');
});

test('when a limit ends is another time in each run, and the limit itself counts', async () => {
    const o = (reset, limit) => ({ kind: 'json', status: 200, text: '{}', headers: { 'content-type': 'application/json', ...reset && { 'x-rate-limit-reset': reset }, 'x-rate-limit-limit': limit } });
    assert.equal((await compare(o('0', '4'), o('0', '4'), o('-0', '4'))).differs, false);
    assert.equal((await compare(o('0', '4'), o('0', '4'), o('-0', '2'))).summary, 'The header x-rate-limit-limit was 4, now 2.');
    assert.equal((await compare(o('', '4'), o('', '4'), o('1', '4'))).summary, 'The header x-rate-limit-reset: 1 is new.');
});

test('more runs tell a measured number from one that is different', async () => {
    const line = (ms, times, passed = 3) => `sleep 0.02: ${ms} ms (${times}x slower), ${passed} of 10 passed`, also = (...l) => ({ also: l });
    const old = { text: line(29.1, 1.7) }, twice = { text: line(28.4, 1.7), ...also(line(30.2, 1.8), line(27.9, 1.6)) };
    assert.equal((await compare(old, { text: line(28.4, 1.7) }, { text: line(29.3, 1.9) })).differs, true);
    assert.equal((await compare(old, twice, { text: line(29.3, 1.9) })).differs, false);
    assert.equal((await compare(old, twice, { text: line(29.3, 1.9, 2), ...also(line(28.8, 1.7, 2)) })).differs, true);
    // It was there once, and not when the new version ran again.
    const steady = m => `Memory ${m} KiB\n`;
    const a = { text: steady(960) + line(29.1, 1.7) }, b = { text: steady(960) + line(28.4, 1.7), ...also(steady(960) + line(30.2, 1.8)) };
    assert.equal((await compare(a, b, { text: steady(954) + line(29.3, 1.9), ...also(steady(960) + line(28.7, 1.8)) })).differs, false);
    assert.match((await compare(a, b, { text: steady(954) + line(29.3, 1.9), ...also(steady(954) + line(28.7, 1.8)) })).summary, /954/);
});

test('what a page picks by chance is left out', async () => {
    const ads = { a: ['Draw with friends today', 'Try now'], b: ['Replace every other tool', 'Try now'], c: ['Read, review and run it', 'Get started'], d: ['Lay it out your way', 'Try now'] };
    const page = (ad, more = {}, tea = 'Green tea') => ({ kind: 'page', problems: [], text: [...ads[ad], 'Menu', tea].join('\n'), ...more }), says = (ad, tea = 'Green tea') => ({ also: [page(ad, {}, tea).text] });
    assert.equal((await compare(page('a'), page('b'), page('c'))).differs, true);
    assert.equal((await compare(page('a'), page('b'), page('c', says('d')))).differs, false);
    assert.equal((await compare(page('a'), page('b', says('c')), page('c', says('c')))).differs, false);
    // The old version picked the same one twice, and another one the third time.
    assert.equal((await compare(page('a'), page('a', says('b')), page('c', says('d')))).differs, false);
    const real = await compare(page('a'), page('b'), page('c', says('d', 'Black tea'), 'Black tea'));
    assert.match(real.summary, /Black tea/);
    assert.doesNotMatch(real.summary, /review and run|Get started/);
    // Two tips that begin alike aren't one line with a part that varies.
    const tips = { b: 'You can confirm your changes with Enter', c: 'You can manage your palette with a shortcut' };
    assert.equal((await compare(page('a', {}, 'Hold Shift to nudge'), page('b', {}, 'Drag a file to import it'), page('c', says('d', tips.b), tips.c))).differs, false);
    const saved = (name, ...at) => at.map(t => `Saved ${name}-2027-01-01-${t}.png`), [s1, s2] = saved('diagram', 204501, 204507), [n1, n2] = saved('order', 204512, 204518);
    assert.match((await compare(page('a', {}, s1), page('b', {}, s2), page('c', says('d', n2), n1))).summary, /Saved order-2027/);
});

test('something that does not vary any more is a change', async () => {
    const says = (at, n, also = []) => ({ text: `Teas\n${at}\nBuilt at 10:0${n}`, also: also.map(t => `Teas\n${t}\nBuilt at 10:09`) });
    const fixed = await compare(says('In /leaf/', 1), says('In /herb/', 2, ['In /']), says('In /', 3, Array(6).fill('In /')));
    assert.equal(fixed.summary, 'In / is there every time now. That varied before.');
    assert.equal(fixed.differs, true);
    assert.deepEqual(fixed.lines.filter(l => l[0] !== ' '), [['-', 'In /leaf/'], ['+', 'In /']]);
    // A few tries aren't enough to tell, and neither is a line that still varies.
    assert.equal((await compare(says('In /leaf/', 1), says('In /herb/', 2, ['In /']), says('In /', 3, ['In /', 'In /']))).differs, false);
    assert.equal((await compare(says('In /leaf/', 1), says('In /herb/', 2, ['In /']), says('In /', 3, ['In /', 'In /', 'In /', 'In /', 'In /herb/']))).differs, false);
});

test('a command that crashes is said to', async () => {
    const ends = status => ({ text: status === 139 ? '' : 'a', status });
    const fixed = await compare(ends(139), ends(139), { text: 'too deep', status: 5 }), broke = await compare(ends(0), ends(0), ends(139));
    assert.equal(fixed.summary, 'It crashed with a segmentation fault before, and ends with 5 now. New in the output: too deep.');
    assert.equal(fixed.broken, false);
    assert.match(broke.summary, /^It crashed with a segmentation fault\./);
    assert.equal(broke.broken, true);
    assert.equal((await compare(ends(139), ends(139), ends(139))).failed, 'It crashed with a segmentation fault.');
    // One from Go, where what comes after the command hides how it ended.
    const go = { text: 'load snapshots\npanic: runtime error: invalid memory address\n[signal SIGSEGV]', status: 0 }, well = { text: 'load snapshots\ndone', status: 0 };
    assert.match((await compare(go, go, well)).summary, /^It crashed before\. panic: runtime error: invalid memory address/);
    assert.match((await compare(well, well, go)).summary, /^It crashed\. panic: runtime error/);
});

test('a difference past the part that is kept is still a difference', async () => {
    assert.match((await compare({ text: 'a', whole: '1' }, { text: 'a', whole: '1' }, { text: 'a', whole: '2' })).summary, /different further on/);
    assert.equal((await compare({ text: 'a', whole: '1' }, { text: 'a', whole: '3' }, { text: 'a', whole: '2' })).differs, false);
});

test('long lines are cut to where they differ', async () => {
    const start = 'x'.repeat(90);
    const [one, two] = ['one', 'two'].map(w => ({ kind: 'page', status: 200, text: `${start} ${w}` }));
    assert.match((await compare(one, one, two)).summary, /x one is now …x+ two\./);
    assert.equal((await compare({ text: one.text }, { text: one.text }, { text: two.text })).summary, '1 line is different.');
});

test('an error only the new version has is a break, whatever was expected', async () => {
    const page = o => ({ kind: 'page', status: 200, text: 'a', ...o });
    const flag = async (o, expect) => flagged(await compare(page(), page(), page(o)), expect);
    const flagged = (c, expect) => look(`flagOf(${JSON.stringify(c)}, ${JSON.stringify(expect)})`);
    assert.equal(await flag({ problems: ['x is not defined'] }, 'same'), 'broke');
    // On a page that was meant to change it's shown there.
    assert.equal(await flag({ problems: ['x is not defined'] }, 'change'), 'planned');
    assert.equal((await compare(page(), page(), page({ status: 500 }))).broken, true);
    // A click that's no longer possible can be the point of the change.
    const stuck = "There's no #a to click.";
    assert.equal((await compare(page(), page(), page({ problems: [stuck], stuck }))).broken, false);
    // It isn't listed as asked for, since a button can also be gone by accident.
    const gone = o => compare(page(), page(), page({ problems: [stuck], stuck, ...o }));
    assert.deepEqual([await flagged(await gone(), 'change'), await flagged(await gone(), 'same'), await flagged(await gone({ status: 500 }), 'change')], ['stopped', 'unexpected', 'broke']);
    assert.equal(await flagged(await compare(page({ problems: [stuck], stuck }), page({ problems: [stuck], stuck }), page()), 'change'), 'planned');
});

test('a step is named after what is clicked, and not after where that is', async () => {
    const name = sel => look(`plainName(${JSON.stringify(sel)})`);
    assert.equal(await name('#add-form .group:nth-of-type(1) .option[data-value="1"]'), '<code>.option[data-value=&quot;1&quot;]</code>');
    assert.equal(await name('.row > #save-all'), '<b>save all</b>');
    assert.equal(await name('.row:has-text("Office phone") a:has-text("Edit")'), '<b>Edit</b>');
});

test('a crash is never what was asked for', async () => {
    const c = await compare({ text: 'all good' }, { text: 'all good' }, { status: 1, text: 'node:net:829\n      throw err;\n\nError: no luck\n    at a (b.js:1:2)\n' });
    assert.deepEqual([c.broken, c.summary], [true, 'It crashed. Error: no luck']);
    assert.equal(await look(`flagOf(${JSON.stringify(c)}, 'change')`), 'broke');
});

test('a check that stops in both versions is not the same', async () => {
    for (const o of [{ error: 'No answer' }, { status: 127, text: 'sh: nope: command not found' }, { kind: 'page', status: 200, stuck: 'There is no #a to click.' }]) {
        const c = await compare(o, o, o);
        assert.ok(c.failed, JSON.stringify(o));
        assert.equal(c.differs, false);
    }
});

test('headers that change are told, and the ones that always do are not', async () => {
    const answer = (headers, text = '{"a":1}') => ({ kind: 'json', text, headers: { 'content-type': 'application/json', date: String(Math.random()), 'x-nonce': String(Math.random()), 'set-cookie': `sid=${Math.random()}; HttpOnly`, ...headers } });
    const c = await compare(answer({}), answer({}), answer({ 'access-control-allow-origin': '*', 'set-cookie': 'sid=9' }));
    assert.equal(c.summary, 'The header set-cookie was sid=\u2026; HttpOnly, now sid=\u2026 The header access-control-allow-origin: * is new.');
    assert.deepEqual(c.lines[0], ['-', 'set-cookie: sid=\u2026; HttpOnly']);
    assert.equal((await compare(answer({}), answer({}), answer({}))).differs, false);
    assert.match((await compare(answer({}), answer({}), answer({ 'x-frame-options': 'DENY' }, '{"a":2}'))).summary, /x-frame-options: DENY is new\. a was 1, now 2/);
});

test('times and names of commits that vary once are never a change', async () => {
    const at = (page, template, commit) => `Page: ${page}ms Template: ${template}ms\n${commit}\n0123abcd\nBeans`;
    assert.equal((await compare({ kind: 'page', text: at(4, 1, '6f31be126a') }, { kind: 'page', text: at(5, 1, '315185c4ee') }, { kind: 'page', text: at(2, 0, 'ddc9dfcfe1') })).differs, false);
    const token = t => ({ kind: 'page', text: `Garden\n${t}\n0\nNever` });
    assert.equal((await compare(token('gtfya.q-r7I3wnQkfC'), token('gtfya.Bx9_2kLmPqRt'), token('gtfya.77ab-zZ0QwEr'))).differs, false);
    // One that was the same twice counts when it's another one now.
    const c = await compare({ kind: 'page', text: at(4, 1, '6f31be126a') }, { kind: 'page', text: at(5, 1, '315185c4ee') }, { kind: 'page', text: at(2, 0, 'ddc9dfcfe1').replace('0123abcd', '4567abcd') });
    assert.match(c.summary, /0123abcd.*4567abcd/);
});

test('a number with a name in front of it on the same line is said once', async () => {
    const at = n => ({ kind: 'page', text: `Orders\nCups: ${n}\nMore`, values: [['Cups:', String(n)]] });
    const c = await compare(at(2), at(2), at(7));
    assert.equal(c.summary.replace(/<[^>]+>/g, ''), 'Cups: was 2, now 7.');
});

test('colors that change in a terminal are told, and ones that vary are not', async () => {
    const at = (code, words = 'Peru') => ({ kind: 'text', status: 0, text: `Beans\n\x1b[${code}m${words}\x1b[0m\n` });
    const c = await compare(at(31), at(31), at(32));
    assert.match(c.summary, /^The words are the same\. Their colors/);
    assert.deepEqual(c.lines, [['-', '\\e[31mPeru\\e[0m'], ['+', '\\e[32mPeru\\e[0m']]);
    assert.equal((await compare(at(31), at(33), at(32))).differs, false);
    assert.doesNotMatch((await compare(at(31), at(31), at(32, 'Kenya'))).summary, /colors/);
});

test('a change on many pages is said once, and does not hide one that is missing', async () => {
    const got = await page.run(`(async () => {
        const was = B.data, page = t => ({ kind: 'page', status: 200, text: t, problems: [] });
        const check = (title, expect, a, b) => ({ check: { title, expect, page: '/' + title }, before: page(a), again: page(a), after: page(b) });
        B.data = { ...was, results: { ...was.results, checks: [check('a', 'same', 'A\\nv1', 'A\\nv2'), check('b', 'change', 'B\\nv1', 'B\\nv2'), check('c', 'change', 'C\\nv1', 'C new\\nv2')] } };
        await compareAll();
        const out = B.items.map(i => i.flag + ' ' + i.check.title + (i.shared ? ': ' + i.summary.replace(/<[^>]+>/g, '') : ''));
        B.data = was; await compareAll();
        return out;
    })()`);
    assert.deepEqual(got, ['same a', 'missing b: v1 is now v2. That\'s also different on other pages, and nothing else is different here.', 'planned c', 'differs The same change on 3 pages']);
});

test('what is said of a shared change leaves out what only one of the pages has', async () => {
    const got = await page.run(`(async () => {
        const was = B.data, page = t => ({ kind: 'page', status: 200, text: t, problems: [] });
        const check = (title, b) => ({ check: { title, expect: 'same', page: '/' + title }, before: page('Cups:\\nBroken'), again: page('Cups:\\nBroken'), after: page(b) });
        B.data = { ...was, results: { ...was.results, checks: [check('a', 'Cups: 7\\nFine'), check('b', 'Cups: 2\\nFine'), check('c', 'Cups: 2\\nFine'), check('d', 'Cups: 2\\nFine')] } };
        await compareAll();
        const out = B.items.find(i => i.pages).summary.replace(/<[^>]+>/g, '');
        B.data = was; await compareAll();
        return out;
    })()`);
    assert.match(got, /Fine/);
    assert.doesNotMatch(got, /7/);
});

test('the same change in several pictures is asked about once, with what it moved', async () => {
    const got = await page.run(`(async () => {
        const draw = f => { const c = document.createElement('canvas'); c.width = 300; c.height = 240; const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, 300, 240); f(x); return c.toDataURL().split(',')[1]; };
        // A banner that gets shorter, a menu under it that moves up, and something of the page's own beside them.
        const look = (n, up, extra) => draw(x => { x.fillStyle = up ? '#36c' : '#c63'; x.fillRect(0, 0, 120, up ? 40 : 55); for (let i = 0; i < 4; i++) { x.fillStyle = '#000'; x.fillRect(10 + i * 7, (up ? 60 : 75) + i * 25, 40 + n * 9 + i * 5, 6); } if (extra) { x.fillStyle = '#080'; x.fillRect(200, 100, 50, 50); } });
        const was = B.data, page = image => ({ kind: 'page', status: 200, text: 'The same words', problems: [], image });
        const check = (title, n, expect, extra) => ({ check: { title, expect, page: '/' + title }, before: page(look(n, false)), again: page(look(n, false)), after: page(look(n, true, extra)) });
        const flags = async checks => { B.data = { ...was, results: { ...was.results, checks } }; await compareAll(); return B.items.map(i => i.flag + ' ' + i.check.title + ' ' + i.pic.boxes.length); };
        const three = await flags([check('asked', 0, 'change'), check('b', 1, 'same'), check('c', 2, 'same', true), check('d', 3, 'same')]), two = await flags([check('b', 1, 'same'), check('d', 3, 'same')]);
        B.data = was; await compareAll();
        return [three, two];
    })()`);
    assert.deepEqual(got, [['planned asked 1', 'same b 0', 'unexpected c 1', 'same d 0', 'unexpected The same change on 3 pages 1'], ['unexpected b 1', 'unexpected d 1']]);
});

test('the same change is known in other colors and beside what it moved, and nothing else is', async () => {
    const got = await page.run(`(async () => {
        // A header with words, an icon that gets wider and moves them, and a dialog that can dim it all. The
        // letters are shapes, because Linux puts those of a font on whole pixels.
        const write = (x, words, right) => [...words].forEach((l, i) => { const n = l.charCodeAt(0); if (l !== ' ') { x.fillRect(right - (words.length - i) * 9, 14 + n % 4, 2 + n % 3, 12 - n % 4); x.fillRect(right - (words.length - i) * 9, 16 + n % 7, 7, 2); } });
        const look = (now, { dim, words = 'Search', turned, alone } = {}) => { const c = document.createElement('canvas'); c.width = 360; c.height = 120; const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, 360, 120); x.fillStyle = '#28c'; x.fillRect(0, 0, 360, 40);
            x.fillStyle = '#fff'; write(x, words, now ? 266.5 : 270); x.fillStyle = now && turned || '#fff'; x.fillRect(now ? 276.5 : 280, 14, now ? 15.5 : 12, 12); x.fillStyle = '#fff'; write(x, 'Code', 350);
            if (dim) { x.fillStyle = 'rgba(0,0,0,.5)'; x.fillRect(0, 0, 360, 120); x.fillStyle = '#eee'; x.fillRect(60, 50, 100, 60); } if (alone && now) { x.fillStyle = '#c00'; x.fillRect(...alone); } return c.toDataURL().split(',')[1]; };
        const was = B.data, page = image => ({ kind: 'page', status: 200, text: 'The same words', problems: [], image });
        const check = (title, how) => ({ check: { title, expect: 'same', page: '/' + title }, before: page(look(false, how)), again: page(look(false, how)), after: page(look(true, how)) });
        B.data = { ...was, results: { ...was.results, checks: [check('a'), check('b'), check('c'), check('dimmed', { dim: true }), check('other words', { words: 'Go on to' }), check('red here', { turned: '#c00' }), check('dimmed and red', { dim: true, turned: '#c00' }), check('more beside it', { alone: [60, 14, 30, 12] }), check('a dot on the words', { alone: [240, 9, 5, 5] })] } };
        await compareAll();
        const out = B.items.map(i => i.flag + ' ' + i.check.title);
        B.data = was; await compareAll();
        return out;
    })()`);
    assert.deepEqual(got, ['same a', 'same b', 'same c', 'same dimmed', 'same other words', 'unexpected red here', 'unexpected dimmed and red', 'unexpected more beside it', 'unexpected a dot on the words', 'unexpected The same change on 9 pages']);
});

test('a run can be stopped', async () => {
    const before = readFileSync(join(repo, '.perspica/preview.json'), 'utf8');
    write('.perspica/preview.json', JSON.stringify({ ...plan, setup: ['sleep 60'] }));
    const began = Date.now(), going = run((await behavior()).plan_id);
    while (!/Setting up/.test((await behavior()).step)) await new Promise(r => setTimeout(r, 50));
    await fetch(url + '/api/preview/stop', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.match((await (await going).json()).error, /You stopped it/);
    assert.ok(Date.now() - began < 20000);
    write('.perspica/preview.json', before);
});

test('leaves nothing running when perspica ends', async () => {
    // Three for the run that got through and one more of the old version, since what a command reads varies and was
    // different. Then two with fresh data, and the two that are up now.
    assert.equal((await fetch(url + '/api/preview/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ plan: (await behavior()).plan_id, only_start: true }) })).status, 200);
    assert.equal(pids().length, 8);
    assert.equal(pids().filter(alive).length, 2);
    const gone = new Promise(r => server.once('exit', r)), id = server.pid;
    server.kill('SIGINT');
    await gone;
    assert.deepEqual(pids().filter(alive), []);
    assert.deepEqual(readdirSync(tmpdir()).filter(f => f.startsWith(`perspica-run-${id}-`)), []);
});
