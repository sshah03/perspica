// Drives headless Chrome over its debugging pipe, so the viewer's tests need only Node and Chrome.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const CHROME = [
    process.env.CHROME,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
].find(p => p && existsSync(p));

export async function openBrowser() {
    if (!CHROME) throw new Error('Chrome not found. Set CHROME to its path.');
    const profile = mkdtempSync(join(tmpdir(), 'perspica-chrome-'));
    const args = ['--headless=new', '--remote-debugging-pipe', `--user-data-dir=${profile}`, '--no-first-run', '--window-size=1300,800'];
    // GitHub's Linux runners don't allow Chrome's sandbox. The only page it opens is ours.
    if (process.env.CI) args.push('--no-sandbox');
    const chrome = spawn(CHROME, args, { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
    const waiting = new Map();
    const errors = [];
    const listeners = new Set();
    let id = 0, buffer = '';
    chrome.stdio[4].on('data', d => {
        buffer += d;
        const parts = buffer.split('\0');
        buffer = parts.pop();
        for (const m of parts.map(p => JSON.parse(p))) {
            if (m.id) {
                const { resolve, reject } = waiting.get(m.id);
                waiting.delete(m.id);
                m.error ? reject(new Error(m.error.message)) : resolve(m.result);
            } else {
                if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
                listeners.forEach(f => f(m));
            }
        }
    });
    let sessionId;
    /** Something that never comes shouldn't keep a test waiting forever, and it says what it was. */
    const soon = (promise, what) => {
        let timer;
        return Promise.race([promise, new Promise((_, no) => { timer = setTimeout(() => no(new Error(`Nothing came back for ${what}`)), 90000); })]).finally(() => clearTimeout(timer));
    };
    const send = (method, params = {}) => soon(ask(method, params), `${method} ${(params.expression || '').slice(0, 200)}`);
    const ask = (method, params) => new Promise((resolve, reject) => {
        waiting.set(++id, { resolve, reject });
        chrome.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
    });
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    ({ sessionId } = await send('Target.attachToTarget', { targetId, flatten: true }));
    await send('Page.enable');
    await send('Runtime.enable');

    /** Runs code in the page and returns its value. */
    const run = async (expression) => {
        const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
        if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
        return r.result.value;
    };
    /** Waits until an expression is true in the page. */
    const until = async (expression, what = expression, ms = 8000) => {
        for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 40))) {
            if (await run(expression).catch(() => false)) return;
        }
        throw new Error(`Timed out waiting for ${what}`);
    };
    const loaded = () => new Promise(resolve => {
        const f = m => { if (m.method === 'Page.loadEventFired') { listeners.delete(f); resolve(); } };
        listeners.add(f);
    });
    const open = async (method, params) => { const l = loaded(); await send(method, params); await soon(l, `the page to load after ${method}`); await until(`document.querySelector('.section, .section-note')`, 'the diff'); };
    return {
        errors, run, until,
        goto: url => open('Page.navigate', { url }),
        reload: () => open('Page.reload', {}),
        /** Clicks something that reloads the page. */
        click: async selector => {
            const l = loaded();
            await run(`document.querySelector(${JSON.stringify(selector)}).click()`);
            await l;
            await until(`document.querySelector('.section, .section-note')`, 'the diff');
        },
        key: async (key) => {
            await send('Input.dispatchKeyEvent', { type: 'keyDown', key, text: key.length === 1 ? key : undefined });
            await send('Input.dispatchKeyEvent', { type: 'keyUp', key });
        },
        /** A real click, on something in the page or in a frame that fills all of the element. */
        tap: async (selector, dx, dy) => {
            const [x, y] = await run(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return [r.left + (${dx} ?? r.width / 2), r.top + (${dy} ?? r.height / 2)]; })()`);
            for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
        },
        /** A picture of the page as base64 PNG, for looking at by hand. */
        shot: async () => (await send('Page.captureScreenshot')).data,
        close: async () => {
            const gone = new Promise(r => chrome.once('exit', r));
            send('Browser.close').catch(() => {});
            await gone;
            rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        },
    };
}
