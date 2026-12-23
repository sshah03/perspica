// Preview without checks yet: having Claude Code write them, and using both versions with none. Claude Code
// is a stand-in here that writes down what it was given.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openShop, plan } from './shop.mjs';

const bin = mkdtempSync(join(tmpdir(), 'perspica-claude-')), calls = join(bin, 'calls'), mode = join(bin, 'mode');
const given = () => existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : [];
let repo, page, write, behavior, pids, text, press, close;
before(async () => {
    writeFileSync(join(bin, 'claude'), `#!${process.execPath}
const fs = require('fs'), args = process.argv.slice(2);
if (args[0] === '--version') { console.log('9.9.9'); process.exit(); }
if (args[0] === 'auth') { console.log('{"loggedIn":true}'); process.exit(); }
const prompt = fs.readFileSync(0, 'utf8'), mode = fs.readFileSync(${JSON.stringify(mode)}, 'utf8'), say = o => console.log(JSON.stringify(o));
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ args, prompt, cwd: process.cwd(), pid: process.pid }) + '\\n');
const use = (name, input) => say({ type: 'assistant', message: { content: [{ type: 'tool_use', name, input }] } });
const save = t => { fs.mkdirSync('.perspica', { recursive: true }); fs.writeFileSync('.perspica/preview.json', t); };
const end = result => say({ type: 'result', subtype: 'success', is_error: false, result });
use('Read', { file_path: process.cwd() + '/app.mjs' });
if (mode === 'wait') setInterval(() => {}, 1000);
else if (mode === 'nothing') end('There is nothing to check here.');
else if (mode === 'old') { console.error("error: unknown option '--restricted'"); process.exit(1); }
else if (mode === 'mistake' && !/isn't valid/.test(prompt)) { save('{"checks":[{"title":"No way"}]}'); end('Done.'); }
else { save(${JSON.stringify(JSON.stringify(plan))}); end('Done.'); }
`);
    chmodSync(join(bin, 'claude'), 0o755);
    const env = { PATH: `${bin}:${process.env.PATH}` };
    for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'PERSPICA_API_KEY']) env[k] = undefined;
    ({ repo, page, write, behavior, pids, text, press, close } = await openShop(7972, { env }));
});
after(async () => { await close?.(); rmSync(bin, { recursive: true, force: true }); });

const dialog = () => page.run(`document.getElementById('dialog').classList.contains('hidden') ? '' : document.getElementById('dialog').innerText`);
const none = () => rmSync(join(repo, '.perspica'), { recursive: true, force: true });
const settled = () => page.until(`!B.data.writing && !document.getElementById('b-writing') && document.querySelector('.b-page [data-b="write"]')`, 'it to be done');
const writeChecks = async how => { writeFileSync(mode, how); await press('.b-page [data-b="write"]'); await press('#dialog-actions .primary'); };

test('nothing is written or run by itself, and it says what uses tokens', async () => {
    await page.until(`document.querySelector('.b-page [data-b="write"]')`);
    assert.match(await text(), /This uses tokens[\s\S]*This uses none[\s\S]*Nothing starts until you press a button/);
    await press('.b-page [data-b="write"]');
    assert.match(await dialog(), /This uses your tokens[\s\S]*It stops by itself at \$5[\s\S]*It can't run anything/);
    await press('#dialog-actions button');
    assert.equal(await dialog(), '');
    assert.deepEqual([given().length, pids().length, (await behavior()).writing], [0, 0, null]);
});

test('says when it ended without checks, and when Claude Code is too old', async () => {
    await writeChecks('nothing');
    await settled();
    assert.match(await text(), /ended without writing .perspica\/preview.json. There is nothing to check here/);
    await writeChecks('old');
    await page.until(`/claude update/.test(document.querySelector('.b-page').innerText)`);
});

test('can be stopped', async () => {
    await writeChecks('wait');
    await page.until(`/Reading app.mjs/.test(document.querySelector('.b-page').innerText)`);
    // It goes on when the page is loaded again.
    await page.run(`B.data = null; loadPreview()`);
    await page.until(`/Reading app.mjs/.test(document.querySelector('.b-page').innerText)`);
    const { pid } = given().at(-1);
    await press('[data-b="halt-writing"]');
    await settled();
    assert.throws(() => process.kill(pid, 0));
    assert.match(await text(), /You stopped it/);
});

test('Claude Code can find out only how the app starts', async () => {
    writeFileSync(mode, 'work');
    none();
    await page.until(`!B.data.plan`);
    await page.run(`showView('app')`);
    await press('[data-b="write-start"]');
    assert.match(await dialog(), /Find out how the app starts[\s\S]*This uses your tokens/);
    await press('#dialog-actions .primary');
    await page.until(`B.data.plan && !B.data.writing && document.querySelector('.b-page [data-b="start"], #preview-app iframe')`);
    // The changed code has nothing to do with it, so it isn't sent.
    const { prompt } = given().at(-1);
    assert.match(prompt, /how the app in this repository is built and started[\s\S]*\$PORT/);
    assert.doesNotMatch(prompt, /12\.50/);
});

test('both versions can be used with no checks and no agent', async () => {
    const before = given().length;
    none();
    await page.run(`showView('checks')`);
    await page.until(`!B.data.plan && document.querySelector('.b-page [data-b="app"]')`);
    await press('.b-page [data-b="app"]');
    assert.match(await text(), /Use both versions yourself[\s\S]*uses no tokens/);
    await page.run(`(() => { const f = document.querySelector('[data-b-start]'); f.run.value = 'exec node app.mjs'; f.ready.value = 'api/ok'; f.requestSubmit(); })()`);
    // What was typed isn't asked about again.
    await page.until(`isUp() && document.querySelectorAll('#preview-app iframe').length === 2`, 'both versions', 60000);
    assert.equal(await dialog(), '');
    const now = await behavior();
    assert.deepEqual([now.plan.checks.length, now.plan.start.ready, now.results, pids().length], [0, '/api/ok', null, 2]);
    assert.equal(given().length, before);
    await page.run(`showView('checks')`);
    assert.ok(await page.run(`!!document.querySelector('.b-page [data-b="write"]')`));
});

test('writes the checks with what it needs to know, and runs none', async () => {
    const started = pids().length;
    await writeChecks('mistake');
    await page.until(`/5 checks ready/.test(document.querySelector('.b-page').innerText)`);
    const [first, second] = given().slice(-2), arg = (c, name) => c.args[c.args.indexOf(name) + 1];
    assert.equal(arg(first, '--tools'), 'Read,Grep,Glob,Write,Edit');
    assert.equal(arg(first, '--allowedTools'), 'Read,Grep,Glob,Edit(/.perspica/**)');
    assert.ok(first.args.includes('--restricted') && arg(first, '--permission-mode') === 'dontAsk');
    assert.match(first.prompt, /How the app starts is in the file already[\s\S]*Show dollars[\s\S]*12\.50/);
    // A mistake in the file is sent back once.
    assert.match(second.prompt, /"No way" needs one of/);
    assert.equal(pids().length, started);
    assert.match(await text(), /Running them uses no tokens/);
});

test('starting both does not agree to the commands in the checks', async () => {
    await page.run(`(store.set('preview-start-ok', null), showView('app'))`);
    await press('#preview-state [data-b="start"]');
    const asked = await page.until(`!document.getElementById('dialog').classList.contains('hidden')`).then(dialog);
    assert.match(asked, /exec node app\.mjs[\s\S]*The checks aren't run/);
    assert.doesNotMatch(asked, /echo hello/);
    await press('#dialog-actions .primary');
    await page.until(`B.data.step`);
    await page.until(`isUp() && !B.data.step`, 'both versions', 60000);
    assert.equal((await behavior()).results, null);
    await page.run(`showView('checks')`);
    await press('.b-page [data-b="run"]');
    await page.until(`!document.getElementById('dialog').classList.contains('hidden')`);
    assert.match(await dialog(), /echo hello/);
    await press('#dialog-actions button');
});
