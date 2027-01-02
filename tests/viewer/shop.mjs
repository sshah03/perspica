// A small shop that shows dollars instead of cents after a change, with perspica open on it.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { openBrowser } from './browser.mjs';

export const PERSPICA = resolve(process.env.PERSPICA || 'target/debug/perspica');
const app = (total, title) => `import { createServer } from 'node:http';
import { appendFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
appendFileSync(process.env.PIDS, process.pid + '\\n');
let notes = 0;
const app = { get: (path, answer) => { app[path] = answer; } };
const who = r => /sid=(\\w+)/.exec(r.headers.cookie || '')?.[1];
app.get("/api/total", () => ({ id: Math.random(), total: ${total} }));
app.get("/api/ok", () => ({ ok: true }));
app.get("/", () => '<body style="font:20px sans-serif"><h1>${title}</h1><button onclick="this.textContent=1+1">Add</button>');
createServer((q, r) => {
    if (q.url === '/login') { r.setHeader('Set-Cookie', 'sid=ada; HttpOnly'); r.end('{"data":{"token":"t1"}}'); return; }
    if (q.url === '/me') { r.setHeader('Content-Type', 'text/html'); r.end('<h1>' + (who(q) || 'Nobody') + '</h1><script>localStorage.n = +(localStorage.n || 0) + 1; document.body.append(" visit " + localStorage.n)</script>'); return; }
    // Signing in with a form. It only counts for the version it was done in.
    if (q.url === '/sign') { r.setHeader('Content-Type', 'text/html'); r.end('<!doctype html><form method="post" action="/sign-in"><input id="who"><button>Go on</button></form><script>document.cookie = "seen=yes"; document.forms[0].onsubmit = () => { if (who.value !== "ada" || !document.cookie.includes("seen=yes")) return false; }</script>'); return; }
    if (q.url === '/sign-in') { r.statusCode = 303; r.setHeader('Set-Cookie', 'own=' + process.env.PORT + '; HttpOnly; SameSite=Lax'); r.setHeader('Location', 'http://127.0.0.1:' + process.env.PORT + '/home'); r.end(); return; }
    if (q.url.startsWith('/home')) {
        const mine = (q.headers.cookie || '').includes('own=' + process.env.PORT);
        r.setHeader('Content-Type', 'text/html'); r.setHeader('X-Frame-Options', 'DENY'); r.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'");
        r.end('<!doctype html><h1>' + (mine ? 'Welcome' : 'Signed out') + '</h1><a href="/home?again">Again</a><p>${title}</p>'); return;
    }
    // Fields that only say something once a key, a list or a date is used the way a person does.
    if (q.url === '/fields') { r.setHeader('Content-Type', 'text/html'); r.end('<!doctype html><nav><a>Coffee</a></nav><main><a onclick="say(\\'picked main\\')">Coffee</a><input id="seek"><button id="menu" hidden>Menu</button><input id="old" value="was here"><input id="shut" disabled><select id="size"><option>Small</option><option value="l">Large</option></select><input id="day" type="date"><input id="far" type="range" min="10" max="50" step="5" value="20"><p id="said"></p></main><script>const say = m => { document.getElementById("said").append(m + ". "); }; seek.onkeyup = () => say("found " + seek.value); old.oninput = () => { if (!old.value) say("emptied"); }; size.onchange = () => say("size " + size.value); day.onchange = () => say("day " + day.value); far.onchange = () => say("far " + far.value); onkeydown = e => { if (e.ctrlKey && e.key === "z" && e.code === "KeyZ") say("undone"); if (e.key === "ArrowDown" && e.keyCode === 40) say("down"); }</script>'); return; }
    // Loads a part and a whole page into itself and runs their scripts, as jQuery does, then sends its cookie as a header.
    if (q.url === '/parts') { r.setHeader('Content-Type', 'text/html'); r.setHeader('Set-Cookie', 'token=t' + process.env.PORT); r.end('<!doctype html><main></main><p></p><script>(async () => { const [m, p] = document.querySelectorAll("main, p"); for (const at of ["/part", "/part?whole"]) { m.innerHTML = await (await fetch(at)).text(); for (const s of m.querySelectorAll("script")) { p.textContent += " script"; const n = document.createElement("script"); if (s.src) n.src = s.src; else n.textContent = s.textContent; await new Promise(ok => { n.onload = n.onerror = ok; document.head.append(n); if (!s.src) ok(); }); } } p.textContent += " " + await (await fetch("/known", { headers: { "x-token": document.cookie } })).text(); })();</script>'); return; }
    if (q.url.startsWith('/part')) { r.setHeader('Content-Type', 'text/html'); r.end((q.url.endsWith('whole') ? '<!doctype html><title>Whole</title>' : '') + '<b>A part</b>'); return; }
    if (q.url === '/known') { r.end((q.headers['x-token'] || '').includes('token=t' + process.env.PORT) ? 'Known' : 'Refused'); return; }
    // What a page keeps apart: a component with its own part, and a frame.
    if (q.url === '/apart') { r.setHeader('Content-Type', 'text/html'); r.end('<!doctype html><my-field></my-field><p id="out">Nothing yet</p><iframe src="/framed" style="margin:30px;border:5px solid;padding:60px 0 0 90px;width:300px;height:120px"></iframe><script>customElements.define("my-field", class extends HTMLElement { connectedCallback() { this.attachShadow({ mode: "open" }).innerHTML = "<style>b { color: teal }</style><b>${title} name</b><input><button>Keep</button>"; const [i, b] = this.shadowRoot.querySelectorAll("input, button"); b.onclick = () => out.textContent = "Kept " + i.value; } })</script>'); return; }
    if (q.url === '/framed') { r.setHeader('Content-Type', 'text/html'); r.end('<!doctype html><button>Inside</button><input><select><option>Small<option>Large</select><p></p><script>const [b, i, s, p] = document.querySelectorAll("button, input, select, p"); b.onclick = e => p.textContent = "In the frame " + i.value + " " + s.value + (e.view === window && e.clientX < 100)</script>'); return; }
    if (q.url === '/drawing.svg') { r.setHeader('Content-Type', 'image/svg+xml'); r.end('<?xml version="1.0"?><!-- An <svg > --><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100"><rect id="box" width="80" height="80" fill="teal"/><text x="90" y="50">Closed</text><script>document.getElementById("box").onclick = () => { document.querySelector("text").textContent = "Opened"; }</script></svg>'); return; }
    if (q.url === '/dot.gif') { r.setHeader('Content-Type', 'image/gif'); r.end(Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64')); return; }
    // Boxes with outlines that wobble, a bit differently every time. The second one is in the new version only.
    if (q.url.startsWith('/drawn')) {
        const at = () => (Math.random() * 7 - 3.5).toFixed(1), side = (x, y, dx, dy) => Array.from({ length: 21 }, (_, i) => (x + dx * i * 10 + +at()) + ',' + (y + dy * i * 10 + +at())).join(' ');
        const box = x => [[x, 60, 1, 0], [x, 260, 1, 0], [x, 60, 0, 1], [x + 200, 60, 0, 1]].map(s => '<polyline fill="none" stroke="black" stroke-width="3" points="' + side(...s) + '"/>').join('');
        r.setHeader('Content-Type', 'text/html'); r.end('<!doctype html><svg width="900" height="300">' + box(40) + (q.url === '/drawn-more' && typeof ${total} === 'string' ? '<circle cx="600" cy="160" r="60"/>' : '') + '</svg>'); return;
    }
    // A tip that's another one each time. The new version's begin with the same words, or it has the same one every time.
    if (q.url.startsWith('/tip')) {
        globalThis.tips = (globalThis.tips || 0) + 1;
        const word = Array.from({ length: 8 }, () => 'abcdefghij'[Math.floor(Math.random() * 10)]).join(''), now = typeof ${total} === 'string';
        r.setHeader('Content-Type', 'text/html'); r.end('<!doctype html><h1>Tips</h1><p style="width:600px;text-align:center">' + (!now ? word : q.url === '/tip-stays' ? 'There are no more tips today' : 'Hold down <b>' + ['Shift</b> when you click on a note to move it', 'Enter</b> when you click on a line to keep it'][globalThis.tips % 2]) + '</p>'); return;
    }
    if (q.url === '/early') { r.setHeader('Content-Type', 'text/html'); r.end('<!doctype html><div id="list"></div><p style="display:none">Kept hidden</p><select><option>One</option><option>In a list</option></select><div style="display:contents">Without a box</div><script>const data = ["Kept in a script", "Late beans"]; setTimeout(() => { list.textContent = data[1]; }, 1200);</script>'); return; }
    if (q.url === '/editor') { r.setHeader('Content-Type', 'text/html'); r.end('<!doctype html><div id="note" contenteditable>An old note.</div><p id="said">Nothing</p><script>note.oninput = () => { said.textContent = note.textContent === "A new one." ? "Only the new one" : "Both"; };</script><div id="more" contenteditable>ab</div><p id="now"></p><script>more.oninput = () => { now.textContent = "Now " + more.innerText.split(String.fromCharCode(10)).filter(Boolean).join("/"); };</script>'); return; }
    if (q.url === '/evening') { r.setHeader('Content-Type', 'text/html'); r.end('<!doctype html><p id="is"></p><script>document.getElementById("is").textContent = matchMedia("(prefers-color-scheme: dark)").matches ? "It is dark" : "It is light";</script>'); return; }
    // Like a map, this puts itself back when it's scrolled.
    if (q.url === '/map') { r.setHeader('Content-Type', 'text/html'); r.end('<!doctype html><div id="map" style="height:500px;overflow:hidden;position:relative"><div style="height:1500px"></div><button style="position:absolute;top:400px;left:20px">Farm</button></div><p id="said">Nothing</p><script>map.onscroll = () => { map.scrollTop = 0; }; map.onclick = e => { said.textContent = e.target.tagName === "BUTTON" ? "Found it" : "Missed it"; };</script>'); return; }
    if (q.url === '/slider') { r.setHeader('Content-Type', 'text/html'); r.end('<!doctype html><canvas id="at" width="200" height="40" style="border:1px solid"></canvas><p id="said">Nothing</p><script>at.onmousedown = () => { said.textContent += " twice"; }; at.onpointerdown = e => { e.preventDefault(); at.setPointerCapture(e.pointerId); said.textContent = "Held"; }; onfocus = () => { if (said.textContent === "Held") said.textContent = "Dropped"; }; at.onpointerup = e => { at.releasePointerCapture(e.pointerId); said.textContent += " and let go"; };</script>'); return; }
    if (q.url === '/cells') { r.setHeader('Content-Type', 'text/html'); r.end('<!doctype html><style>i { display: inline-block; width: 60px }</style><p>In all</p><div><i>7</i><i>48</i></div><p>Every <b>w</b><b>ord</b></p>'); return; }
    // An editor whose field holds one of its lines. It selects all of them a moment after that whole line is selected.
    if (q.url === '/lines') { r.setHeader('Content-Type', 'text/html'); r.end('<!doctype html><textarea id="line">one</textarea><p id="said"></p><script>let lines = ["one", "two"], all = false; line.onselect = () => setTimeout(() => { all = true; }, 20); line.oninput = () => { if (all) lines = [""]; all = false; lines[0] = line.value; said.textContent = "It says " + lines.join("/") + "."; };</script>'); return; }
    // A file named after the time it was saved, and a date from long ago.
    if (q.url === '/stamped') { r.setHeader('Content-Type', 'text/html'); r.end('<!doctype html><p>Saved menu-' + new Date().toISOString().slice(0, 19).replace('T', '-').replaceAll(':', '') + '.png</p><p>Written 2020-11-09 10:00</p><p>Made in <b>' + Math.floor(Math.random() * 3) + '</b> ms for <b>2</b> people</p>'); return; }
    // What a page may do, which is less in a frame unless it's allowed there.
    if (q.url === '/may') { r.setHeader('Content-Type', 'text/html'); r.end('<!doctype html><p></p><script>document.querySelector("p").textContent = ["autoplay", "clipboard-write", "fullscreen"].every(f => document.featurePolicy.allowsFeature(f)) ? "May do it all" : "May not"</script>'); return; }
    if (q.url === '/keys') { r.setHeader('Content-Type', 'text/html'); r.end('<!doctype html><button>First</button><div id="shop" tabindex="0">Shop</div><p></p><script>shop.onkeypress = e => { document.querySelector("p").textContent = "Opened with " + e.code; }</script><footer>Page: <b>' + (Math.random() * 300 | 0) + 'ms</b> Template: <b>' + (Math.random() * 30 | 0) + 'ms</b></footer>'); return; }
    if (q.url === '/strict') { r.setHeader('Content-Type', 'text/html'); r.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'"); r.end('<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src &#39;none&#39;"><a href="/api/ok">Go on</a>'); return; }
    // Some apps don't run inside a page of their own.
    if (q.url === '/not-in-itself') { r.setHeader('Content-Type', 'text/html'); r.end('<!doctype html><h1></h1><script>document.querySelector("h1").textContent = self !== top && document.referrer.startsWith(location.origin) ? "Not in itself" : "Welcome"</script>'); return; }
    // Made on the server the way Next does it, and its scripts only listen after a while.
    if (q.url === '/asleep') { r.setHeader('Content-Type', 'text/html'); r.end('<!doctype html><button>Wake</button><p></p><script>self.__next_f = []; const [b, p] = document.querySelectorAll("button, p"); setTimeout(() => { b.__reactProps$x = {}; b.onclick = () => p.textContent = "Awake" }, 1500)</script>'); return; }
    // It never stops moving, and never looks the same twice.
    if (q.url === '/moving') { r.setHeader('Content-Type', 'text/html'); r.end('<!doctype html><h1>${title}</h1><div style="position:relative;width:300px;height:80px"><i id="m" style="position:absolute;width:30px;height:30px;background:red"></i></div><script>(function go() { m.style.left = 135 + 135 * Math.sin(performance.now() / 150 + performance.timeOrigin) + "px"; requestAnimationFrame(go); })()</script>'); return; }
    if (q.url === '/ball') { r.setHeader('Content-Type', 'text/html'); r.end('<!doctype html><i id="m" style="position:absolute;top:40px;width:30px;height:30px;background:red"></i><script>(function go() { m.style.left = 135 + 135 * Math.sin(performance.now() / 150 + performance.timeOrigin) + "px"; requestAnimationFrame(go); })()</script>'); return; }
    // Moves in both versions, and in one more place in the new one.
    if (q.url === '/balls') { r.setHeader('Content-Type', 'text/html'); r.end('<!doctype html><i style="top:40px"></i>' + ('${title}' === 'Shop' ? '' : '<i style="top:400px"></i>') + '<style>i { position: absolute; width: 30px; height: 30px; background: red }</style><script>(function go() { for (const m of document.querySelectorAll("i")) m.style.left = 135 + 135 * Math.sin(performance.now() / 150 + performance.timeOrigin) + "px"; requestAnimationFrame(go); })()</script>'); return; }
    // Goes wrong the same way everywhere, in the new version only.
    if (q.url.startsWith('/wrong')) { r.setHeader('Content-Type', 'text/html'); r.end('<!doctype html><p>' + q.url + '</p><script>if ("${title}" !== "Shop") setTimeout(() => { throw new Error("The basket is missing") })</script>'); return; }
    // The list comes first and its numbers a moment later, as in many apps.
    if (q.url === '/breaks') { r.setHeader('Content-Type', 'text/html'); r.end('<!doctype html><p>Tea</p><script>menu.textContent = "Green"</script>'); return; }
    if (q.url === '/late') { r.setHeader('Content-Type', 'text/html'); r.end('<ul><li>One <b>0</b></li><li>Two <b>0</b><i>of 9</i></li></ul><script>setTimeout(() => document.querySelectorAll("b").forEach((b, i) => b.textContent = 7 + i), 500)</script>'); return; }
    // Notes are kept for as long as the app runs.
    if (q.url === '/notes') { if (q.method === 'POST') notes++; r.setHeader('Content-Type', 'text/html'); r.end('<!doctype html><h1>${title} notes</h1><p id="n">' + notes + ' saved</p><button onclick="fetch(\\'/notes\\', { method: \\'POST\\' }).then(() => location.reload())" style="font:20px sans-serif">Add note</button>'); return; }
    // A menu that closes when it loses the keyboard.
    if (q.url === '/menu') { r.setHeader('Content-Type', 'text/html'); r.end('<!doctype html><button id="open" onfocus="menu.hidden = false" onblur="menu.hidden = true">Open</button><p id="menu" hidden><i id="pick" onmousedown="event.preventDefault()" onclick="said.textContent = 1 + 1 + \\' picked\\'">Pick</i></p><p id="said"></p>'); return; }
    if (q.url === '/counts-itself') { r.setHeader('Content-Type', 'text/html'); r.end('<!doctype html><p id="n"></p><script>setTimeout(() => fetch("/api/ok", { method: "POST" }).then(() => n.textContent = "1 saved"), 300)</script>'); return; }
    // An app with shared memory, which browsers only give to pages that are kept apart from other sites.
    if (q.url === '/memory') { r.setHeader('Content-Type', 'text/html'); r.setHeader('Cross-Origin-Opener-Policy', 'same-origin'); r.setHeader('Cross-Origin-Embedder-Policy', 'require-corp'); r.end('<!doctype html><h1></h1><script>document.querySelector("h1").textContent = window.SharedArrayBuffer ? "It works" : "Fatal error"</script>'); return; }
    // Answers before it's ready, and says so.
    if (q.url === '/soon') { r.statusCode = process.uptime() < 1.5 ? 503 : 200; r.end(r.statusCode === 200 ? 'Open' : 'Not open yet'); return; }
    if (q.url === '/token') { r.end(q.headers.authorization || 'none'); return; }
    const a = app[q.url]?.(); r.statusCode = a ? 200 : 404; r.setHeader('Content-Type', typeof a === 'string' ? 'text/html' : 'application/json'); r.end(typeof a === 'string' ? a : JSON.stringify(a ?? {})); })
    .on('upgrade', (q, s) => { s.write('HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: ' + createHash('sha1').update(q.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64') + '\\r\\n\\r\\n'); s.write(Buffer.from([0x81, 2, 104, 105])); })
    .listen(process.env.PORT, '127.0.0.1');
`;
export const plan = {
    setup: ['echo built > built.txt'],
    share: ['.env'],
    start: { run: 'exec node app.mjs', ready: '/api/ok' },
    checks: [
        { title: 'Get the total', about: 'One coffee is in the cart. The total should be in cents.', expect: 'same', request: { path: '/api/total' } },
        { title: 'Still up', expect: 'same', request: { path: '/api/ok' } },
        { title: 'Press Add', expect: 'change', page: '/', size: [600, 300], steps: [{ click: 'button:has-text("add")' }] },
        { title: 'Say hello', expect: 'change', command: 'echo hello' },
        { title: 'Read the files', command: 'cat built.txt .env; cat note.txt || true; echo changed > .env' },
    ],
};

export async function openShop(port, { env = {} } = {}) {
    const repo = join(mkdtempSync(join(tmpdir(), 'perspica-preview-')), 'repo');
    const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: repo });
    const write = (path, text) => { mkdirSync(join(repo, path, '..'), { recursive: true }); writeFileSync(join(repo, path), text); };
    mkdirSync(repo);
    git('init', '-q', '-b', 'main');
    write('app.mjs', app('1250', 'Shop'));
    write('.gitignore', '.env\n');
    const lib = join(repo, '../lib');
    execFileSync('git', ['init', '-q', '-b', 'main', lib]);
    writeFileSync(join(lib, 'lib.txt'), 'from the submodule\n');
    for (const args of [['add', '.'], ['commit', '-qm', 'Lib']]) git('-C', lib, ...args);
    git('-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', lib, 'lib');
    git('add', '.');
    git('commit', '-qm', 'Start');
    git('checkout', '-qb', 'work');
    write('app.mjs', app('"12.50"', 'The shop'));
    git('commit', '-qam', 'Show dollars');
    write('.env', 'secret\n');
    write('note.txt', 'not committed\n');
    const server = spawn(PERSPICA, ['--branch', 'main', '--web', '--no-open', '--no-sessions', '--port', String(port)], {
        cwd: repo, stdio: ['ignore', 'ignore', 'pipe'],
        env: { ...process.env, XDG_CACHE_HOME: join(repo, '../cache'), PIDS: join(repo, '../pids'), ANTHROPIC_API_KEY: '', OPENAI_API_KEY: '', OLLAMA_HOST: '127.0.0.1:9', ...env },
    });
    const url = await new Promise((ok, fail) => {
        let text = '';
        server.stderr.on('data', d => { text += d; const m = text.match(/Serving (\S+)/); if (m) ok(m[1]); });
        server.once('exit', () => fail(new Error(`perspica stopped: ${text}`)));
    });
    const page = await openBrowser();
    await page.goto(url + '/#area=preview');
    const behavior = async () => (await fetch(url + '/api/preview')).json();
    return {
        repo, server, url, page, git, write, behavior,
        run: id => fetch(url + '/api/preview/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ plan: id }) }),
        // Every app that was started writes down its process id.
        pids: () => existsSync(join(repo, '../pids')) ? readFileSync(join(repo, '../pids'), 'utf8').trim().split('\n').map(Number) : [],
        text: () => page.run(`document.querySelector('.b-page').innerText`),
        press: selector => page.until(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); e?.click(); return !!e; })()`, selector),
        close: async () => {
            await page.close();
            if (server.exitCode === null) {
                const gone = new Promise(r => server.once('exit', r));
                server.kill('SIGINT');
                await gone;
            }
            rmSync(join(repo, '..'), { recursive: true, force: true });
        },
    };
}
