// The Preview tab: what the code did before the change and what it does now.
// The server runs both versions (preview.rs). This compares what came out and shows it. How it's
// compared depends on what it is (JSON, text or a picture), not on whether an API, a page or a command
// made it, so a new way to run something needs nothing here.

const B = {
    data: null,       // what the server has: the plan, the results, whether both versions are up
    items: [],        // the results, compared
    view: 'checks',   // 'checks' | 'api' | 'app'
    scroll: {},       // where each view was left
    page: null,       // the page open in both versions
    who: '',          // who is signed in there, from the plan's logins
    window: String(Math.random()), nth: 0, // which window this is, and how many pages it asked to open
    width: 0,         // how wide the pages in it are, or 0 to fill the room there is
    urls: null,       // what its two frames have open
    opening: false,   // both versions are being got ready for it
    heard: new WeakSet(), // the frames with a page that answers
    turn: 0,          // goes up whenever both are stopped or started, so a late answer from before is told apart
    states: [],       // what each frame said it's doing
    asks: [],         // the frames waiting for their turn to take the steps
    missed: 0,        // how often in a row perspica itself didn't answer
    folded: { list: { same: true }, page: { same: true } }, // the groups that are folded, in the list and on the page
    show: 'both',     // which versions the App view has open: 'both' | 'before' | 'after'
    form: null,       // the request being edited, as typed: {method, path, headers, body}
    reply: null,      // what the two versions answered to it
    error: null,
    pick: {},         // how each picture is shown: 'part' | 'whole'
    open: {},         // cards opened or folded by hand
    at: null,         // the check the keys act on
    copied: false,    // the prompt was copied, and its file isn't there yet
    writeError: null, // why Claude Code didn't get the checks written
    starting: null,   // how the app starts, as typed: {setup, run, ready}
    editing: false,   // that's being changed
    onlyStart: false, // the last run was only to start both versions
    trying: null,     // the check open in the App or API view, by its title
    took: false,      // its steps were taken for you
    asking: null,     // the check whose request was filled in
    answer: 'diff',   // what the API view shows of an answer: 'diff' | 'before' | 'after'
};

// --- Comparing ---

/** Edit script between two lists of lines: [' ' | '-' | '+', line] in order. */
function lineDiff(a, b, json) {
    // A line of JSON gets a comma when another one follows. That isn't a change to it.
    if (json) {
        const bare = l => l.replace(/,$/, '');
        const d = lineDiff(a.map(bare), b.map(bare));
        let i = 0, j = 0;
        return d.map(([k]) => { const l = k === '-' ? a[i] : b[j]; if (k !== '+') i++; if (k !== '-') j++; return [k, l]; });
    }
    let s = 0, e = 0;
    while (s < a.length && s < b.length && a[s] === b[s]) s++;
    while (e < a.length - s && e < b.length - s && a[a.length - 1 - e] === b[b.length - 1 - e]) e++;
    const x = a.slice(s, a.length - e), y = b.slice(s, b.length - e), mid = [];
    if (x.length * y.length > 4e6) mid.push(...x.map(l => ['-', l]), ...y.map(l => ['+', l]));
    else {
        const w = y.length + 1, t = new Uint32Array((x.length + 1) * w);
        for (let i = x.length - 1; i >= 0; i--) for (let j = y.length - 1; j >= 0; j--) t[i * w + j] = x[i] === y[j] ? t[(i + 1) * w + j + 1] + 1 : Math.max(t[(i + 1) * w + j], t[i * w + j + 1]);
        let i = 0, j = 0;
        while (i < x.length || j < y.length) {
            if (i < x.length && j < y.length && x[i] === y[j]) { mid.push([' ', x[i]]); i++; j++; }
            else if (i < x.length && (j >= y.length || t[(i + 1) * w + j] >= t[i * w + j + 1])) mid.push(['-', x[i++]]);
            else mid.push(['+', y[j++]]);
        }
    }
    return [...a.slice(0, s).map(l => [' ', l]), ...mid, ...a.slice(a.length - e).map(l => [' ', l])];
}

const VARIES = '\u2039varies\u203a';
/** How long ago something was, which is more each time a page is opened. */
const AGE = /^(just )?now$|\b((less than|about) )?(an?|a few|\d+) ?(s|m|secs?|mins?|seconds?|minutes?|moments?)\.? ago\b/gi;

/** Lines from a later run, where what was 4 hours ago is 5 hours ago now and nothing else is different. */
function anHourLater(lines, first) {
    const plainly = l => l.replace(/\b(hour|day)s( ago)\b/g, '$1$2'), had = new Map(first.map(l => [plainly(l), l]));
    return lines.map(l => {
        const back = l.replace(/\b(\d+)(?= ?(?:h|hrs?|hours?|d|days?) ago\b)/g, n => n - 1);
        return back !== l && !had.has(plainly(l)) && had.get(plainly(back)) || l;
    });
}

/** Takes lines from a later run of a page, and gives a time that was written during these runs as it was the first time. */
function asTimed(before, others, first) {
    const clocks = others.map(o => o.clock).filter(Boolean);
    if (!before.clock || !clocks.length) return ls => ls;
    const from = before.clock[0], most = Math.max(...clocks.map(c => (c[0] - from + 1440) % 1440));
    // Another run may come after the last one that has its time.
    const during = (h, m) => before.clock.some(c => (h * 60 + +m - (c - 3) + 2880) % 720 <= most + 13);
    const key = l => l.replace(/(?<![\d:.])(\d{1,2}):([0-5]\d)(:[0-5]\d)?(?![\d:])( ?[ap]\.?m\.?)?/gi, (t, h, m) => during(h, m) ? VARIES : t);
    const had = new Map(first.map(l => [key(l), l]));
    return ls => ls.map(l => first.includes(l) || key(l) === l ? l : had.get(key(l)) ?? l);
}

/** Takes lines from a later run, and gives something that was done in a few ms the time it took at first. Whether that
    was 0 ms or 1 comes from luck, also when it was the same twice. */
function asQuick(first) {
    const key = l => l.replace(/\b(in|took)( about)? \d+(\.\d+)?(?= ?(ms|\u00b5s)\b)/gi, t => parseFloat(t.match(/[\d.]+$/)[0]) < 20 ? VARIES : t), had = new Map(first.map(l => [key(l), l]));
    return ls => ls.map(l => first.includes(l) || key(l) === l ? l : had.get(key(l)) ?? l);
}

const UPTIME = /(\w*up_?time\w*"?(?:\s*[:=]\s*|\s)"?)(\d+(?:\.\d+)?)(?![\d.]|\s*%)/gi;

/** An answer from a later run, where an app that ran for 9 seconds then has run for 16 now. Longer than checks take,
    or another unit, is still a difference. */
function upSince(o, first) {
    if (o.kind === 'page' || o.error || first.error || !o.text) return o;
    const had = [...first.text.matchAll(UPTIME)], near = (a, b) => Math.abs(a - b) <= (Math.min(a, b) > 1000 ? 120000 : 120);
    let i = 0;
    return { ...o, text: o.text.replace(UPTIME, (all, name, n) => { const was = had[i++]; return was?.[1] === name && near(+was[2], +n) ? name + was[2] : all; }) };
}

// How long something took, and the name of a commit, a token or another sum. When one of these isn't the same twice, the
// next one isn't either, whichever part of it happened to match.
const PASSING = [l => l.replace(/\b\d+(\.\d+)?(?= ?(ms|\u00b5s|s|secs?|seconds?)\b)/g, VARIES), l => l.replace(/\b(?=[a-f]*\d)(?=\d*[a-f])[0-9a-f]{7,64}\b|(?<![\w.-])(?=[\w.-]*\d)(?=[\w.-]*[a-z])[\w.-]{16,}(?![\w.-])/gi, VARIES),
    // A line that's only a clock.
    l => l.replace(/^\W*\d{1,2}:\d\d:\d\d([.,]\d+)?( ?[ap]\.?m\.?)?\W*$/i, VARIES)];

/** What differs between two runs of the same code: each such line's fixed start and end, or how it reads without
    what passes. */
function noiseOf(a, b) {
    const out = [], d = lineDiff(a, b), always = new Set(a.filter(l => b.includes(l)));
    // Taking 3 ms and then none isn't different from the 0 ms that something else took both times.
    for (let i = 0; i < d.length;) {
        if (d[i][0] === ' ') { i++; continue; }
        const gone = [], come = [];
        for (; i < d.length && d[i][0] !== ' '; i++) (d[i][0] === '-' ? gone : come).push(d[i][1]);
        if (gone.length !== come.length) continue;
        gone.forEach((l, k) => {
            const m = come[k], word = /[\w.:+-]/, of = PASSING.find(f => f(l) === f(m));
            if (of) { always.delete(l); always.delete(m); out.push({ of, as: of(l), always, size: of === PASSING[1] ? l.length : 0 }); return; }
            let p = 0, q = 0;
            while (p < l.length && l[p] === m[p]) p++;
            while (q < l.length - p && q < m.length - p && l[l.length - 1 - q] === m[m.length - 1 - q]) q++;
            // The whole word varies, even when its first letters happened to match.
            // A name in front of it, like `id:`, doesn't.
            while (p > 0 && word.test(l[p - 1]) && !/(^|[\s{,"'])[A-Za-z_-]{2,}:$/.test(l.slice(0, p))) p--;
            while (q > 0 && word.test(l[l.length - q])) q--;
            if (p + q >= 3) out.push([l.slice(0, p), l.slice(l.length - q)]);
        });
    }
    return out;
}

/** The same outputs without the lines that changed while each page was being watched, like a progress bar. They have to
    have the same words every time, since something else can be wrong in a line that moves. */
function withoutTicking(outs) {
    if (!outs.every(o => o.earlier)) return outs;
    const words = l => (l.match(/\p{L}+/gu) || []).join(' ');
    const ticks = outs.map(o => {
        const then = linesOf({ ...o, text: o.earlier }), now = linesOf(o);
        return new Map(then.length !== now.length ? [] : now.flatMap((l, i) => l !== then[i] && words(l) === words(then[i]) ? [[l, `${words(l)} ${VARIES}`.trim()]] : []));
    });
    const always = l => ticks.every(t => [...t.values()].includes(l));
    return outs.map((o, i) => ({ ...o, text: linesOf(o).map(l => always(ticks[i].get(l)) ? ticks[i].get(l) : l).join('\n') }));
}

/** What's the same in every run of the new version and varied in the old one. Numbers don't count. Null if there's
    nothing like that. */
function settledLines(olds, news) {
    const bare = l => l.replace(/\d/g, ''), sets = outs => outs.map(o => new Set(linesOf(o).map(bare))), [were, are] = [sets(olds), sets(news)];
    const always = (all, l) => all.every(s => s.has(bare(l))), now = l => bare(l).trim() && always(are, l) && !always(were, l), vary = (o, all) => linesOf(o).filter(l => !always(all, l)).length;
    if (vary(news[0], are) >= vary(olds[0], were)) return null;
    const lines = lineDiff(linesOf(olds[0]), linesOf(news[0])).flatMap(([k, l]) => k === '+' ? [[now(l) ? '+' : ' ', l]] : k === '-' ? always(were, l) ? [] : [['-', l]] : [[k, l]]);
    return lines.some(l => l[0] === '+') ? lines : null;
}

function settle(lines, noise) {
    return lines.map(l => {
        const n = noise.find(n => n.of ? !n.always.has(l) && (!n.size || l.length === n.size) && n.of(l) === n.as : l.length >= n[0].length + n[1].length && l.startsWith(n[0]) && l.endsWith(n[1]));
        return !n ? l : n.of ? n.as : n[0] + VARIES + n[1];
    });
}

const sorted = v => Array.isArray(v) ? v.map(sorted) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, sorted(v[k])])) : v;

/** Puts lists that come in any order in the same one, so what's new in them stands out. Those are the lists that hold
    the same twice in the old version, in another order. Takes both of its answers and the new one's. */
function oneOrder([a, c, b]) {
    if (!a || !c || typeof a !== 'object') return [a, c, b];
    if (Array.isArray(a)) {
        if (!Array.isArray(c)) return [a, c, b];
        const has = Array.isArray(b);
        const text = v => JSON.stringify(sorted(v)), by = l => [...l].sort((x, y) => text(x) < text(y) ? -1 : text(x) > text(y) ? 1 : 0);
        if (text(a) !== text(c) && text(by(a)) === text(by(c))) return [by(a), by(c), has ? by(b) : b];
        if (!has || a.length !== c.length || a.length !== b.length) return [a, c, b];
        const of = a.map((v, i) => oneOrder([v, c[i], b[i]]));
        return [0, 1, 2].map(k => of.map(o => o[k]));
    }
    // The new version may have refused, and then only the old one has the list.
    const plain = v => v && typeof v === 'object' && !Array.isArray(v), out = [a, c, b].map(v => plain(v) ? { ...v } : v);
    for (const k of Object.keys(a)) if (k in c) oneOrder([a[k], c[k], plain(b) ? b[k] : undefined]).forEach((v, i) => { if (plain(out[i]) && k in out[i]) out[i][k] = v; });
    return out;
}

const CODES = /\x1b\[[0-9;]*[A-Za-z]/g, plain = s => s.replace(CODES, '');

/** Lines of a command's output that only differ in their colors or in other codes for the terminal, which are left
    out everywhere else. They're written like they are in a shell. */
function codeChanges(before, again, after) {
    const codes = o => (o.text.match(CODES) || []).join('');
    if (before.kind === 'page' || codes(before) !== codes(again) || codes(before) === codes(after)) return [];
    const [a, b] = [before, after].map(o => o.text.split('\n'));
    return a.length !== b.length ? [] : a.flatMap((l, i) => codes({ text: l }) === codes({ text: b[i] }) ? [] : [['-', l], ['+', b[i]]].map(([s, t]) => [s, t.replaceAll('\x1b', '\\e')]));
}

/** An output as lines. JSON is laid out the same way first, so spacing and key order don't count. */
function linesOf(o) {
    if (o.error) return [];
    const to = o.headers?.location;
    if (to) return [`location: ${to}`, ...linesOf({ ...o, headers: null })];
    if (o.kind === 'json') { try { return JSON.stringify(sorted(JSON.parse(o.text)), null, 2).split('\n'); } catch { /* shown as text */ } }
    const t = plain(o.text).replace(/\s+$/, '');
    // Space on a page is for the picture to show.
    if (o.kind === 'page') return t.split('\n').map(l => l.replace(/\s+/g, ' ').trim().replace(AGE, VARIES)).filter(Boolean);
    return t ? t.split('\n') : [];
}

// These follow from the rest of the answer, or say when and by what it was sent.
const FOLLOWS = /^(date|age|expires|etag|last-modified|content-length|content-type|content-encoding|transfer-encoding|connection|keep-alive|location|server|server-timing|x-(request|trace|correlation)-id|x-runtime|x-response-time)$/;

// How long until someone can ask again, or when that is.
const RESET = /^(x-)?rate-?limit-reset(-after)?$/;

/** The headers that came, went or say something else, as [name, before, after]. */
function headerChanges(before, again, after) {
    // A cookie is another one every time, and what it allows isn't.
    const read = o => new Map(Object.entries(o.headers || {}).filter(([k]) => !FOLLOWS.test(k)).map(([k, v]) => [k, k === 'set-cookie' ? v.replace(/;\s*expires=[^;]*?(GMT|(?=;|$))/gi, '').replace(/(^|, )([^=;,\s]+)=[^;,]*/g, '$1$2=\u2026') : v]));
    const [a, c, b] = [before, again, after].map(read);
    return [...new Set([...a.keys(), ...b.keys()])].filter(k => a.get(k) === c.get(k) && a.get(k) !== b.get(k) && !(RESET.test(k) && a.has(k) && b.has(k))).map(k => [k, a.get(k), b.get(k)]);
}

/** The names of JSON fields that came, went or have another value, by where they are. */
function fieldChanges(before, after, noisy) {
    const flat = (v, path = '', out = new Map()) => {
        if (v && typeof v === 'object' && Object.keys(v).length) for (const [k, x] of Object.entries(v)) flat(x, Array.isArray(v) ? `${path}[]` : path ? `${path}.${k}` : k, out);
        else out.set(path, [...(out.get(path) || []), JSON.stringify(v)]);
        return out;
    };
    const [a, c, b] = [before, noisy, after].map(o => flat(JSON.parse(o.text)));
    const same = (x, y) => JSON.stringify(x) === JSON.stringify(y), varies = k => a.has(k) && c.has(k) && !same(a.get(k), c.get(k));
    return {
        added: [...b.keys()].filter(k => !a.has(k)), removed: [...a.keys()].filter(k => !b.has(k)),
        changed: [...a.keys()].filter(k => b.has(k) && !varies(k) && !same(a.get(k), b.get(k))),
        value: k => [a.get(k), b.get(k)].map(v => !v ? '' : v.length === 1 ? v[0] : `${v.length} values`),
    };
}

const picture = src => new Promise((ok, no) => { const i = new Image(); i.onload = () => ok(i); i.onerror = no; i.src = 'data:image/png;base64,' + src; });

/** Boxes around the cells that are set, as one when there are at most `gap` cells between them. */
function zonesOf(set, cols, rows, gap) {
    const out = [], seen = new Uint8Array(set.length);
    for (let i = 0; i < set.length; i++) {
        if (!set[i] || seen[i]) continue;
        const b = [cols, rows, 0, 0], todo = [i];
        seen[i] = 1;
        while (todo.length) {
            const n = todo.pop(), x = n % cols, y = Math.floor(n / cols);
            b[0] = Math.min(b[0], x); b[1] = Math.min(b[1], y); b[2] = Math.max(b[2], x); b[3] = Math.max(b[3], y);
            for (let r = Math.max(0, y - gap); r <= Math.min(rows - 1, y + gap); r++) for (let c = Math.max(0, x - gap); c <= Math.min(cols - 1, x + gap); c++) { const m = r * cols + c; if (set[m] && !seen[m]) { seen[m] = 1; todo.push(m); } }
        }
        out.push(b);
    }
    return out;
}

/** The colors in one cell of the old picture and then the new one. */
function cellLook(was, now, w, h, CELL, c) {
    const cols = Math.ceil(w / CELL), out = [];
    for (const p of [was, now]) for (let y = Math.floor(c / cols) * CELL, Y = Math.min(h, y + CELL); y < Y; y++) for (let x = c % cols * CELL, X = Math.min(w, x + CELL); x < X; x++) { const k = (y * w + x) * 4; out.push(p[k], p[k + 1], p[k + 2]); }
    return out;
}

/** Whether a cell shows the change another one does in other colors, like behind a dialog or on a link that's off.
    One and the same way of going from color to color has to explain the old picture, the new one and what's between. */
function sameInOtherColors(one, other) {
    if (one.length !== other.length) return false;
    const n = one.length / 3, half = one.length / 2;
    let left = 0, spread = 0, off = 0, all = 0;
    for (let p = 0; p < 3; p++) {
        let a = 0, b = 0, aa = 0, ab = 0, bb = 0;
        for (let i = p; i < one.length; i += 3) { const x = other[i], y = one[i]; a += x; b += y; aa += x * x; ab += x * y; bb += y * y; }
        const vx = aa - a * a / n, vy = bb - b * b / n, by = vx ? (ab - a * b / n) / vx : 0;
        left += vy - by * by * vx; spread += vy;
        for (let i = p; i < half; i += 3) { const d = one[i + half] - one[i]; off += (d - by * (other[i + half] - other[i])) ** 2; all += d * d; }
    }
    return left <= Math.max(spread * .05, n * 9) && off <= Math.max(all * .1, n * 4);
}

/** How the changes many pages have look, for finding them on a page that shows them in other colors. */
async function looksOf(patch, items, checks) {
    const CELL = 12, by = new Map(), out = new Map();
    for (const key of patch) { const i = items.findIndex(it => it.pic?.cells.has(key)); by.set(i, [...(by.get(i) || []), key]); }
    for (const [i, keys] of by) {
        const { before, after } = checks[i], imgs = await Promise.all([before.image, after.image].map(picture)), [w, h] = items[i].pic.size;
        const [was, now] = imgs.map(m => { const c = new OffscreenCanvas(w, h).getContext('2d', { willReadFrequently: true }); c.drawImage(m, 0, 0); return c.getImageData(0, 0, w, h).data; });
        for (const key of keys) { const [cols, c] = key.split(' '), at = `${cols} ${c}`; out.set(at, [...(out.get(at) || []), cellLook(was, now, w, h, CELL, +c)]); }
    }
    return out;
}

/** The cells that show a change other pages have too, and the ones where things only moved because of it, up or down or along the same
    lines. */
function sharedCells(was, now, w, h, CELL, cells, { cells: shared, looks }) {
    const cols = Math.ceil(w / CELL), of = (x, y) => Math.floor(y / CELL) * cols + Math.floor(x / CELL), out = new Set([...cells.keys()].filter(c => shared.has(cells.get(c)) || looks?.get(`${cols} ${c}`)?.some(l => sameInOtherColors(cellLook(was, now, w, h, CELL, c), l)))), rest = [...cells.keys()].filter(c => !out.has(c));
    if (!out.size || !rest.length) return out;
    const same = (p, x, y, q, u, v) => { const k = (y * w + x) * 4, l = (v * w + u) * 4; return Math.abs(p[k] - q[l]) + Math.abs(p[k + 1] - q[l + 1]) + Math.abs(p[k + 2] - q[l + 2]) <= 24; };
    const each = function* (c) { for (let y = Math.floor(c / cols) * CELL, Y = Math.min(h, y + CELL); y < Y; y++) for (let x = c % cols * CELL, X = Math.min(w, x + CELL); x < X; x++) yield [x, y]; };
    const beside = new Set([...out].flatMap(c => [-1, 0, 1].map(d => Math.floor(c / cols) + d))), on = (x, y) => x >= 0 && y >= 0 && x < w && y < h;
    // Everything in a cell has to have come from there, and what was in it has to be there now, unless the change covers it.
    // Along a line things can move by half a pixel, and then a color is somewhere between the ones beside it.
    const between = (p, x, y, q, u) => { const k = (y * w + x) * 4; for (let i = 0; i < 3; i++) { const near = [u - 1, u, u + 1].filter(v => on(v, y)).map(v => q[(y * w + v) * 4 + i]); if (p[k + i] < Math.min(...near) - 20 || p[k + i] > Math.max(...near) + 20) return false; } return true; };
    const moved = new Set();
    for (const [ix, iy, all] of [[0, 1, rest], [1, 0, rest.filter(c => beside.has(Math.floor(c / cols)))]]) {
        const these = all.filter(c => !moved.has(c)), inside = (x, y) => on(x, y) ? out.has(of(x, y)) : !ix;
        // How far most of it moved.
        const few = Math.ceil(these.length / 300), some = these.filter((_, i) => i % few === 0).flatMap(c => [...each(c)].filter(([x, y]) => !same(was, x, y, now, x, y))), step = Math.ceil(some.length / 2000);
        let by = 0, most = 0;
        for (let d = -300; d <= 300; d++) {
            let n = 0;
            if (d) for (let i = 0; i < some.length; i += step) { const [x, y] = some[i], u = x - d * ix, v = y - d * iy; if (on(u, v) && same(now, x, y, was, u, v)) n++; }
            if (n > most) [by, most] = [d, n];
        }
        const dx = by * ix, dy = by * iy;
        const alike = (p, x, y, q, u, v) => same(p, x, y, q, u, v) || dx && between(p, x, y, q, u);
        // Letters that are drawn half a pixel further have a few dots of their own.
        const fits = c => { let odd = 0; for (const [x, y] of each(c)) if ((!(inside(x - dx, y - dy) || alike(now, x, y, was, x - dx, y - dy)) || !(inside(x + dx, y + dy) || alike(was, x, y, now, x + dx, y + dy))) && ++odd > (dx ? 8 : 0)) return false; return true; };
        if (by) these.filter(fits).forEach(c => moved.add(c));
    }
    return [...out, ...moved];
}

/** Where two pictures differ, as boxes, leaving out what differs between two runs of the old version.
    `moving` is how a page that never stops moving looked right after each of the three pictures. `afterAgain` and
    `third` are from one more run of the new and the old version. */
async function pictureDiff(before, again, after, ages = [], patch = null, moving = null, afterAgain = null, third = null) {
    const imgs = await Promise.all([before, again, after, afterAgain || after, ...third ? [third] : []].map(picture));
    const w = Math.max(...imgs.map(i => i.width)), h = Math.max(...imgs.map(i => i.height)), CELL = 12;
    const px = imgs.map(i => { const c = new OffscreenCanvas(w, h).getContext('2d', { willReadFrequently: true }); c.drawImage(i, 0, 0); return c.getImageData(0, 0, w, h).data; });
    const cols = Math.ceil(w / CELL), rows = Math.ceil(h / CELL), hit = new Uint16Array(cols * rows), noise = new Uint8Array(cols * rows), edge = new Map();
    const by = (p, q, k) => Math.abs(p[k] - q[k]) + Math.abs(p[k + 1] - q[k + 1]) + Math.abs(p[k + 2] - q[k + 2]), far = (p, q, k) => by(p, q, k) > 24;
    const strong = new Uint32Array(cols * rows), twice = new Uint8Array(cols * rows), faint = new Uint8Array(cols * rows), apart = new Uint8Array(cols * rows);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const k = (y * w + x) * 4, c = Math.floor(y / CELL) * cols + Math.floor(x / CELL);
        if (far(px[0], px[3], k)) twice[c] = 1;
        if (far(px[2], px[3], k)) apart[c] = 1;
        if (by(px[0], px[1], k) > 3 || third && by(px[0], px[4], k) > 3) faint[c] = 1;
        if (far(px[0], px[1], k) || third && far(px[0], px[4], k)) { noise[c] = 1; if (c % cols) noise[c - 1] = 1; if ((c + 1) % cols) noise[c + 1] = 1; }
        if (far(px[0], px[2], k)) {
            hit[c]++; strong[c] += by(px[0], px[2], k);
            const e = edge.get(c);
            if (!e) edge.set(c, [x, y, x, y]); else { e[0] = Math.min(e[0], x); e[2] = Math.max(e[2], x); e[3] = y; }
        }
    }
    // What isn't there each time the new version runs comes from luck.
    hit.forEach((n, c) => { if (n && !twice[c]) hit[c] = 0; });
    // So does a color that's picked at random, also when the old version picked two that look nearly the same.
    faint.forEach((n, c) => { if (n && apart[c]) noise[c] = 1; });
    for (const [x, y, X, Y] of ages) for (let r = Math.floor(y / CELL); r <= Math.min(rows - 1, Math.floor(Y / CELL)); r++) for (let c = Math.max(0, Math.floor(x / CELL)); c <= Math.min(cols - 1, Math.floor(X / CELL)); c++) if (r >= 0) noise[r * cols + c] = 1;
    if (moving) {
        // Where the old version moves, and between its two runs, the new one may be anywhere too. That goes on
        // for as far as the new one moves from there. What only moves in the new one is a difference.
        const wild = new Uint8Array(noise), old = new Uint8Array(noise);
        for (const [i, src] of moving.flatMap((all, i) => all.map(src => [i, src]))) {
            const c = new OffscreenCanvas(w, h).getContext('2d', { willReadFrequently: true });
            c.drawImage(await picture(src), 0, 0);
            const then = c.getImageData(0, 0, w, h).data;
            for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (far(px[i], then, (y * w + x) * 4)) { const n = Math.floor(y / CELL) * cols + Math.floor(x / CELL); wild[n] = 1; if (i < 2) old[n] = 1; }
        }
        const touched = ([x, y, X, Y]) => { for (let r = y; r <= Y; r++) if (old.subarray(r * cols + x, r * cols + X + 1).includes(1)) return true; };
        for (const [x, y, X, Y] of zonesOf(wild, cols, rows, 5).filter(touched)) for (let r = Math.max(0, y - 2); r <= Math.min(rows - 1, Y + 2); r++) noise.fill(1, r * cols + Math.max(0, x - 2), r * cols + Math.min(cols - 1, X + 2) + 1);
    }
    if (afterAgain) {
        // A line drawn by hand comes out a bit different every time. Where both versions do that, side by side, it's
        // the same line, and any of it may be somewhere else by a hair.
        const own = new Uint8Array(cols * rows), todo = [], near = (c, dx, dy) => { const x = c % cols + dx, y = Math.floor(c / cols) + dy; return x >= 0 && y >= 0 && x < cols && y < rows ? y * cols + x : -1; };
        for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (far(px[2], px[3], (y * w + x) * 4)) own[Math.floor(y / CELL) * cols + Math.floor(x / CELL)] = 1;
        noise.forEach((n, c) => { if (n) todo.push(c); });
        const line = new Set(todo);
        while (todo.length) { const c = todo.pop(); for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) { const m = near(c, dx, dy); if (m >= 0 && own[m] && !line.has(m)) { line.add(m); todo.push(m); } } }
        for (const c of line) if (own[c]) for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const m = near(c, dx, dy); if (m >= 0) noise[m] = 1; }
    }
    // What each cell was and is, to know the same change on another page.
    const cells = new Map();
    hit.forEach((n, c) => {
        if (!n || noise[c]) return;
        let sum = 7;
        for (let y = Math.floor(c / cols) * CELL, Y = Math.min(h, y + CELL); y < Y; y++) for (let x = c % cols * CELL, X = Math.min(w, x + CELL); x < X; x++) for (const p of [px[0], px[2]]) for (let k = (y * w + x) * 4, K = k + 3; k < K; k++) sum = Math.imul(sum ^ p[k], 16777619) >>> 0;
        cells.set(c, `${cols} ${c} ${sum}`);
    });
    let known = 0;
    if (patch) for (const c of patch.only ? [...cells.keys()].filter(c => !patch.cells.has(cells.get(c))) : sharedCells(px[0], px[2], w, h, CELL, cells, patch)) { hit[c] = 0; known++; }
    // Neighboring cells become one box.
    const boxes = [], sure = [], at = (c, r) => c >= 0 && r >= 0 && c < cols && r < rows && hit[r * cols + c] && !noise[r * cols + c];
    const seen = new Uint8Array(cols * rows);
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
        if (!at(c, r) || seen[r * cols + c]) continue;
        const b = [w, h, 0, 0], todo = [[c, r]];
        let n = 0, much = 0;
        seen[r * cols + c] = 1;
        while (todo.length) {
            const [x, y] = todo.pop();
            const e = edge.get(y * cols + x);
            n += hit[y * cols + x]; much += strong[y * cols + x];
            b[0] = Math.min(b[0], e[0]); b[1] = Math.min(b[1], e[1]); b[2] = Math.max(b[2], e[2]); b[3] = Math.max(b[3], e[3]);
            for (let dy = -2; dy <= 2; dy++) for (let dx = -3; dx <= 3; dx++) if (at(x + dx, y + dy) && !seen[(y + dy) * cols + x + dx]) { seen[(y + dy) * cols + x + dx] = 1; todo.push([x + dx, y + dy]); }
        }
        // Nobody sees a rounded corner or a picture come out a shade off, unless there's a lot of it.
        if (much < (much / n < 40 ? 4000 : 300)) continue;
        // Around what's different, with a little room. For one digit that's the number it's in.
        const room = Math.max(5, (38 - (b[2] - b[0])) / 2);
        boxes.push([Math.max(0, b[0] - room), Math.max(0, b[1] - 5), Math.min(w, b[2] + 1 + room), Math.min(h, b[3] + 6)]);
        sure.push(n >= 8);
    }
    // A few stray pixels beside a real mark are noise. One digit is more than that.
    const real = boxes.filter((_, i) => sure[i]);
    if (real.length) boxes.splice(0, boxes.length, ...real);
    // Below this, both are one plain color.
    let used = h;
    const plainRow = (p, y) => { const k = y * w * 4; for (let x = 1; x < w; x++) if (p[k] !== p[k + x * 4] || p[k + 1] !== p[k + x * 4 + 1] || p[k + 2] !== p[k + x * 4 + 2]) return false; return true; };
    while (used > 1 && plainRow(px[0], used - 1) && plainRow(px[2], used - 1)) used--;
    return { boxes, size: [w, h], used: Math.min(h, used + 24), cells: new Set(cells.values()), known };
}

const andList = (xs, max = 3) => { const s = xs.slice(0, max); if (xs.length > max) s.push(`${xs.length - max} more`); return s.length > 1 ? s.slice(0, -1).join(', ') + ' and ' + s.at(-1) : s[0] || ''; };

/** What every run of the old version had and no run of the new one has, and the other way around. */
function steadyDiff(olds, news) {
    // A new line can have a part that varies too, like the time in a file name. Two tips that begin with the same words
    // are two lines.
    const mostly = n => n.of || news[0].some(l => l.startsWith(n[0]) && l.endsWith(n[1]) && (n[0].length + n[1].length) * 2 >= l.length);
    const own = news.slice(1).flatMap(l => noiseOf(news[0], l)).filter(mostly), key = l => settle([l], own)[0];
    const o = olds.map(l => new Set(l)), n = news.map(l => new Set(l)), keys = news.map(l => new Set(settle(l, own)));
    return [...olds[0].filter(l => o.every(s => s.has(l)) && !n.some(s => s.has(l))).map(l => ['-', l]), ...news[0].filter(l => keys.every(s => s.has(key(l))) && !o.some(s => s.has(l))).map(l => ['+', l])];
}

const LABELED = /^(\s*)(\p{L}[\p{L}\p{N} _/().-]{0,40}):\s+(\S.*)$/u;

/** Numbers on a page that are something else now, by the words beside them. */
function namedValues(before, again, after) {
    const [a, b, c] = [before, again, after].map(o => {
        const all = new Map();
        for (const [name, v] of o.values || []) all.set(name, all.has(name) ? null : v);
        return all;
    });
    const steady = (name, v) => !b.has(name) || b.get(name) === v;
    return [...a].filter(([name, v]) => v && c.get(name) && c.get(name) !== v && steady(name, v) && !/^\d+ ?[smhd]$|^\d{1,2}:\d\d/.test(v)).map(([name, v]) => [name, v, c.get(name)]);
}

/** Where two lines part ways and where they meet again, in whole words. */
function parting(a, b) {
    const word = /[\w.]/;
    let p = 0, q = 0;
    while (p < a.length && p < b.length && a[p] === b[p]) p++;
    while (q < a.length - p && q < b.length - p && a[a.length - 1 - q] === b[b.length - 1 - q]) q++;
    while (p > 0 && word.test(a[p - 1])) p--;
    while (q > 0 && word.test(a[a.length - q])) q--;
    return [p, q];
}

/** Two long lines, cut to the part that differs and a little around it. */
function aimed([a, b]) {
    if (Math.max(a.length, b.length) <= 40) return [a, b];
    const [p, q] = parting(a, b), from = p > 16 ? p - 12 : 0;
    return [a, b].map(l => (from ? '…' : '') + l.slice(from, q > 16 ? l.length - q + 12 : l.length) + (q > 16 ? '…' : ''));
}

/** Changed lines, as swaps where one took another's place, and the rest as gone or new. */
function changedLines(lines) {
    const swaps = [], gone = [], come = [];
    for (let i = 0; i < lines.length;) {
        const a = [], b = [];
        for (; i < lines.length && lines[i][0] !== ' '; i++) if (lines[i][1].trim()) (lines[i][0] === '-' ? a : b).push(lines[i][1]);
        if (a.length === b.length) swaps.push(...a.map((l, k) => [l, b[k]])); else { gone.push(...a); come.push(...b); }
        i++;
    }
    return { swaps, gone, come };
}

/** What an answer that went wrong says, when it says it in a few words. */
function complaint(o) {
    let v = o.text;
    try { v = JSON.parse(o.text); } catch { return /<\w/.test(v) || v.length > 200 ? '' : v.trim(); }
    for (let i = 0; i < 4 && v && typeof v === 'object'; i++) v = Array.isArray(v) ? v[0] : ['message', 'error', 'detail', 'error_description', 'title', 'errors'].map(k => v[k]).find(x => x && typeof x !== 'number');
    return typeof v === 'string' ? v : '';
}

/** What the numbers mean that a command ends with when it crashed. */
const CRASHES = { 132: 'an illegal instruction', 133: 'a trap', 134: 'an abort', 135: 'a bus error', 136: 'an arithmetic error', 138: 'a bus error', 139: 'a segmentation fault' };
const howLong = ms => ms < 1000 ? 'less than a second' : ms < 90000 ? `${Math.round(ms / 1000)} second${pl(Math.round(ms / 1000))}` : `${Math.round(ms / 60000)} minutes`;

/** `common` holds changes that are on many pages and shown once, so they don't count here. With `shared`, only they do. */
async function compareOutputs(before, again, after, common = new Set(), about = '', patch = null, shared = false) {
    // What didn't work the second time doesn't tell what's different every time.
    if ((again.error || again.stuck) && !before.error && !before.stuck) {
        if ((again.error || again.stuck) === (after.error || after.stuck)) return { lines: [], pic: null, differs: false, failed: after.error || after.stuck, broken: false, varies: false, unsteady: false, summary: `${plainStuck(again.error || again.stuck)} That also happened in the old version, one of the two times, so it says nothing about the change.` };
        again = before;
    }
    const json = [before, again, after].every(o => o.kind === 'json' && !o.error);
    if (json) try { const vs = oneOrder([before, again, after].map(o => JSON.parse(o.text))); [before, again, after] = [before, again, after].map((o, i) => ({ ...o, text: JSON.stringify(vs[i]) })); } catch { /* it was cut off */ }
    [again, after] = [again, after].map(o => upSince(o, before));
    const seen = [before, again, after], [a, c, b] = withoutTicking(seen);
    // The same lines in another order isn't text that varies.
    const first = linesOf(a), asFirst = asTimed(before, [again, after], first), quick = asQuick(first), later = o => quick(asFirst(anHourLater(linesOf(o), first))), more = o => (o.also || []).map(text => later({ ...o, text }));
    // A difference that isn't there each time the new version runs comes from luck.
    const shown = (lines, noise) => lineDiff(...[first, lines].map(l => settle(l, noise))).filter(l => l[0] !== ' ').length;
    const all = [first, later(c), later(b)];
    // What changed while the old version was only being watched, both times, goes on by itself.
    const byItself = ([a, b]) => a.filter(n => b.some(m => n.of ? n.of === m.of && n.as === m.as : n[0] === m[0] && n[1] === m[1]));
    const ticking = byItself([before, again].map(o => o.earlier ? noiseOf(linesOf({ ...o, text: o.earlier }), linesOf(o)) : []));
    const settled = runs => {
        const shuffled = [...runs[0]].sort().join('\n') === [...runs[1]].sort().join('\n'), noise = [...ticking, ...shuffled ? [] : noiseOf(runs[0], runs[1])];
        // With more runs to go by, what leaves the most out comes first.
        if (again.also?.length) {
            noise.push(...more(again).flatMap(l => noiseOf(runs[0], l)));
            const fixed = n => n.of ? 1e9 : n[0].length + n[1].length;
            noise.sort((a, b) => fixed(a) - fixed(b));
            runs = [runs[0], runs[1], [runs[2], ...more(after)].reduce((best, l) => shown(l, noise) < shown(best, noise) ? l : best)];
        }
        return Object.assign(runs.map(l => settle(l, noise)), { noisy: noise.length > 0, olds: more(again).map(l => settle(l, noise)), news: (after.also?.length ? [all[2], ...more(after)] : []).map(l => settle(l, noise)) });
    };
    const same = ([a, b]) => a.join('\n') === b.join('\n');
    let runs = settled(all);
    // Some output never comes in the same order twice. Then only lines that are always there, or never were, count.
    const unsteady = !same(runs) || (!json && runs.olds.some(l => !same([runs[0], l])));
    // The last one in a list has no comma, and that's another one each time.
    if (unsteady && json) runs = settled(all.map(ls => ls.map(l => l.replace(/,$/, ''))));
    const [was, wasAgain, now] = runs;
    let lines = unsteady ? steadyDiff([was, wasAgain, ...runs.olds], [now, ...runs.news]) : lineDiff(was, now, before.kind === 'json' && after.kind === 'json');
    if (shared) lines = lines.map(l => l[0] !== ' ' && !common.has(l.join('')) ? [' ', l[1]] : l);
    const usual = shared ? 0 : lines.filter(l => common.has(l.join(''))).length;
    if (usual) lines = lines.filter(l => !common.has(l.join('')) || l[0] === '+').map(l => common.has(l.join('')) ? [' ', l[1]] : l);
    const edits = lines.filter(l => l[0] !== ' ');
    const moves = before.moving?.length && again.moving?.length;
    const pic = before.image && after.image ? await pictureDiff(before.image, again.image || before.image, after.image, [...before.ages?.length === after.ages?.length ? [...before.ages || [], ...after.ages || []] : [], ...after.chance || []], patch, moves ? [before.moving, again.moving, after.moving || []] : null, after.image_again, again.image_again) : null;
    // With no other words changed, that many marks in the picture are those same changes.
    if (usual && !edits.length && pic?.boxes.length <= usual) pic.boxes = [];
    const fresh = after.problems.filter(p => p !== after.stuck && !before.problems.includes(p) && !again.problems.includes(p));
    // A command can end with 127 too, so the number alone doesn't tell.
    const web = [before, after].some(o => o.kind === 'page' || Object.keys(o.headers || {}).length);
    const say = [], code = (s, most = 60) => `<code>${esc(truncate(s.replaceAll(VARIES, '…'), most))}</code>`;
    // Nothing to compare when neither version got through it. 126 and 127 are the shell not finding the command.
    const stopped = o => o.error || o.stuck || (!web && o.status >= 126 && o.status <= 127 && (plain(o.text).trim() || `It ended with ${o.status}.`));
    const died = o => !web && CRASHES[o.status];
    // What comes after it in a pipe can hide how a command ended, and a crash in Go is plain from its words.
    const crashed = o => died(o) || !web && (o.status > 0 || /^panic: .*\n+(.*\n){0,3}(goroutine \d+ \[|\[signal )/m.test(o.text)) && /^Traceback \(most recent call last\)|^panic: |^\s+at .+:\d+:\d+\)?$|panicked at |^Exception in thread/m.test(o.text) && plain(o.text).trim();
    const failed = (stopped(before) && stopped(again) && stopped(after)) || (crashed(before) && (died(after) ? `It crashed with ${died(after)}.` : crashed(after)));
    if (failed) return { lines: [], pic: null, differs: false, failed, broken: false, varies: false, unsteady: false, summary: 'It didn\'t get through in either version, so it says nothing about the change.' };
    if (after.error && !before.error) say.push(`It doesn't work any more. ${esc(truncate(after.error.split('\n')[0], 160))}`);
    else if (before.error && !after.error) say.push('It works now. It didn\'t before.');
    const crash = !crashed(before) && !crashed(again) && crashed(after);
    if (crash) say.push(died(after) ? `It crashed with ${crash}.` : `It crashed. ${code(gist(crash), 160)}`);
    else if (!died(before) && crashed(before) && crashed(again) && !after.error && !crashed(after)) say.push(`It crashed before. ${code(gist(crashed(before)), 160)}${fullStop(truncate(gist(crashed(before)), 160))}`);
    else if (died(before) && !after.error) say.push(`It crashed with ${died(before)} before, and ends with ${after.status} now.`);
    else if (before.status !== after.status && !before.error && !after.error) say.push(`${web ? 'Answered' : 'Ended with'} ${before.status}, now ${after.status}.`);
    // An answer and a refusal have nothing in common to compare.
    const refused = web && after.kind !== 'page' && !before.error && !after.error && (before.status >= 400) !== (after.status >= 400), turned = refused || !!crash;
    if (refused) { const said = complaint(after.status >= 400 ? after : before); if (said) say.push(`${after.status >= 400 ? 'It says' : 'It said'} ${code(said, 160)}${after.status >= 400 ? '' : ' before'}.`); }
    const type = o => (o.headers?.['content-type'] || '').split(';')[0];
    if (type(before) !== type(after) && before.status === after.status) say.push(`Came as ${code(type(before) || 'no type')}, now ${code(type(after) || 'no type')}.`);
    const heads = web && !turned && before.status === after.status && !before.error && !after.error && !again.error && type(before) === type(after) ? headerChanges(before, again, after) : [];
    if (heads.length) {
        say.push(...heads.slice(0, 2).map(([k, was, is]) => was == null ? `The header ${code(`${k}: ${is}`, 90)} is new.` : is == null ? `The header ${code(k)} is gone.` : `The header ${code(k)} was ${code(was)}, now ${code(is)}.`));
        if (heads.length > 2) say.push(`${heads.length - 2} more header${pl(heads.length - 2)} ${heads.length === 3 ? 'is' : 'are'} different.`);
    }
    // With this many tries, a line that's always there now and wasn't before didn't get there by luck.
    const calm = say.length || edits.length || json || !(after.also?.length >= 5) ? null : settledLines([before, again, ...(again.also || []).map(text => ({ ...again, text }))], [after, ...after.also.map(text => ({ ...after, text }))]);
    if (edits.length && !unsteady && !turned && before.kind === 'json' && after.kind === 'json') {
        const f = fieldChanges(before, after, again), name = k => k ? code(k) : 'The answer';
        // An answer that's empty, or only one value, has no name for what's in it.
        const [alone, now] = [f.removed, f.added].map(ks => ks.includes('') && ks.splice(ks.indexOf(''), 1).length > 0), [had, has] = f.value('').map(v => ['{}', '[]'].includes(v) ? 'empty' : code(v));
        if (alone) say.push(`The answer was ${had} before.`);
        if (now) say.push(`The answer is ${has} now.`);
        if (f.changed.length && f.changed.length <= 2) say.push(...f.changed.map(k => { const v = f.value(k), [was, is] = aimed(v); return v.some(x => x.length > 120) ? `${name(k)} is different.` : was === is ? `${name(k)} has other values.` : `${name(k)} was ${code(was)}, now ${code(is)}.`; }));
        else {
            if (f.changed.length) say.push(`${andList(f.changed.map(k => code(k)))} have other values.`);
        }
        // A new part says little without what's in it.
        const holds = k => { const v = f.value(k)[1]; return f.added.length <= 2 && !k.includes('[]') && v.length <= 24 ? ` (${esc(v)})` : ''; };
        if (f.added.length) say.push(`${andList(f.added.map(k => code(k) + holds(k)))} ${f.added.length === 1 ? 'is' : 'are'} new.`);
        if (f.removed.length) say.push(`${andList(f.removed.map(k => code(k)))} ${f.removed.length === 1 ? 'is' : 'are'} gone.`);
    } else if (edits.length && !crash && !(web && before.status !== after.status)) {
        const where = after.kind === 'page' ? 'on the page' : 'in the output';
        // What varies anyway says nothing about the change.
        const { swaps, gone, come } = changedLines(lines.filter(l => l[0] === ' ' || l[1].trim() !== VARIES)), named = after.kind === 'page' ? namedValues(before, again, after).filter(([, v]) => was.some(l => l.includes(v))) : [], line = l => code(l.replace(/\s+/g, ' ').trim().replace(/,$/, ''));
        if (named.length) {
            // The ones the check talks about come first, and not a total they add up to.
            const talk = new Set(about.toLowerCase().match(/\p{L}{4,}/gu)), score = name => (name.toLowerCase().match(/\p{L}{4,}/gu) || []).filter(w => talk.has(w)).length;
            named.sort((a, b) => score(b[0]) - score(a[0]));
            say.push(...named.slice(0, 2).map(([name, was, is]) => `${esc(name.replace(/(^|\s)[\d/.:,-]+(?=\s|$)/g, ' ').trim())} was ${code(was)}, now ${code(is)}.`));
            if (named.length > 2) say.push(`${named.length - 2} more number${pl(named.length - 2)} ${named.length === 3 ? 'is' : 'are'} different.`);
            // Said already, with a name.
            const told = new Set(named.flatMap(n => n.slice(1))), rest = ls => ls.filter(l => !told.has(l.trim()));
            swaps.splice(0, swaps.length, ...swaps.filter(s => !s.every(l => told.has(l.trim()) || told.has(LABELED.exec(l.trim())?.[3]) || !/\p{L}/u.test(l))));
            gone.splice(0, gone.length, ...(unsteady ? [] : rest(gone))); come.splice(0, come.length, ...(unsteady ? [] : rest(come)));
        }
        const kinds = new Map(swaps.map(s => [s.join('\n').replace(/\s+/g, ' '), s])), unique = [...kinds.values()];
        // In output whose numbers vary anyway, what's different in words says more.
        const numbers = pair => { const [a, b] = pair.map(l => l.replace(/[\d.,+-]+/g, '0')); return a === b; };
        if (runs.noisy) unique.sort((a, b) => numbers(a) - numbers(b));
        const whole = unique.map(pair => pair.map(l => l.replace(/\s+/g, ' ').trim())), pairs = whole.map(aimed), most = after.kind === 'page' ? 200 : 60;
        // Past some length it's easier to read below.
        if (whole.slice(0, 2).some(p => Math.max(p[0].length, p[1].length) > most) || pairs.slice(0, 2).some(p => Math.max(p[0].length, p[1].length) > 70)) { say.push(`${pairs.length} line${pl(pairs.length)} ${pairs.length === 1 ? 'is' : 'are'} different.`); pairs.length = unique.length = 0; }
        say.push(...pairs.slice(0, 2).map(([was, is], k) => {
            const [a, b] = whole[k].map(l => LABELED.exec(l));
            return a && b && a[2] === b[2] ? `${esc(a[2])} was ${code(a[3])}, now ${code(b[3])}.` : `${code(was)} is now ${code(is)}.`;
        }));
        const more = unique.length - 2;
        if (more > 0) say.push(`${more} more like that.`);
        // Lines and dashes make a poor sentence.
        const read = ls => ls.filter(l => /[\p{L}\p{N}]/u.test(l)), drawn = (ls, how) => { const n = ls.length - read(ls).length; if (n) say.push(`${n} line${pl(n)} without words ${n === 1 ? 'is' : 'are'} ${how}.`); };
        if (read(come).length) say.push(`New ${where}: ${andList(read(come).map(line), 2)}.`);
        if (read(gone).length) say.push(`No longer ${where}: ${andList(read(gone).map(line), 2)}.`);
        drawn(come, 'new'); drawn(gone, 'gone');
    } else if (calm) {
        lines = calm;
        const now = calm.filter(l => l[0] === '+').map(l => l[1].trim());
        say.push(`${andList(now.map(l => code(l)), 2)} ${now.length === 1 ? 'is' : 'are'} there every time now. That varied before.`);
    } else if (pic?.boxes.length && !edits.length) say.push(`Looks different in ${pic.boxes.length === 1 ? 'one place' : `${pic.boxes.length} places`}.`);
    if (!edits.length && before.whole === again.whole && before.whole !== after.whole) say.push('It\'s different further on, past the part that\'s kept.');
    const codes = say.length || edits.length ? [] : codeChanges(before, again, after);
    if (codes.length) { say.push('The words are the same. Their colors or other codes for the terminal are different.'); lines = codes; }
    const fixed = after.error ? [] : before.problems.filter(p => again.problems.includes(p) && !after.problems.includes(p));
    if (fixed.length) say.unshift(`Before the change, this went wrong: ${plainStuck(fixed[0].replace(/[\s:]+$/, ''))}`);
    if (after.stuck && !before.stuck) say.unshift(`It couldn't finish the steps: ${plainStuck(after.stuck)}`);
    if (fresh.length && after.kind !== 'page') say.unshift(`New problem: ${code(fresh[0])}${fullStop(fresh[0])}`);
    // What it does decides if it differs, not whether there were words for it.
    if (!say.length && (edits.length || pic?.boxes.length)) say.push('The output is different.');
    // Words can go to where they can't be read from, like a frame of another site, and still be seen.
    if (pic && !pic.boxes.length && !moves && edits.length && !before.stuck && !after.stuck && !after.error && !before.error) say.push('It looks the same in the picture.');
    lines = [...heads.flatMap(([k, was, is]) => [...was == null ? [] : [['-', `${k}: ${was}`]], ...is == null ? [] : [['+', `${k}: ${is}`]]]), ...lines];
    // A page waits for what it needs, so only a command or an answer says how long the code takes.
    const timed = after.kind !== 'page' && ![before, again, after].some(o => o.error || o.stuck), far = (a, b) => a > 5 * b + 3000;
    const slower = timed && far(after.ms, Math.max(before.ms, again.ms)), faster = timed && far(Math.min(before.ms, again.ms), after.ms);
    if (slower || faster) say.push(`It took ${howLong(Math[slower ? 'max' : 'min'](before.ms, again.ms))} before and takes ${howLong(after.ms)} now.`);
    // Being faster by that much is news, and nothing to be asked about unless it was the point.
    const differs = say.length > (faster ? 1 : 0) || fresh.length > 0;
    return { lines, pic, differs, faster, turned, stopped: !!after.stuck && !before.stuck, error: after.kind === 'page' && fresh[0], broken: !!after.error || !!crash || (after.kind !== 'page' && fresh.length > 0) || (web && after.status >= 500 && !(before.status >= 500)), varies: runs.noisy || unsteady, unsteady, moves: !!moves, summary: say.map(t => t[0].toUpperCase() + t.slice(1)).join(' ').replace(/([.!?…])<\/code>\./g, '$1</code>') };
}

/** Changes that are on several pages, like a version in the footer. */
function commonChanges(checks, items) {
    const on = new Map();
    items.forEach((it, i) => { if (checks[i].after.kind === 'page' && !it.failed) for (const l of new Set(it.lines.filter(l => l[0] !== ' ').map(l => l.join('')))) on.set(l, [...(on.get(l) || []), i]); });
    // A change that every one of those checks was meant to show is what the change is for.
    return new Map([...on].filter(([, is]) => is.length >= 3 && is.some(i => checks[i].check.expect !== 'change')));
}

function flagOf(cmp, expect) {
    if (cmp.failed) return 'failed';
    // A new error on a page that was meant to change is shown there, and isn't the headline.
    if (cmp.broken || (cmp.error && expect !== 'change')) return 'broke';
    if (!cmp.differs) return expect !== 'change' ? 'same' : cmp.faster ? 'planned' : 'missing';
    // Nobody asks for steps that can't be finished. It may still be right, when something was meant to go.
    return expect === 'same' ? 'unexpected' : expect === 'change' ? cmp.stopped ? 'stopped' : 'planned' : 'differs';
}

/** A mistake in here shouldn't look like there's no difference. */
const compareSafely = (...of) => compareOutputs(...of).catch(e => {
    console.error(e);
    return { lines: [], pic: null, differs: false, failed: String(e), broken: false, varies: false, unsteady: false, summary: `perspica couldn't compare the two. This is a mistake in perspica, so please report it. <code>${esc(truncate(String(e.message || e), 140))}</code>` };
});

async function compareAll() {
    const checks = B.data?.results?.checks || [];
    const talk = c => `${c.check.title} ${c.check.about || ''}`, items = await Promise.all(checks.map(c => compareSafely(c.before, c.again, c.after, new Set(), talk(c))));
    const common = commonChanges(checks, items), lines = new Set(common.keys()), without = new Set();
    if (lines.size) await Promise.all(checks.map(async (c, i) => {
        if (![...common.values()].some(is => is.includes(i))) return;
        const full = items[i];
        items[i] = await compareSafely(c.before, c.again, c.after, lines, talk(c));
        // It isn't the same as before, and it isn't sure to be what was asked for either.
        if (!items[i].differs && c.check.expect === 'change') items[i].shared = full.summary;
        without.add(i);
    }));
    // The same for what looks different. A check that was meant to show it keeps it.
    const cells = new Map(), alike = new Set();
    items.forEach((it, i) => { if (it.pic?.boxes.length && !it.failed && !without.has(i)) for (const c of it.pic.cells) cells.set(c, [...(cells.get(c) || []), i]); });
    const patch = new Set([...cells].filter(([, is]) => is.length >= 3 && is.filter(i => checks[i].check.expect !== 'change').length >= 2).map(([c, is]) => { is.forEach(i => alike.add(i)); return c; }));
    const meant = [...alike].filter(i => checks[i].check.expect === 'change');
    meant.forEach(i => alike.delete(i));
    const known = { cells: patch, looks: alike.size ? await looksOf(patch, items, checks) : null };
    // A page can have it only in other colors.
    const maybe = alike.size ? checks.flatMap((c, i) => items[i].pic?.boxes.length && !items[i].failed && !without.has(i) && !alike.has(i) && c.check.expect !== 'change' ? [i] : []) : [];
    await Promise.all([...alike, ...maybe].map(async i => {
        const c = checks[i], now = await compareSafely(c.before, c.again, c.after, new Set(), talk(c), known);
        if (alike.has(i) || now.pic?.known) { items[i] = now; alike.add(i); }
    }));
    // Lines every command prints say nothing about one of them.
    const printed = checks.filter(c => c.check.command).map(c => new Set(linesOf(c.after))), everywhere = printed.length >= 3 ? [...printed[0]].filter(l => printed.every(p => p.has(l))) : [];
    for (const it of items) it.lines = it.lines.filter(l => l[0] !== ' ' || !everywhere.includes(l[1]));
    const all = checks.map((c, i) => ({ ...c, ...items[i], i }));
    if (without.size) {
        // Said once, in the page that has the least else going on.
        const i = [...without].sort((a, b) => items[a].differs - items[b].differs || (checks[a].after.image || '').length - (checks[b].after.image || '').length)[0], c = checks[i], cmp = await compareSafely(c.before, c.again, { ...c.after, problems: c.before.problems }, lines, '', null, true);
        all.push({ ...c, ...cmp, i: checks.length, from_check: i, pages: [...without].map(i => checks[i].check.title), check: { title: `The same change on ${without.size} pages`, page: c.check.page, as: c.check.as, code: [] } });
    }
    if (alike.size) {
        // Only the picture counts here, so the rest is what it is now on both sides.
        const i = [...alike][0], c = checks[i], { text, status, problems, error, stuck } = c.after, then = o => ({ ...o, text, status, problems, error, stuck });
        const pic = await compareSafely(then(c.before), then(c.again), c.after, new Set(), '', { cells: patch, only: true });
        const titles = is => is.map(i => checks[i].check.title), expect = [...alike].some(i => checks[i].check.expect === 'same') ? 'same' : undefined;
        all.push({ ...c, ...pic, i: all.length, from_check: i, pages: titles([...alike]), meant: titles(meant), check: { title: `The same change on ${alike.size} pages`, expect, page: c.check.page, as: c.check.as, code: [] } });
    }
    // Where the steps start to look different, a picture at a time.
    for (const it of all) {
        it.apart = [];
        for (const [n, now] of (it.after.shots || []).entries()) {
            if (!now || it.failed || it.pages || it.moves) continue;
            const was = it.before.shots[n], pic = await pictureDiff(was, it.again.shots[n] || was, now, [...it.before.ages || [], ...it.after.ages || []], alike.has(it.i) ? known : null);
            if (pic.boxes.length) it.apart.push({ n, pic });
        }
    }
    B.items = all.map(it => {
        const flag = flagOf(it, it.check.expect);
        if (it.shared) it.summary = `${it.shared} That's also different on other pages, and nothing else is different here.`;
        // What it does share is still said, before what can't be known.
        if (it.moves && !it.differs) it.summary = it.shared ? `${it.shared} That's also different on other pages. Part of this page never stops moving, so its pictures can't show if that part changed.` : flag === 'missing' ? 'Part of this page never stops moving, so its pictures can\'t show if that part changed. Try it in the app to see.' : 'Part of this page never stops moving, and that part isn\'t compared.';
        // A mark is for this result. When the code does something else next time, it's looked at again.
        const edits = it.lines.filter(l => l[0] !== ' ').map(l => l.join(''));
        return { ...it, flag, sig: edits.length ? hashText(flag + JSON.stringify([edits, it.before.status, it.after.status, edits.join('').length < 24 ? bare(it.check.page || it.check.request?.path || it.check.command) : ''])) : it.error && !it.pic?.boxes.length ? hashText(flag + it.error) : null, key: hashText(JSON.stringify([it.check.title, flag, it.lines.filter(l => l[0] !== ' '), it.after.status, it.pic?.boxes.length, it.after.problems, it.after.error])) };
    });
}

// What nobody said would happen comes before what was planned.
const RANK = { broke: 0, unexpected: 1, stopped: 2, missing: 3, differs: 4, planned: 5, failed: 6, same: 7 };
const previewMark = it => (S.progress.preview || {})[it.key];
const previewOpen = () => B.items.filter(it => it.flag !== 'same' && it.flag !== 'failed' && !previewMark(it));
/** Checks whose change is the very same one. */
const alike = it => it.sig ? B.items.filter(o => o.sig === it.sig) : [it];
/** A check called wrong in an earlier run, when what it does is no longer the same. */
const wrongBefore = it => previewMark(it) ? null : Object.values(S.progress.preview || {}).filter(m => m.v === 'no' && m.title === it.check.title).at(-1);
const ordered = () => [...B.items].sort((a, b) => RANK[a.flag] - RANK[b.flag] || !!b.error - !!a.error || a.i - b.i);

// --- What the change touches, worked out from the code ---

const ROUTES = [
    /@\w+\.(route|get|post|put|patch|delete)\(\s*["'](\/[^"']*)["']/i,                       // Flask, FastAPI
    /\b(?:app|router|r|e|mux|api|server|routes)\.(get|post|put|patch|delete|handlefunc|handle|mapget|mappost)\(\s*["'`](\/[^"'`]*)["'`]/i, // Express, Go, ASP.NET
    /\.(route)\(\s*"(\/[^"]*)"/,                                                              // axum
    /@(Get|Post|Put|Patch|Delete|Request)Mapping\(\s*(?:value\s*=\s*)?"(\/[^"]*)"/,           // Spring
    /^\s*(get|post|put|patch|delete)\s+["'](\/[^"']*)["']/,                                   // Rails, Sinatra
];
const PAGE_FILE = /\.(tsx|jsx|vue|svelte|css|scss|less|html|erb|cshtml|razor|twig)$|\.blade\.php$/;

/** Endpoints in the changed files that this change can reach: edited themselves, or calling something that was. */
function endpointsTouched() {
    const names = new Set([...E.values()].map(e => (e.entry?.name || e.name || '').split('.').pop()).filter(n => n.length > 2));
    for (const s of S.data.cross_file.reading_order) names.add(s.name.split('.').pop());
    const out = [];
    S.data.files.forEach((f, fi) => {
        if (['Test', 'test', 'Docs', 'docs'].includes(S.data.results[fi].review.role)) return;
        const lines = f.new_source.split('\n'), added = new Set();
        for (const h of S.data.results[fi].hunks) for (const c of h.changes) if (c.kind === 'added') added.add(c.new_span.start_line);
        lines.forEach((l, i) => {
            const m = ROUTES.map(r => l.match(r)).find(Boolean);
            if (!m) return;
            let end = i + 1;
            while (end < lines.length && end - i < 60 && !ROUTES.some(r => r.test(lines[end])) && !(end > i + 2 && /^\S/.test(lines[end]) && !/^[)}\]]/.test(lines[end]))) end++;
            const body = lines.slice(i, end).join('\n');
            const edited = [...added].some(n => n > i && n <= end);
            const via = [...names].find(n => new RegExp(`\\b${n.replace(/\W/g, '\\$&')}\\s*\\(`).test(body.split('\n').slice(2).join('\n')));
            if (!edited && !via) return;
            const verb = m[1].toLowerCase().replace(/^map/, ''), method = ['get', 'post', 'put', 'patch', 'delete'].includes(verb) ? verb.toUpperCase() : 'GET';
            out.push({ method, path: m[2], file: f.new_path, line: i + 1, via: edited ? '' : via });
        });
    });
    return out;
}

const pathPattern = p => new RegExp('^' + p.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/<[^>]+>|\\?\{[^}]+\}|:\w+/g, '[^/]+') + '$');
function covered(ep) {
    return (B.data?.plan?.checks || []).some(c => {
        const path = (c.request?.path || c.page || '').split(/[?#]/)[0];
        return path && pathPattern(ep.path).test(path) && (c.page ? ep.method === 'GET' : (c.request.method || 'GET').toUpperCase() === ep.method);
    });
}

function touched() {
    const eps = endpointsTouched(), pages = S.data.files.filter((f, i) => PAGE_FILE.test(f.new_path) && !/test|docs/i.test(S.data.results[i].review.role));
    const checks = B.data?.plan?.checks || [];
    const gaps = eps.filter(e => !covered(e)).map(e => ({ text: `<code>${esc(e.method)} ${esc(e.path)}</code>`, e }));
    if (pages.length && !checks.some(c => c.page)) gaps.push({ text: `${pages.length} page or style file${pl(pages.length)}` });
    return { eps, pages, gaps };
}

// --- The prompt for the agent that writes the checks ---

const HOW_IT_STARTS = `  "setup": ["npm ci", "npm run build"],          commands that install and build it. Leave out if there's nothing to build
  "share": [".env"],                             ignored files it needs. Each version gets its own copy. Install dependencies in setup, don't share them
  "start": { "run": "npm start", "ready": "/" }, how to start the app. It must listen on $PORT. "stop" can hold a command for afterwards. Leave out if there's no app
  "logins": {                                    who a check can be signed in as. Leave out if nothing needs it
    "admin": { "request": { "method": "POST", "path": "/api/login", "body": { "user": "admin", "password": "test" } }, "keep": { "TOKEN": "data.token" } },
    "member": { "page": "/login", "steps": [{ "fill": "#user", "with": "ada" }, { "fill": "#password", "with": "test" }, { "click": "button" }, { "wait": ".account" }] }
  },
`;
const FRESH_COPIES = `Each version runs in its own fresh copy of the repository, with .perspica/ in it, so setup can't touch my files. Copies have what's tracked and what's untracked, but nothing that's ignored. Setup is only for building. Create and fill a database in "start", since the app gets a new empty one each time.`;
const VARIABLES = `Commands get these variables, different for each version and each run:
- $PORT, and $PORT_2 and $PORT_3 if the app is made of several programs
- $PERSPICA_URL, where the app is
- $PERSPICA_DATA, an empty folder. Keep databases and files there so the two versions don't share them
- $PERSPICA_NAME, a unique name for things that live elsewhere, like a database on a server that's already running or a Docker project. Create it in "start" and remove it in "stop"

Use test data and test accounts only. Never use production services, real customer data or real passwords.`;

/** Asks only how the app starts, to use both versions by hand. */
const startPrompt = () => `Write ${B.data.file} with how the app in this repository is built and started, so I can use the version from before my change and the one after it side by side. Leave out "checks". Don't start the app yourself.${B.data.plan ? ' If the file is there already, keep what works in it.' : ''}

The format, as JSON:
{
${HOW_IT_STARTS.trimEnd().replace(/,$/, '')}
}

Fill the database with a little test data in "start" when the app shows nothing without it, and add a login for it when you need one to get in. Put scripts in .perspica/.

${FRESH_COPIES}

${VARIABLES}`;

/** `kind` is 'checks', 'more' for what they don't cover yet, or 'start' for only how the app starts. */
function previewPrompt(kind) {
    if (kind === 'start') return startPrompt();
    const more = kind === 'more', has = !more && B.data.plan?.start;
    const { eps, pages, gaps } = touched();
    const src = S.data.source, functions = S.data.cross_file.reading_order.filter(s => s.kind === 'function' && !s.repeat).slice(0, 25).map(s => `${s.name} (${s.file})`);
    const list = (title, xs) => xs.length ? `${title}\n${xs.map(x => `- ${x}`).join('\n')}\n\n` : '';
    return `${more ? `Add checks to ${B.data.file} for what it doesn't cover yet.` : `Write ${B.data.file} for the change on this branch (${src.label}).`} perspica will run the code from before and after the change with it, and show me what each one does. Don't run the checks for me or tell me the results. perspica records those itself.${has ? ' How the app starts is in the file already. Keep that unless a check needs more.' : ''}

${more ? list('Not covered yet:', gaps.map(g => g.e ? `${g.e.method} ${g.e.path} (${g.e.file}:${g.e.line})` : g.text)) : list('Endpoints this change can reach:', eps.map(e => `${e.method} ${e.path} (${e.file}:${e.line})${e.via ? `, through ${e.via}` : ''}`)) + list('Page and style files that changed:', pages.map(p => p.new_path).slice(0, 20)) + list('Changed functions, in the order they call each other:', functions)}Pick checks the way someone using the product would notice a difference:
- Check it on a page whenever the app has one where someone would see it, even when the code that changed is far from any page. Take the steps a person would, and end where the result shows. A picture of the app is the easiest for me to judge.
- Title each check with what someone does, the way you'd say it to a person who has never seen the code, like "Post a scheduled payment".
- Set "about" to one or two short sentences for that person: what's set up first, and what they should see at the end. Use the app's own words, with no names from the code.
- Cover what the change is for, its error cases, and one or two neighbors that should come out the same.
- Set "expect" to "change" or "same" from what I asked for, not from what the code does now. Leave it out when I didn't say.
- Set "asked" to what I asked for there, in a few of my words. It's shown beside the result, so I can judge it. Leave it out when I didn't ask, and don't describe the code in it.
- Only when there's no page, endpoint or command for it, use a "command" that runs a short script. Have it print the result in plain words, one "Name: value" a line, and nothing about how it got there. Put scripts in .perspica/.
- Every check runs against both versions, so don't rely on something only the new one has just to get started.
- Read the code to see that a check really gets to what changed. A check that's meant to change and doesn't is a false alarm for me.
- Every check begins with the data that "start" makes. After one that saves something, both versions start again with fresh data. A check can't use what an earlier one saved, so put what several need in "start", and what one needs in its own steps. Keep "start" quick, since it can run many times.
- Pick the shortest wait that shows something went wrong. When a step's selector isn't found in 5 seconds, the check stops there and shows the page as it is.

The format, as JSON:
{
${HOW_IT_STARTS}  "checks": [
    { "title": "Pay with an expired card", "about": "The card ran out last year. The payment should be refused, with the reason.", "asked": "Say why a card was refused", "expect": "change", "code": ["chargeCard"], "request": { "method": "POST", "path": "/api/pay", "body": { "card": "expired" } } },
    { "title": "Ask for a refund", "about": "Order 12 was paid yesterday. The page should say the refund is on its way.", "page": "/refunds/12", "size": [1200, 760], "steps": [{ "fill": "#reason", "with": "Broken" }, { "click": "button.submit" }, { "wait": ".done" }] },
    { "title": "List everyone's orders", "as": "admin", "request": { "path": "/api/orders", "headers": { "Authorization": "Bearer \${TOKEN}" } } },
    { "title": "Export orders", "expect": "same", "command": "node cli.js export" }
  ]
}

${FRESH_COPIES}

Steps can be click, press (a key, like Enter or Control+z), fill with "with", wait (a selector), or command. Selectors are CSS, and can have :has-text("some words") in them. They also find what's inside web components, and in frames of the same site, like iframe >> text=Save. Every check starts signed out, with no cookies from the one before. Signing in keeps the cookies, and "keep" takes values out of the JSON answer for that person's requests.

${VARIABLES}`;
}

function showPreviewPrompt(kind) {
    copyDialog({ more: 'Ask your agent for more checks', start: 'Ask your agent how the app starts' }[kind] || 'Ask your agent for the checks', `Paste this into Claude Code, Codex or another agent in this repository. It writes <code>${esc(B.data.file)}</code>, and this page picks it up. Nothing is sent from here.`, previewPrompt(kind));
}

// --- Having Claude Code write them ---

/** The other providers only answer, and this needs one that can read the repository. */
const canWrite = () => S.data.capabilities?.llm === 'Claude Code';

function writeDialog(kind) {
    if (!canWrite()) { showPreviewPrompt(kind); return; }
    const cap = S.data.capabilities, saved = store.get('preview-write', {}), only = kind === 'start';
    const model = (cap.models || []).some(m => m.id === saved.model) ? saved.model : cap.model;
    const over = !only && cap.context_chars > cap.context_budget, tokens = n => `about ${Math.round(n / 4000)}K tokens`;
    const asked = only ? 0 : S.data.source?.sessions?.requirements?.length || 0;
    showDialog({
        title: only ? 'Find out how the app starts' : kind === 'more' ? 'Write more checks' : 'Write checks for this change',
        body: `<p>Claude Code reads this repository, works out how the app starts${only ? '' : ' and what\'s worth trying'}, and writes that to <code>${esc(B.data.file)}</code>.</p>
            <label class="field-label">Model <span class="muted">via Claude Code</span></label>${modelFieldHtml('pw-model', model, false)}
            <p><b>This uses your tokens</b>, and more than a lesson does, since it has to read its way around the code. It stops by itself at $5 of usage. ${only ? 'Starting the two versions uses none.' : 'Running the checks uses none, however often you do it.'}</p>
            <p class="muted">It can read this repository and write only in <code>.perspica/</code>. It can't run anything. You'll see the commands before perspica runs them.</p>
            ${over ? `<div class="size-note"><p>This change has <b>${cap.context_chars.toLocaleString()}</b> characters of changed code. By default it gets the first ${cap.context_budget.toLocaleString()} (${tokens(cap.context_budget)}) and can read the rest in the files.</p>
                <label class="check"><input type="checkbox" id="pw-full"> Send all of it (${tokens(cap.context_chars)})</label></div>` : ''}
            <details class="sent"><summary>What gets sent to Claude Code</summary><ul>
                <li>the files it reads in this repository, whole</li>
                ${only ? '' : `<li>the changed code, with the names and places of what changed</li>${asked ? `<li>your ${asked} prompt${pl(asked)} from the coding-agent session that made the change (turn off with <code>--no-sessions</code>)</li>` : ''}<li>the PR description or commit messages, if there are any</li>`}
            </ul></details>`,
        actions: [
            { label: 'Cancel' },
            { label: 'Copy a prompt instead', onClick: () => showPreviewPrompt(kind) },
            { label: only ? 'Find out' : 'Write checks', primary: true, onClick: () => {
                const m = document.getElementById('pw-model')?.value.trim() || cap.model;
                store.set('preview-write', { model: m });
                writeChecks(kind, m, !!document.getElementById('pw-full')?.checked);
            } },
        ],
    });
}

async function writeChecks(kind, model, full) {
    const had = B.data.plan?.checks.length || 0, prompt = previewPrompt(kind);
    B.writeError = null; B.error = null;
    B.data.writing = ['Getting ready', 0];
    drawPreview(); followWriting();
    try {
        const resp = await postJson('/api/preview/write', { model, prompt, full, only_start: kind === 'start' });
        if (!resp.ok) B.writeError = (await resp.json()).error;
    } catch (e) { B.writeError = String(e.message || e); }
    B.data.writing = null; B.editing = false; B.starting = null;
    await loadPreview();
    const n = (B.data.plan?.checks.length || 0) - (kind === 'more' ? had : 0);
    if (B.writeError) { if (S.area !== 'preview') toast('The checks weren\'t written. Preview says why.'); }
    else toast(kind === 'start' ? 'Claude Code found out how the app starts.' : `${n} check${pl(n)} written. ${B.data.plan_error ? 'The file needs a fix.' : 'Run them when you\'re ready.'}`, 'ok');
}

/** Keeps what it's doing up to date, also after the page was loaded again. */
function followWriting() {
    if (B.following) return;
    B.following = setInterval(async () => {
        const d = await fetch('/api/preview?brief').then(r => r.json()).catch(() => null);
        if (!d || !B.data.writing) { if (!B.data.writing) { clearInterval(B.following); B.following = null; } return; }
        if (!d.writing) { clearInterval(B.following); B.following = null; B.data.writing = null; loadPreview(); return; }
        B.data.writing = d.writing;
        const el = document.getElementById('b-writing');
        if (el) el.innerHTML = writingHtml();
    }, 1000);
}

function writingHtml() {
    const [doing, s] = B.data.writing;
    return `<span class="b-now">${esc(doing)}</span> <span class="muted">${clock(s)}</span>`;
}
const writingPage = () => `<div class="learn-empty"><h2>Claude Code is ${B.data.plan?.start || B.view !== 'app' ? 'writing the checks' : 'finding out how the app starts'}</h2><p id="b-writing" aria-live="off">${writingHtml()}</p>
    <p class="muted">It usually takes a few minutes. You can keep reviewing meanwhile.</p><div><button class="plain-btn" data-b="halt-writing">Stop</button></div></div>`;
const writeErrorHtml = () => {
    if (!B.writeError) return '';
    const [first, ...log] = B.writeError.split('\n');
    return `<p class="b-last${B.writeError === 'You stopped it.' ? '' : ' bad'}"><span class="ic">!</span><span>${esc(first)}</span></p>${log.join('').trim() ? `<pre class="b-error">${esc(log.join('\n').trim())}</pre>` : ''}`;
};

async function copyPlain(text) {
    try { await navigator.clipboard.writeText(text); toast('Copied.'); return true; } catch { toast('Clipboard unavailable'); return false; }
}

const toRepair = () => ordered().filter(it => it.flag === 'failed' || previewMark(it)?.v === 'check');

/** Why a check got through in neither version, with the errors of the page. They often say what a step waited for. */
function whyFailed(it) {
    const errors = [...new Set(it.after.problems || [])].filter(p => p !== it.after.stuck && !it.failed.includes(p)).slice(0, 3);
    return [it.failed, ...errors.map(p => `The page had an error: ${truncate(p, 400)}`)].join('\n');
}

/** The checks that got through in neither version or were called wrong themselves, for the agent to fix. */
function brokenChecks() {
    const all = toRepair().map(it => `## ${it.check.title}\n${it.failed ? whyFailed(it) : `This check is wrong.${previewMark(it).note ? ` ${previewMark(it).note}` : ''}`}\n${it.failed && it.after.kind === 'page' && it.after.text ? `The page said:\n${it.after.text.replace(/\n\s*\n/g, '\n').slice(0, 800)}\n` : ''}`);
    return `${all.length === 1 ? 'This check' : 'These checks'} in ${B.data.file} ${all.length === 1 ? 'doesn\'t' : 'don\'t'} work. The code from before the change and after it both ran. Fix the checks and not the code, and don't run them yourself.\n\n${all.join('\n')}`;
}

const calledWrong = () => ordered().filter(it => previewMark(it)?.v === 'no');

/** Saves the pictures of what was called wrong where the agent can open them. */
async function picturesForAgent() {
    const its = calledWrong().filter(it => it.pic?.boxes.length), checks = its.map(it => it.from_check ?? it.i);
    if (!its.length) return new Map();
    const r = await postJson('/api/preview/pictures', { checks }).then(r => r.ok ? r.json() : null).catch(() => null);
    return new Map(its.map((it, k) => [it, r?.pictures[k]]).filter(p => p[1]));
}

/** Everything marked as not wanted, for the agent to fix. */
function previewFeedback(pictures = new Map()) {
    const wrong = calledWrong();
    const how = c => (c.as ? `Signed in as ${c.as}. ` : '') + (c.request ? `${c.request.method || 'GET'} ${c.request.path}${c.request.body ? ` with ${JSON.stringify(c.request.body)}` : ''}` : c.page ? `Open ${c.page}${c.steps?.length ? `, then ${JSON.stringify(c.steps)}` : ''}` : `Run \`${c.command}\``);
    const words = html => { const d = document.createElement('div'); d.innerHTML = html; return d.textContent; };
    // One block for the same change in several checks, with the note from whichever has one.
    const firsts = wrong.filter(it => alike(it).filter(o => wrong.includes(o)).sort((a, b) => !!previewMark(b).note - !!previewMark(a).note)[0] === it);
    const blocks = firsts.map(it => {
        const also = alike(it).filter(o => o !== it && wrong.includes(o)).map(o => o.check.title);
        const edits = it.lines.filter(l => l[0] !== ' ').slice(0, 24).map(l => `  ${l[0]} ${l[1]}`).join('\n');
        const note = previewMark(it).note, fresh = it.after.problems.filter(p => !it.before.problems.includes(p));
        const shots = pictures.get(it), spots = it.pic?.boxes.slice(0, 6).map(([x, y, X, Y]) => `${x},${y} to ${X},${Y}`);
        return [`## ${it.check.title}`, it.check.asked && `I asked for: ${it.check.asked}`, note && `What I want: ${note}`, how(it.check), also.length && `The same change is in: ${also.join(', ')}.`,
            it.flag === 'missing' ? it.moves || it.shared ? words(it.summary) : it.varies ? 'This was meant to change. Apart from what varies each time, it does the same as before.' : 'This was meant to change, and it does the same as before.' : words(it.summary),
            edits && `What it did before (-) and does now (+):\n${edits}`,
            shots && `Look at ${shots[0]} (before) and ${shots[1]} (after). They differ at ${spots.join('; ')}, in pixels from the top left.`,
            it.after.error && `Now it fails with:\n${it.after.error}`, fresh.length && `New problems:\n${fresh.map(p => `- ${p}`).join('\n')}`,
            it.check.code?.length && `Probably in ${it.check.code.join(', ')}.`].filter(Boolean).join('\n') + '\n';
    });
    const right = B.items.filter(it => previewMark(it)?.v === 'ok').map(it => `- ${it.check.title}`);
    return `I ran the code from before and after this change. These came out in a way I don't want. Fix them.\n\n${blocks.join('\n')}${right.length ? `\nKeep these as they are now:\n${right.join('\n')}\n` : ''}`;
}

// --- Drawing ---

const withVaries = html => html.split(esc(VARIES)).join('<span class="varies" title="This differs each time it runs, even without the change">varies</span>');

/** What came out before and after, side by side like the pictures, with what's different marked. */
function sidesHtml(lines, context = 3, what = '', turned = false) {
    const rows = [];
    for (let i = 0; i < lines.length;) {
        if (lines[i][0] === ' ') { rows.push([lines[i][1], lines[i][1]]); i++; continue; }
        const was = [], is = [];
        for (; i < lines.length && lines[i][0] !== ' '; i++) (lines[i][0] === '-' ? was : is).push(lines[i][1]);
        for (let k = 0; k < Math.max(was.length, is.length); k++) rows.push([was[k], is[k]]);
    }
    const differs = ([a, b]) => a !== b, some = rows.some(differs), names = namesValues(lines);
    // When all of a side is different, marking every line of it points at nothing.
    const plain = at => { const own = rows.filter(r => r[at]?.trim()); return own.length > 1 && own.every(differs); };
    const keep = rows.map((_, i) => !some || rows.length <= 16 || rows.slice(Math.max(0, i - context), i + context + 1).some(differs));
    const side = at => {
        if (turned) { const own = lines.filter(l => l[0] !== '-+'[1 - at]).map(l => l[1]); return `<div class="b-out">${own.slice(0, 12).map(l => lineHtml(l, null, false)).join('')}${own.length > 12 ? `<div class="gap">${own.length - 12} more lines</div>` : ''}</div>`; }
        let out = '', hidden = 0, shown = 0;
        const all = plain(at);
        const gap = () => { if (hidden) out += `<div class="gap">${hidden} line${pl(hidden)} the same</div>`; hidden = 0; };
        rows.forEach((r, i) => {
            if (!keep[i]) { hidden++; return; }
            if (++shown > 400) return;
            gap();
            out += lineHtml(r[at], differs(r) && !all ? r[1 - at] ?? '' : null, names);
        });
        gap();
        return `<div class="b-out${names ? ' named' : ''}">${out}${shown > 400 ? `<div class="gap">${shown - 400} more lines</div>` : ''}</div>`;
    };
    if (!some) return `<div class="b-shots one"><figure><figcaption>Before and after${what}</figcaption>${side(1)}</figure></div>`;
    return `<div class="b-shots"><figure><figcaption>Before${what}</figcaption>${side(0)}</figure><figure><figcaption>After${what}</figcaption>${side(1)}</figure></div>`;
}

/** One version's output by itself. */
const oneHtml = (lines, label) => `<div class="b-shots one"><figure><figcaption>${label}</figcaption><div class="b-out${namesValues(lines.map(l => [' ', l])) ? ' named' : ''}">${lines.map(l => lineHtml(l, null, namesValues(lines.map(l => [' ', l])))).join('')}</div></figure></div>`;

/** Whether most lines are a name and its value, which read better as a list than as code. */
const namesValues = lines => { const said = lines.filter(l => l[1].trim()); return said.length > 0 && said.filter(l => LABELED.test(l[1])).length >= said.length / 2; };

/** A line of output. `other` is the line in its place in the other version, when that's different. */
function lineHtml(line, other, names) {
    if (line === undefined) return '<div class="none"> </div>';
    const m = names && LABELED.exec(line), o = m && other && LABELED.exec(other), text = m ? m[3] : line, than = o && o[2] === m[2] ? o[3] : other;
    let html = esc(text);
    if (other !== null && text.trim()) {
        const lead = text.length - text.trimStart().length, [p, q] = than && !m ? parting(text, than) : [0, 0], [from, to] = (p + q) * 3 > text.length ? [p, text.length - q] : [lead, text.length];
        html = `${esc(text.slice(0, from))}<mark>${esc(text.slice(from, to))}</mark>${esc(text.slice(to))}`;
    }
    html = withVaries(html);
    return m ? `<div style="padding-left:${Math.min(8, m[1].length)}ch"><span class="k">${esc(m[2])}</span><span>${html}</span></div>` : `<div>${html || ' '}</div>`;
}

/** The part of a page worth showing: what's marked and some room around it, or all of it when that's most of the page. */
function partOf({ pic, before, after }) {
    const [W] = pic.size, H = pic.used, area = pic.boxes.reduce((n, [x, y, X, Y]) => n + (X - x) * (Y - y), 0);
    if (!pic.boxes.length || before.status !== after.status || area > W * H * .4) return null;
    // On a wide page, a strip as wide as the page. Cut at the sides, nobody knows which screen it is or whose number that was.
    if (W > 760) {
        const most = W * .45, strip = boxes => { const y0 = Math.min(...boxes.map(b => b[1])), y1 = Math.max(...boxes.map(b => b[3])), h = Math.min(H, Math.max(W * .2, y1 - y0 + 110)); return { x: 0, y: Math.max(0, Math.min(H - h, (y0 + y1) / 2 - h / 2)), w: W, h }; };
        const all = strip(pic.boxes);
        // Marks further apart than that leave some out, so it's where most of them are.
        const near = pic.boxes.map(b => pic.boxes.filter(o => o[1] >= b[1] && o[3] <= b[1] + most - 110)).sort((a, b) => b.length - a.length)[0];
        const part = all.h <= most ? all : near.length ? strip(near) : { ...strip([pic.boxes[0]]), h: Math.min(H, most) };
        return part.h > H * .85 ? null : { ...part, rest: pic.boxes.filter(b => b[3] <= part.y || b[1] >= part.y + part.h).length };
    }
    const around = boxes => {
        const at = k => boxes.map(b => b[k]), x0 = Math.min(...at(0)), y0 = Math.min(...at(1)), x1 = Math.max(...at(2)), y1 = Math.max(...at(3));
        const w = Math.min(W, Math.max(560, x1 - x0 + 160)), h = Math.min(H, Math.max(150, y1 - y0 + 90));
        const mid = (a, b, size, all) => Math.max(0, Math.min(all - size, (a + b) / 2 - size / 2));
        return { x: mid(x0, x1, w, W), y: mid(y0, y1, h, H), w, h };
    };
    // Marks far apart leave mostly empty page between them. Then it's the largest, and the ones beside it.
    let part = around(pic.boxes);
    const largest = around([[...pic.boxes].sort((a, b) => (b[2] - b[0]) * (b[3] - b[1]) - (a[2] - a[0]) * (a[3] - a[1]))[0]]);
    if (part.w > 760 && largest.w < part.w * .75) part = largest;
    if (part.w * part.h > W * H * .5) return null;
    const inside = ([x, y, X, Y]) => x < part.x + part.w && X > part.x && y < part.y + part.h && Y > part.y;
    return { ...part, rest: pic.boxes.filter(b => !inside(b)).length };
}

function shotsHtml(it) {
    const { pic } = it, i = it.i, img = (o, label) => `<img src="data:image/png;base64,${o.image}" alt="${label}" draggable="false">`;
    if (!pic) return `<div class="b-shots"><figure><figcaption>After</figcaption><div class="b-shot"><div>${img(it.after, 'After')}</div></div></figure></div>`;
    const [W, H] = pic.size, part = partOf(it), how = B.pick[i] || (part ? 'part' : 'whole');
    // An outline around everything points at nothing.
    const most = pic.boxes.reduce((n, [x, y, X, Y]) => n + (X - x) * (Y - y), 0) > W * pic.used * .4 || it.before.status !== it.after.status;
    const boxes = most ? '' : pic.boxes.map(([x, y, X, Y]) => `<i class="b-box" style="left:${x / W * 100}%;top:${y / H * 100}%;width:${(X - x) / W * 100}%;height:${(Y - y) / H * 100}%"></i>`).join('');
    const pill = (k, l) => `<button class="pill-btn${how === k ? ' active' : ''}" data-b="view" data-i="${i}" data-how="${k}" aria-pressed="${how === k}">${l}</button>`;
    const bar = part && i !== -1 ? `<span class="tools-spacer"></span><div class="b-how-shown"><div class="pill-group" role="group" aria-label="How the pictures are shown">${pill('part', 'What\'s different')}${pill('whole', 'Whole page')}</div>${how === 'part' && part.rest ? `<span class="muted b-rest">${part.rest} more place${pl(part.rest)} on the page</span>` : ''}</div>` : '';
    const v = how === 'part' && part || { x: 0, y: 0, w: W, h: pic.used }, long = v.h > v.w * .9;
    const side = (o, label, more) => `<figure><figcaption>${label}${more || ''}</figcaption><div class="b-shot${long ? ' long' : ''}"${long ? ' tabindex="0"' : ` style="aspect-ratio:${v.w}/${v.h};max-width:${Math.round(v.w * 1.15)}px"`} data-b="zoom" data-i="${i}" data-side="${label}" title="Show it full size"><div style="width:${W / v.w * 100}%;margin-left:${-v.x / v.w * 100}%;margin-top:${-v.y / v.w * 100}%">${img(o, label)}${boxes}</div></div></figure>`;
    const wide = v.w > 760 && v.w > v.h * 1.3;
    return `<div class="b-shots${wide ? ' wide' : ''}">${side(it.before, 'Before', wide && bar)}${side(it.after, 'After', !wide && bar)}</div>`;
}

/** What a picture belongs to: a check, the answer in the API view, or "3/1" for check 3 after its second step. */
function shotOf(id) {
    const [i, n] = String(id).split('/').map(Number), it = B.items[i];
    if (i < 0) return { ...B.reply, ...B.reply.cmp, i };
    if (n === undefined) return it;
    return { i: id, pic: it.apart.find(a => a.n === n).pic, before: { image: it.before.shots[n] }, after: { image: it.after.shots[n] }, check: { title: `${it.check.title}, after step ${n + 1}` } };
}

/** One picture at its real size. Space goes between before and after, in the same place. */
function zoomShot(i, side) {
    const it = shotOf(i), el = document.createElement('div');
    el.id = 'b-zoom'; el.tabIndex = -1; el.setAttribute('role', 'dialog'); el.setAttribute('aria-label', it.check?.title || 'Picture');
    const back = document.activeElement, close = () => { el.remove(); back?.focus?.({ preventScroll: true }); };
    const flip = to => { side = to; el.querySelectorAll('[data-side]').forEach(b => b.classList.toggle('active', b.dataset.side === side)); el.querySelectorAll('img').forEach(m => { m.hidden = m.alt !== side; }); };
    el.innerHTML = `<div class="bar"><div class="pill-group" role="group" aria-label="Version"><button class="pill-btn" data-side="Before">Before</button><button class="pill-btn" data-side="After">After</button></div><span class="muted">Press space to switch</span><span class="tools-spacer"></span><button class="plain-btn" data-close>Close</button></div><div class="pic"><img alt="Before" src="data:image/png;base64,${it.before.image}"><img alt="After" src="data:image/png;base64,${it.after.image}"></div>`;
    el.addEventListener('click', e => { const to = e.target.dataset.side; if (to) flip(to); else if (e.target.dataset.close !== undefined || !e.target.closest('.bar, img')) close(); else if (e.target.matches('img')) flip(side === 'Before' ? 'After' : 'Before'); });
    el.addEventListener('keydown', e => { e.stopPropagation(); if (e.key === 'Escape') close(); else if (e.key === ' ') { e.preventDefault(); flip(side === 'Before' ? 'After' : 'Before'); } });
    document.body.append(el); flip(side); el.focus();
    const b = it.pic?.boxes[0];
    if (b) el.querySelector('.pic').scrollTo(Math.max(0, b[0] - 200), Math.max(0, b[1] - 160));
}

/** Says what the text of a result is, since it isn't code and isn't the app's screen either. */
const whatItIs = c => c?.command ? '<span class="muted">what the script printed</span>' : c?.request ? `<span class="muted">the answer to ${esc(bareWay(c))}</span>` : '';

function outputHtml(it) {
    const pictures = it.before.image && it.after.image, fold = (label, html) => `<details class="b-words"><summary>${label}</summary>${html}</details>`;
    if (it.failed) return `<pre class="b-error">${esc(whyFailed(it))}</pre>${it.after.image ? fold('Where it stopped', shotsHtml({ ...it, pic: null })) : ''}`;
    if (it.after.error) return `<pre class="b-error">${esc(it.after.error)}</pre>${it.before.error ? '' : fold('What it did before', it.before.image ? `<div class="b-shots"><figure><div class="b-shot"><div><img src="data:image/png;base64,${it.before.image}" alt="Before"></div></div></figure></div>` : oneHtml(linesOf(it.before).slice(0, 60), 'Before'))}`;
    const edits = it.lines.some(l => l[0] !== ' '), what = whatItIs(it.check), whole = () => sidesHtml(it.lines.slice(0, 60).map(l => [' ', l[1]]), 3, what);
    if (pictures) return (it.pic?.boxes.length || edits ? shotsHtml(it) : fold('The page', shotsHtml(it))) + (edits ? fold('What the page says', sidesHtml(it.lines, 1)) : '');
    if (it.before.error) return `<pre class="b-error">Before: ${esc(it.before.error)}</pre>` + whole();
    return edits ? (it.unsteady ? '<p class="muted b-real">The order is different every time, so this only has what came or went.</p>' : '') + sidesHtml(it.lines, 3, what, it.turned) : it.lines.length ? (it.flag === 'missing' ? whole() : fold('What came out', whole())) : '';
}

// What each group is called.
const FLAG = {
    broke: 'Broken', unexpected: 'Unexpected differences', stopped: 'Steps the new version can\'t finish', missing: 'Expected differences that are missing', differs: 'Differences nobody asked about',
    planned: 'Differences you asked for', failed: 'Couldn\'t be checked', same: 'The same as before',
};
/** Whoever reads a saved page isn't the one who asked. */
const flagName = f => S.static && { planned: 'Expected differences', differs: 'Other differences' }[f] || FLAG[f];
const MARKS = { ok: 'You said it\'s fine', no: 'You said it\'s wrong', check: 'The check is wrong' };
const wayOf = c => (c.as ? `as ${c.as}, ` : '') + bareWay(c);
const bareWay = c => c.request ? `${(c.request.method || 'GET').toUpperCase()} ${c.request.path}` : c.page ? `${c.page}${c.steps?.length ? ` and ${c.steps.length} step${pl(c.steps.length)}` : ''}` : c.command;

/** The check to try for a result. One for several pages is about the first of them. */
const tried = it => it.pages ? (B.data.plan?.checks || []).find(c => c.page && it.pages.includes(c.title)) || it.check : it.check;

/** The words a selector has for what it finds, or the selector. */
function plainName(sel) {
    const words = [...sel.matchAll(/:has-text\(\s*(["'])(.*?)\1\s*\)/g)].at(-1)?.[2] || sel.match(/(?:^|>>\s*)text=(["']?)(.*?)\1(?:\s*>>\s*nth=-?\d+)?$/)?.[2] || sel.match(/\[(?:aria-label|placeholder|title|alt|value)[*^$~|]?=\s*["']?([^"'\]]+)/)?.[1];
    if (words) return `<b>${esc(words)}</b>`;
    // Only the end of it says what's clicked. What comes before is where that is.
    const end = sel.replace(/\s*>\s*/g, ' ').trim().match(/(?:\[[^\]]*\]|\([^)]*\)|\S)+$/)?.[0] || sel;
    const name = end.match(/\[name[*^$~|]?=\s*["']?([^"'\]]+)/)?.[1] || end.match(/#([\w-]+)/)?.[1];
    return name ? `<b>${esc(name.replace(/^id_/, '').replace(/[-_]+/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase())}</b>` : `<code>${esc(end)}</code>`;
}
const plainStep = s => s.click ? `Click ${plainName(s.click)}` : s.fill ? `Fill in ${plainName(s.fill)} with <b>${esc(s.with || 'nothing')}</b>` : s.press ? `Press <b>${esc(s.press)}</b>` : s.wait ? plainName(s.wait).startsWith('<code>') ? 'Wait for the page' : `Wait for ${plainName(s.wait)}` : 'Run a command';
/** Why a step didn't work, with what it looked for in words. */
const plainStuck = why => { const m = why.match(/^(There's no )(.+)( to (?:click|fill in)\.)$/s) || why.match(/^()(.+)( never appeared\.)$/s); return m ? m[1] + plainName(m[2]) + m[3] : `<code>${esc(truncate(why, 90))}</code>${fullStop(truncate(why, 90))}`; };
/** What to put after someone else's words, when they don't end a sentence and more may follow. */
const fullStop = words => /[.!?…]$/.test(words.trim()) ? '' : '.';

/** The check that's open beside the app or the request, with its question. */
function tryHtml(c) {
    const it = B.items.find(i => i.check.title === c.title && i.flag !== 'same' && i.flag !== 'failed'), m = it && previewMark(it), steps = c.steps || [];
    const mark = (v, label) => `<button class="pill-btn${m?.v === v ? ` on ${v}` : ''}" data-b="${v}" data-i="${it.i}" aria-pressed="${m?.v === v}">${label}</button>`;
    return `<div class="b-try">${c.about ? `<p>${esc(c.about)}</p>` : ''}
        ${steps.length ? `<ol class="b-steps">${steps.map(s => `<li>${plainStep(s)}</li>`).join('')}</ol><button class="plain-btn" data-b="${B.took ? 'try' : 'take'}" data-title="${esc(c.title)}">${B.took ? 'Start over' : 'Do the steps for me'}</button>` : ''}
        ${it ? `<div class="b-ask"><span>${it.flag === 'missing' ? it.moves || it.shared ? 'Is it different the way you want?' : 'The checks found no difference here. Is that fine?' : 'Is the saved difference what you want?'} <button class="link-btn" data-b="goto" data-i="${it.i}">See it</button></span><div class="pill-group b-verdict" role="group" aria-label="Is the saved difference what you want?">${mark('ok', 'Yes')}${mark('no', 'No')}</div></div>` : ''}
        ${it && B.data.earlier ? '<p class="b-stale">The app is on newer code than this result.</p>' : ''}</div>`;
}

/** Opens a check's page in both versions, signed in as whoever does it, for someone to take its steps. */
function tryCheck(title, take = false) {
    const c = (B.data.plan?.checks || []).find(c => c.title === title);
    if (!c) { toast('That check isn\'t in the file anymore.'); return; }
    // Remembered from here, since App may be loading this page again right now.
    B.pressed = take && title === B.trying;
    const go = () => { B.pressed = false; openApp({ page: c.page, who: c.as || '', check: title, take }); };
    // A step can run a command, which has to be agreed to like the checks are.
    clearing(take ? 'Clear and do the steps' : 'Clear and try it', () => take && c.steps.some(s => s.command) ? runDialog(false, go) : go());
}

/** What a check did, for someone who didn't write it. */
function howHtml(it) {
    const c = it.check, code = s => `<code>${esc(s)}</code>`;
    if (it.pages) return '';
    const step = s => s.click ? `Click ${code(s.click)}` : s.fill ? `Type ${code(s.with || '')} in ${code(s.fill)}` : s.press ? `Press ${code(s.press)}` : s.wait ? `Wait for ${code(s.wait)}` : `Run ${code(s.command || '')}`;
    const at = it.after.stuck && !it.before.stuck ? it.after.stuck_at : -1;
    const script = (B.data.scripts || []).find(([name]) => c.command?.includes(name));
    const list = script ? `<pre>${esc(script[1].slice(0, 6000))}</pre>` : c.steps?.length ? `<ol>${c.steps.map((s, i) => `<li${i === at ? ' class="stuck"' : ''}>${step(s)}${i === at ? '. The new version stops here.' : ''}${stepShots(it, i)}</li>`).join('')}</ol>`
        : c.request?.body != null ? `<pre>${esc(typeof c.request.body === 'string' ? c.request.body : JSON.stringify(c.request.body, null, 2))}</pre>` : '';
    const apart = it.apart?.length ? `<span class="b-apart">They look different after step ${it.apart[0].n + 1}</span>` : '', ran = c.command || c.request ? `<pre>${esc(wayOf(c))}</pre>` : `<p>Open ${code(c.page)}${c.as ? ` signed in as ${esc(c.as)}` : ''}${c.steps?.length ? ', then' : ''}</p>`;
    return `<details class="b-how"><summary>How this was checked${apart}</summary>${ran}${list}${it.check.code?.length ? `<p>Code behind it ${codeLinks(it)}</p>` : ''}${!S.static && it.flag !== 'same' && it.flag !== 'failed' ? `<p><button class="link-btn" data-b="check" data-i="${it.i}" title="The code is fine, and what it tried or expected isn't">${previewMark(it)?.v === 'check' ? 'The check is fine' : MARKS.check}</button></p>` : ''}</details>`;
}

/** The two versions after a step, open for the first one where they differ. */
function stepShots(it, n) {
    const k = it.apart?.findIndex(a => a.n === n) ?? -1;
    if (k < 0) return '';
    const html = shotsHtml(shotOf(`${it.i}/${n}`));
    // Not when it only shows what the last picture shows too.
    return k || JSON.stringify(it.apart[0].pic.boxes) === JSON.stringify(it.pic?.boxes) ? `<details class="b-words"><summary>How it looked after step ${n + 1}</summary>${html}</details>` : html;
}

function codeLinks(it) {
    const paths = [];
    const links = (it.check.code || []).map(name => {
        const step = S.data.cross_file.reading_order.find(s => s.name === name || s.name.split('.').pop() === name) || null;
        const e = [...E.values()].find(e => e.path && (step ? step.entry_ids.includes(e.id) : e.text.includes(name)));
        return e ? `<button class="code-link" data-goto="${esc(e.path)}:${e.line}" title="${esc(e.path)}:${e.line}, in Review"><code>${esc(name)}</code></button>` + (paths.push(e.path), '') : `<code>${esc(name)}</code>`;
    });
    // Said once when they're all in the same file.
    const file = paths.length === links.length && new Set(paths).size === 1 ? `<span class="b-file">${esc(baseName(paths[0]))}</span>` : '';
    return links.length ? `<span class="b-code">${links.join(' ')}${file}</span>` : '';
}

/** What needs a look is open. The rest is a line each, until it's opened. */
function isOpen(it) {
    if (B.open[it.key] !== undefined) return B.open[it.key];
    if (previewMark(it)) return false;
    if (wrongBefore(it)) return true;
    if (['same', 'failed'].includes(it.flag) || alike(it)[0] !== it) return false;
    if (it.flag !== 'planned' || it.error) return true;
    const all = ordered();
    return !all.some(o => RANK[o.flag] < RANK.planned) && all.indexOf(it) < 3;
}

/** The line of an error that says the most, which in a traceback is the last one. */
const gist = e => { const ls = e.split('\n').map(l => l.trim()).filter(Boolean); return ls.findLast(l => /^[\w.]*(Error|Exception|Interrupt)\b|^panic: |panicked at/.test(l)) || ls[0] || ''; };

function cardHtml(it) {
    const m = previewMark(it), c = it.check, open = isOpen(it), same = alike(it), last = wrongBefore(it);
    const line = last ? 'You said No to this last time.' : it.error && same[0] !== it && !it.pic?.boxes.length ? `The same new error as in ${esc(same[0].check.title)}` : it.error ? `New error on the page: <code>${esc(truncate(it.error, 90))}</code>` : it.failed ? esc(gist(it.failed)) : same[0] !== it ? `The same change as in ${esc(same[0].check.title)}` : it.summary || (it.flag === 'missing' ? 'It works the same as before the change.' : '');
    const asks = !S.static && it.flag !== 'same' && it.flag !== 'failed', others = same.filter(o => o !== it).map(o => o.check.title);
    const mark = (v, label) => `<button class="pill-btn${m?.v === v ? ` on ${v}` : ''}" data-b="${v}" data-i="${it.i}" aria-pressed="${m?.v === v}"${m?.v === v ? ' title="Press again to undo"' : ''}>${label}</button>`;
    const head = `<header><button class="b-fold" data-b="fold" data-i="${it.i}" aria-expanded="${open}"><span class="chev"></span><h3>${esc(c.title)}</h3>${open ? '' : `<span class="b-short">${line}</span>`}</button>${m ? `<span class="b-off ${m.v}">${MARKS[m.v]}</span>` : ''}</header>`;
    if (!open) return `<article class="b-card folded${m ? ' marked' : ''}" id="b-${it.i}">${head}</article>`;
    const say = html => html.trim() && `<div class="b-say">${html}</div>`;
    const note = (html, bad) => `<p class="b-last${bad ? ' bad' : ''}"><span class="ic">!</span><span>${html}</span></p>`;
    return `<article class="b-card${m ? ' marked' : ''}" id="b-${it.i}">
        ${head}
        ${say(`${c.about ? `<p class="b-about">${esc(c.about)}</p>` : ''}${c.asked ? `<p class="b-asked">You asked for: ${esc(c.asked)}</p>` : it.flag === 'unexpected' ? '<p class="b-asked">This was meant to stay as it was.</p>' : ['missing', 'stopped'].includes(it.flag) ? '<p class="b-asked">This was meant to be different.</p>' : ''}${it.error ? note(`New error on the page: <code>${esc(truncate(it.error, 240))}</code>`, true) : ''}
        ${it.summary || it.flag === 'missing' ? `<p class="b-sum">${it.summary || (it.varies ? 'Apart from what varies each time, it works the same as before the change.' : 'It works the same as before the change.')}</p>` : ''}
        ${last ? note(`You said No to this last time${last.note ? `, and wrote “${esc(last.note)}”` : ''}. ${it.flag === 'same' ? 'The difference is gone.' : it.flag === 'missing' ? '' : 'It does something else now.'} <button class="link-btn" data-b="seen" data-i="${it.i}">Got it</button>`) : ''}
        ${m?.v === 'no' && B.data.results.saved_at > m.at ? note('It still does what it did when you called it wrong.') : ''}
        ${it.flag !== 'failed' && c.command && it.before.status && it.before.status === it.after.status ? note(`It ends with ${it.after.status} in both versions, which usually means it went wrong.`) : ''}
        ${it.pages ? `<p class="muted b-real">On ${andList(it.pages.map(t => `“${esc(t)}”`), 8)}.${it.meant?.length ? ` ${S.static ? 'It was expected' : 'You asked for it'} on ${andList(it.meant.map(t => `“${esc(t)}”`), 8)}.` : ''}</p>` : ''}`)}
        ${outputHtml(it)}
        ${asks ? `<div class="b-ask"><span>${it.flag === 'missing' && !it.moves && !it.shared ? 'Nothing is different here. Is that fine?' : 'Is this what you want?'}</span><div class="pill-group b-verdict" role="group" aria-label="Is this what you want?">${mark('ok', 'Yes')}${mark('no', 'No')}</div>${others.length ? `<span class="muted" title="${esc(others.join('\n'))}">Your answer also covers ${others.length === 1 ? `“${esc(truncate(others[0], 48))}”` : `${others.length} other checks`}</span>` : ''}</div>` : ''}
        ${m && m.v !== 'ok' ? `<input class="b-note" data-note="${it.i}" placeholder="${m.v === 'no' ? 'What should it do instead?' : 'What\'s wrong with the check?'} (optional)" value="${esc(m.note || '')}" aria-label="${m.v === 'no' ? 'What should it do instead?' : 'What\'s wrong with the check?'}">` : ''}
        ${howHtml(it)}
        ${S.static ? '<footer></footer>' : `<footer>
            ${c.request ? `<button class="link-btn" data-b="edit" data-i="${it.i}" title="Fills it in there. You send it">Try it in API</button>` : ''}
            ${c.page ? `<button class="link-btn" data-b="try" data-title="${esc(tried(it).title)}" title="Opens it in both versions, for you to do the steps">Try it in the app</button>` : ''}
        </footer>`}
    </article>`;
}

/** The answer in one line. */
function verdict() {
    // What was looked at and is fine doesn't count any more.
    const n = f => B.items.filter(i => i.flag === f && !['ok', 'check'].includes(previewMark(i)?.v)).length, say = [], wrong = B.items.filter(i => previewMark(i)?.v === 'no').length;
    if (Object.keys(S.progress.preview || {}).length && B.items.some(previewMark) && !previewOpen().length) return wrong ? `That's all of them, and ${wrong} ${wrong === 1 ? 'is' : 'are'} wrong` : 'That\'s all of them, and you\'re fine with everything';
    if (n('broke')) say.push(`${n('broke')} ${n('broke') === 1 ? 'thing is' : 'things are'} broken`);
    if (n('unexpected')) say.push(`${n('unexpected')} unexpected difference${pl(n('unexpected'))}`);
    if (n('stopped')) say.push(`${n('stopped')} check${pl(n('stopped'))} the new version can't finish`);
    if (n('missing')) say.push(`${n('missing')} expected difference${pl(n('missing'))} missing`);
    if (say.length) return andList(say);
    if (n('differs')) return S.static ? `${n('differs')} difference${pl(n('differs'))}` : `${n('differs')} difference${pl(n('differs'))} nobody asked about`;
    const errors = B.items.filter(i => i.flag === 'planned' && i.error && !previewMark(i)).length;
    const all = S.static ? 'Every difference was expected' : 'Every difference was asked for';
    if (n('planned')) return errors ? `${all}, but ${errors === 1 ? 'one page has' : `${errors} pages have`} a new error` : all;
    if (!n('failed')) return 'It all works the same as before';
    return n('same') ? `${n('failed')} check${pl(n('failed'))} didn't work, and the rest is the same as before` : 'None of the checks worked';
}

/** What an error comes down to, and the rest of it to read. */
function errorParts() {
    const e = B.error || B.data.plan_error;
    if (!e) return null;
    const [first, ...rest] = e.split('\n'), m = first.match(/^(.*?[^.\d]\.)(?:\s+(.*))?$/);
    return B.error ? { title: m ? m[1].replace(/\.$/, '') : first, more: m?.[2] || '', log: rest.join('\n').trim() } : { title: 'The checks can\'t be read', more: first, log: rest.join('\n').trim() };
}

/** An error, and what to do about it. `actions` come first, since trying again is what most need. */
function errorHtml(actions = '<button class="accent-btn" data-b="run">Run all checks again</button>', after = '') {
    const e = errorParts();
    if (!e) return '';
    const failed = B.error && B.error !== 'You stopped it.';
    return `<section class="b-failed"><h2>${esc(e.title)}</h2>${e.more ? `<p>${esc(e.more)}</p>` : ''}${e.log ? `<pre class="b-error">${esc(e.log)}</pre>` : ''}
        <div class="b-actions">${B.error ? actions : ''}${failed || !B.error ? '<button class="plain-btn" data-b="fix-plan">Copy as a prompt…</button>' : ''}${after}</div></section>`;
}

const clock = s => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
const PHASES = [['Copy both versions', /^(Getting ready|Copying)/], ['Set up the old one', /^Setting up the old/], ['Set up the new one', /^Setting up the new/],
    ['Try the old one', /^(Starting|Trying) the old version(?! again)/], ['Try the old one again, to see what varies by itself', /^(Starting|Trying) the old version again/], ['Try the new one', /^(Starting|Trying) the new version/]];

function runningHtml() {
    if (B.onlyStart) return `<h2>Starting both versions</h2><p class="b-now">${esc(B.data.step)}</p><p class="muted">No checks are run. You can keep reviewing meanwhile.</p>`;
    const at = Math.max(0, PHASES.findIndex(p => p[1].test(B.data.step)));
    const detail = B.data.step.replace(/^[^:]*?(, \d+ of \d+)?: /, (_, n) => n ? `${n.slice(2)}, ` : '');
    return `<h2>${B.view === 'checks' ? 'Running the checks' : 'The checks are using both versions'}</h2><ol class="b-phases">${PHASES.map((p, i) => `<li class="${i < at ? 'done' : i === at ? 'now' : ''}">${p[0]}${i === at && detail !== B.data.step ? `<span class="muted">${esc(detail)}</span>` : ''}</li>`).join('')}</ol>
        <p class="muted">${B.data.results ? `Last time it took ${clock(B.data.results.seconds)}. ` : ''}${B.view === 'checks' ? 'You can keep reviewing meanwhile.' : 'You can use them when the checks are done.'}</p>`;
}

/** What can be done with both versions, beside View. It has words only for what the page itself doesn't show. */
function stateHtml() {
    const d = B.data, btn = (act, label, title) => `<button class="ghost-btn" data-b="${act}" title="${title}">${label}</button>`;
    if (!d || d.unavailable) return '';
    if (d.step) {
        const m = d.step.match(/^(?:Starting|Trying) the (old|new) version( again)?, (\d+) of (\d+)/);
        const what = m ? `${m[1] === 'old' ? 'Old' : 'New'} version${m[2] ? ' again' : ''}, check ${m[3]} of ${m[4]}` : d.step.split(': ')[0].replace(/^Setting up/, 'Building');
        return `<span>${esc(what)}</span><span class="time">${clock(d.seconds || 0)}</span>${btn('halt', 'Stop', B.onlyStart ? 'Stop starting them' : 'Stop the checks')}`;
    }
    if (isLost()) return '<span>perspica isn\'t running</span>';
    // They may be starting again for what was just asked. The panes say how that goes.
    if (B.opening) return btn('halt', 'Stop', 'Stop both versions');
    if (!isUp()) return '';
    const unseen = downNow().filter(i => B.view === 'checks' || B.view === 'app' && B.show === ['after', 'before'][i]);
    const said = unseen.length ? `<span>${unseen.length > 1 ? 'Both versions' : `The ${NAMES[unseen[0]]}`} stopped</span>` : '';
    return said + (B.view === 'checks' ? btn('stop', 'Stop both versions', 'They\'re running, for you to use in App')
        : btn('start', 'Start fresh', 'Start both again with fresh data. It clears what you did in them and never changes the results') + btn('stop', 'Stop', 'Stop both versions'));
}
function renderState() {
    const el = document.getElementById('preview-state'), html = stateHtml();
    el.classList.toggle('hidden', !html);
    // Only its words change while something runs, so the button under the pointer stays.
    if (el.innerHTML !== html) { const at = el.contains(document.activeElement) && document.activeElement.dataset.b; el.innerHTML = html; if (at) el.querySelector(`[data-b="${at}"]`)?.focus(); }
}

const mustBuild = () => B.data.build?.[0].some(Boolean);
/** What's in for whoever starts them when they have to be built. */
function buildNote() {
    if (!mustBuild()) return '';
    const [[old, now], took] = B.data.build, n = Math.max(1, took ?? 0);
    const long = took == null ? '' : `, which took about ${n < 90 ? `${n} second${pl(n)}` : `${Math.round(n / 60)} minutes`} last time`;
    return `This builds ${old && now ? 'them' : now ? 'the new version' : 'the old version'} first${long}.`;
}

const isUp = () => !!B.data?.ports;
const isLost = () => B.missed > 1;
/** The versions that stopped by themselves while they were up: 0 for the old one, 1 for the new one. */
const downNow = () => isUp() ? [0, 1].filter(i => B.data.down?.[i] != null) : [];
const NAMES = ['old version', 'new version'];

/** What to say in place of a version that stopped. */
function downHtml(i) {
    if (isLost()) return '<h2>perspica isn\'t running anymore</h2><p>Both versions stopped with it. Start perspica again in your terminal, and this page goes on by itself.</p>';
    if (!downNow().includes(i)) return '';
    const log = B.data.down[i].trim();
    return `<h2>The ${NAMES[i]} stopped</h2><p>${log ? 'It ended by itself. This is the last it printed.' : 'It ended by itself, without printing anything.'}</p>${log ? `<pre class="b-error">${esc(log)}</pre>` : ''}
        <div class="b-actions"><button class="accent-btn" data-b="start">Start both again</button>${i ? '<button class="plain-btn" data-b="fix-down">Copy as a prompt…</button>' : ''}</div>`;
}

/** Puts that where the version was, and leaves the other one as it is. */
function renderDown() {
    renderState();
    document.querySelectorAll('#preview-app figure').forEach((f, i) => {
        const el = f.querySelector('.b-down'), html = downHtml(i);
        if (el.dataset.html !== html) { el.dataset.html = el.innerHTML = html; el.hidden = !html; fitFrames(); }
    });
    const el = document.getElementById('b-down'), html = isLost() ? downHtml(0) : [0, 1].map(downHtml).join('');
    if (el && el.dataset.html !== html) { el.dataset.html = el.innerHTML = html; el.hidden = !html; }
}

/** Looks whether both versions and perspica itself are still there. */
async function lookAgain() {
    if (S.area !== 'preview' || document.hidden || !B.data || B.data.step || B.opening || B.stopping) return;
    const was = B.data, turn = B.turn, d = await fetch('/api/preview?brief').then(r => r.json()).catch(() => null);
    // Something began meanwhile, and says itself how that goes.
    if (B.data !== was || was.step || B.opening || turn !== B.turn) return;
    if (!d) { B.missed++; if (isLost()) renderDown(); return; }
    const back = isLost();
    B.missed = 0;
    if (isUp() && !d.ports && !d.step) {
        Object.assign(B, { urls: null, error: null, wentOff: back ? 'They stopped when perspica did.' : 'They were stopped from another window.' });
        await loadPreview();
        return;
    }
    // Another window started them, or is doing it now.
    if (String(d.ports) !== String(was.ports)) { B.error = null; await loadPreview(); return; }
    if (back || JSON.stringify(d.down) !== JSON.stringify(was.down)) { was.down = d.down; renderDown(); }
    if (!was.writing && (d.plan_id !== was.plan_id || d.writing || d.plan_error !== was.plan_error)) { B.error = null; await loadPreview(); }
}
const checksOf = key => (B.data?.plan?.checks || []).filter(c => c[key]);
const bare = path => path.split(/[?#]/)[0];
const verbOf = r => (r.method || 'GET').toUpperCase();

const fromCheck = c => c && { request: c.request, as: c.as };

/** Every endpoint worth offering: what the change can reach first, then what else the checks use. */
function endpoints() {
    const isPage = e => e.method === 'GET' && checksOf('page').some(c => pathPattern(e.path).test(bare(c.page)));
    const reached = endpointsTouched().filter(e => !isPage(e)).map(e => ({
        ...e, reached: true, ...fromCheck(checksOf('request').find(c => verbOf(c.request) === e.method && pathPattern(e.path).test(bare(c.request.path)))) || { request: { method: e.method, path: e.path } },
    }));
    const rest = new Map(checksOf('request').filter(c => !reached.some(e => verbOf(c.request) === e.method && pathPattern(e.path).test(bare(c.request.path))))
        .map(c => [verbOf(c.request) + bare(c.request.path), { method: verbOf(c.request), path: bare(c.request.path), ...fromCheck(c) }]));
    return [...reached, ...rest.values()];
}

/** The checks on a page, the ones with a difference first. */
function appChecks() {
    const all = checksOf('page'), at = c => { const i = ordered().findIndex(i => i.check.title === c.title); return i < 0 ? 1e9 : i; };
    return all.map((c, i) => [at(c), i, c]).sort((a, b) => a[0] - b[0] || a[1] - b[1]).map(x => x[2]);
}

/** The views this change has something for. */
function views() {
    const d = B.data, starts = d?.plan?.start;
    if (S.static) return ['checks'];
    // Without checks there may still be an app to use. A plan that only runs commands says there isn't.
    const app = d && !d.unavailable && (starts || !d.plan?.checks.length || touched().pages.length);
    return ['checks', ...(starts && endpoints().length ? ['api'] : []), ...(app ? ['app'] : [])];
}

const asForm = (r, who) => ({
    as: who || '',
    method: verbOf(r), path: r.path, headers: Object.entries(r.headers || {}).map(([k, v]) => `${k}: ${v}`).join('\n'),
    body: r.body == null ? '' : typeof r.body === 'string' ? r.body : JSON.stringify(r.body, null, 2),
});
const formIsFor = e => B.form && e.method === B.form.method && pathPattern(e.path).test(bare(B.form.path));

function notUpHtml(what) {
    const change = '<button class="link-btn" data-b="edit-start">Change how they start</button>', start = label => `<button class="accent-btn${B.error ? '' : ' primary'}" data-b="start">${label}</button>`;
    return `<div class="learn-empty">${errorHtml(start('Try again'), change) || `<h2>Both versions are off</h2><p>${B.wentOff ? `${B.wentOff} ` : ''}Start them to ${what}. The old one is ${esc(B.data.base)}, and the new one is your code as it is now. ${buildNote()}</p>
        <div class="b-actions">${start('Start both versions')}${change}</div>
        <p class="muted">This doesn't run the checks, and it uses no tokens.</p>`}</div>`;
}

/** How the app starts, to type in. With it both versions can be used without any checks. */
function startHtml() {
    const d = B.data, own = d.plan?.start, guess = !own && d.guess;
    const f = B.starting ||= { setup: (own ? d.plan.setup : guess?.[0] || []).join('\n'), run: own?.run || guess?.[1] || '', ready: own?.ready || '/' };
    return `<form class="learn-empty b-start" data-b-start><h2>${own ? 'How they start' : 'Use both versions yourself'}</h2>
        <p>perspica starts the app from before this change and your code as it is now, next to each other. It needs no checks for that and uses no tokens.</p>${writeErrorHtml()}
        <label><span>Install and build <span class="muted">One command a line. Leave it empty if there's nothing to build</span></span><textarea class="field mono" name="setup" rows="${Math.max(2, f.setup.split('\n').length)}" spellcheck="false">${esc(f.setup)}</textarea></label>
        <label><span>Start <span class="muted">The app has to listen on <code>$PORT</code></span></span><input class="field mono" name="run" value="${esc(f.run)}" required spellcheck="false" autocomplete="off"></label>
        <label><span>Ready when this path answers</span><input class="field mono" name="ready" value="${esc(f.ready)}" spellcheck="false" autocomplete="off"></label>
        ${guess ? '<p class="muted">This is a guess from package.json, so check it first.</p>' : ''}
        <div class="b-actions"><button class="accent-btn primary">Start both</button><button type="button" class="link-btn" data-b="write-start">${canWrite() ? 'Have Claude Code find out…' : 'Copy a prompt for your agent…'}</button>${own ? '<button type="button" class="link-btn" data-b="keep-start">Cancel</button>' : ''}</div>
        <p class="muted">They run on this machine, in perspica's own copies of the code, without your ignored files. They can still do anything a command you type can. This is saved in <code>${esc(d.file)}</code>.</p></form>`;
}

async function startByHand(form) {
    const f = B.starting = Object.fromEntries(new FormData(form)), ready = f.ready.trim() || '/';
    B.writeError = null;
    const resp = await postJson('/api/preview/start', { setup: f.setup.split('\n').map(l => l.trim()).filter(Boolean), run: f.run.trim(), ready: ready.startsWith('/') ? ready : '/' + ready });
    const r = await resp.json();
    if (!resp.ok) { B.writeError = r.error; drawPreview(); return; }
    B.editing = false; B.starting = null;
    await loadPreview();
    // What was just typed doesn't have to be shown again, unless there's more to it.
    if (r.plan === B.data.plan_id && !B.data.plan.start.stop && !Object.keys(B.data.plan.logins || {}).length && !B.data.alone.scripts.length) store.set('preview-start-ok', terms(true));
    runDialog(true);
}

function apiHtml() {
    if (!isUp()) return notUpHtml('send requests to both and compare the answers');
    const f = B.form ||= asForm((endpoints()[0] || { request: { path: '/' } }).request, endpoints()[0]?.as), e = endpoints().find(formIsFor);
    const logins = Object.keys(B.data.plan.logins || {});
    const rows = t => Math.min(16, Math.max(2, t.split('\n').length));
    return `<form class="b-req${['GET', 'DELETE'].includes(f.method) && !f.body ? ' no-body' : ''}" data-b-form>
        <div class="b-line"><select name="method" aria-label="Method">${['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map(v => `<option${f.method === v ? ' selected' : ''}>${v}</option>`).join('')}</select>
            <input name="path" value="${esc(f.path)}" aria-label="Path" spellcheck="false" autocomplete="off"><button class="accent-btn primary">Send to both</button></div>
        ${e?.file ? `<div class="b-code">Handled in <button class="code-link" data-goto="${esc(e.file)}:${e.line}" title="Show it in Review"><code>${esc(e.file)}:${e.line}</code></button></div>` : ''}
        ${logins.length ? `<label class="b-as">Signed in as<select name="as"><option value="">Nobody</option>${logins.map(l => `<option${l === f.as ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select></label>` : ''}
        <label class="body">Body<textarea name="body" spellcheck="false" rows="${rows(f.body)}">${esc(f.body)}</textarea></label>
        <label>Headers<textarea name="headers" placeholder="Authorization: Bearer …" spellcheck="false" rows="${f.headers ? rows(f.headers) : 1}">${esc(f.headers)}</textarea></label>
        </form><section id="b-down" class="b-down" hidden></section><section id="b-reply" aria-live="polite">${replyHtml()}</section>
        `;
}

const WIDTHS = [[1024, 'Desktop'], [820, 'Tablet'], [390, 'Phone'], [0, 'Fit']];
/** How wide a check's page was when perspica ran it, unless you picked a width. A narrower one can hide what its steps click. */
const widthOf = c => c.size?.[0] || store.get('preview-width', 1200);
const widthName = w => !w ? 'Fit' : w >= 1000 ? 'Desktop' : w >= 600 ? 'Tablet' : 'Phone';

/** The App view stays in the page while you're elsewhere, so what you did in it is still there. */
function renderApp() {
    const el = document.getElementById('preview-app'), up = B.data?.ports;
    if (!up) { el.innerHTML = ''; el.dataset.key = ''; B.urls = null; return; }
    if (!B.urls && !B.opening) { const next = B.pending; B.pending = null; openApp(next || {}); return; }
    const urls = B.urls || ['about:blank', 'about:blank'], key = urls.join() + B.data.plan_id, logins = Object.keys(B.data.plan?.logins || {});
    if (el.dataset.key !== key) {
        el.dataset.key = key;
        const pills = (label, act, list) => `<div class="pill-group" role="group" aria-label="${label}">${list.map(([k, l]) => `<button type="button" class="pill-btn" data-b="${act}" data-${act}="${k}">${l}</button>`).join('')}</div>`;
        el.innerHTML = `<form class="b-line" data-b-page>
                <input name="page" value="${esc(B.page)}" aria-label="Page" spellcheck="false" autocomplete="off">
                ${logins.length ? `<label class="b-as">Signed in as<select name="who"><option value="">Nobody</option>${logins.map(l => `<option${l === B.who ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select></label>` : ''}
                ${pills('Width', 'width', WIDTHS)}${pills('Versions', 'show', [['both', 'Show both'], ['before', 'Before'], ['after', 'After']])}</form>
            ${B.openError ? `<p class="b-last bad"><span class="ic">!</span><span>${esc(B.openError)}</span></p>` : ''}
            <div class="b-frames">${['Before', 'After'].map((l, i) => `<figure class="${l.toLowerCase()}"><figcaption>${l} <span class="muted">${i ? 'your code now' : esc(B.data.base)}</span><span class="b-doing" aria-live="polite"></span><span class="tools-spacer"></span><span class="b-scale"></span><a class="link-btn" href="http://127.0.0.1:${up[i]}${esc(B.page)}" target="_blank" rel="noopener" data-b="own-tab">Open in a tab</a></figcaption><div class="b-down" hidden></div><div class="b-frame"><iframe src="${esc(urls[i])}" title="${l}" allow="cross-origin-isolated; autoplay; clipboard-write; fullscreen"></iframe></div></figure>`).join('')}</div>`;
    }
    el.dataset.show = B.show;
    el.querySelectorAll('[data-show]').forEach(b => b.classList.toggle('active', b.dataset.show === B.show));
    el.querySelectorAll('[data-width]').forEach(b => b.classList.toggle('active', b.textContent === widthName(B.width)));
    fitFrames(); sayStates(); renderDown();
}

/** Pages are laid out as wide as they'd be on that screen, and made smaller to fit. */
function fitFrames() {
    for (const box of document.querySelectorAll('#preview-app .b-frame')) {
        const room = box.clientWidth, w = B.width || room, scale = Math.min(1, room / w), frame = box.firstElementChild;
        if (!room) continue;
        Object.assign(frame.style, { width: `${w}px`, height: `${box.clientHeight / scale}px`, transform: scale < 1 ? `scale(${scale})` : '', marginLeft: `${Math.max(0, (room - w) / 2)}px` });
        box.parentElement.querySelector('.b-scale').textContent = B.width ? `${w}px${scale < 1 ? ` at ${Math.round(scale * 100)}%` : ''}` : '';
    }
}

const over = s => s?.done || s?.stuck || s?.failed;

/** The old version takes its steps first, and the new one after it. */
function nextTurn(i, e) {
    if (e && B.states[i].asks) B.asks[i] = () => e.source.postMessage({ perspica: 'go' }, e.origin);
    for (const k of [0, 1]) if (B.asks[k] && (k === 0 || over(B.states[0]))) { const go = B.asks[k]; B.asks[k] = null; go(); }
    sayStates();
}

/** What each version is doing by itself, beside its name. */
function sayStates() {
    document.querySelectorAll('#preview-app .b-doing').forEach((el, i) => {
        const s = B.states[i], text = B.opening ? (B.ended ? 'Starting it again' : 'Opening') : !s ? '' : s.failed ? `Couldn't sign in. ${s.failed}` : s.asks ? i ? 'Waiting for the old version' : '' : s.stuck ? `Stopped at step ${s.stuck}. ${s.why}` : s.done ? (s.of ? `After ${s.of} step${pl(s.of)}` : '') : s.step ? `Step ${s.step} of ${s.of}` : s.signing ? `Signing in as ${B.who}` : '';
        el.textContent = el.title = text;
        el.classList.toggle('bad', !!(s?.failed || s?.stuck) && !B.opening);
    });
    // Both have to be past a step for it to be done. By hand, only the first is pointed at.
    const lis = [...document.querySelectorAll('.b-steps li')], past = s => !s ? 0 : s.done ? s.of : s.stuck ? s.stuck - 1 : (s.step || 1) - 1;
    const n = B.took && B.states.length ? B.states[1]?.asks ? past(B.states[0]) : Math.min(past(B.states[0]), past(B.states[1])) : 0, stuck = B.took && B.states.some(s => s?.stuck);
    lis.forEach((li, i) => { li.className = i < n ? 'done' : i === n ? stuck ? 'stuck' : 'now' : ''; });
}

/** Opens a page in both versions. As someone else, or where a check ended, perspica gets them ready first. */
async function openApp({ page, who, check = null, take = false } = {}) {
    // The first time, it's at the first check that has something to show and not at a login page.
    if (page == null && B.page == null) { const c = appChecks()[0]; if (c) { page = c.page; who = c.as || ''; check = c.title; } }
    page ??= B.page || '/'; who ??= B.who;
    const ready = B.urls && who === B.who && !check;
    if (check && check !== B.trying) { const c = appChecks().find(c => c.title === check); if (c) B.width = widthOf(c); }
    if (check) { B.trying = check; B.took = take; } else if (page !== B.page) B.trying = null;
    Object.assign(B, { page, who, states: [], asks: [], openError: null, ended: !!check });
    if (!isUp()) {
        B.pending = check && { page, who, check, take };
        showView('app');
        // Picking a check asks for them. Only looking at App doesn't, and neither does what takes a build first.
        if (check && !B.data.step && !mustBuild()) runDialog(true);
        return;
    }
    if (ready) {
        B.urls = B.data.ports.map(p => `http://127.0.0.1:${p}${page}`);
        document.getElementById('preview-app').dataset.key = '';
        showView('app');
        return;
    }
    const mine = B.opening = {};
    if (check) B.turn++;
    B.urls = null;
    showView('app');
    let r;
    try { const sent = postJson('/api/preview/open', { page, as: who || null, check, take, plan: B.data.plan_id, window: B.window, nth: ++B.nth }); B.sent = sent.catch(() => {}); r = await (await sent).json(); } catch (e) { r = { error: String(e.message || e) }; }
    // Another one was asked for meanwhile.
    if (B.opening !== mine) return;
    B.opening = false;
    if (r.error) {
        B.openError = r.error;
        const now = await fetch('/api/preview?brief').then(r => r.json()).catch(() => null);
        B.data.ports = now?.ports || null;
        if (B.data.ports) B.urls = B.data.ports.map(p => `http://127.0.0.1:${p}${page}`); else B.error = r.error;
    } else { B.data.ports = r.ports; B.urls = r.urls; }
    renderState();
    if (S.area === 'preview' && B.view === 'app') { renderSidebar(); renderPreview(); } else renderApp();
}

function showView(view) {
    if (S.area === 'preview') B.scroll[B.view] = window.scrollY;
    B.view = view;
    if (S.area !== 'preview') { setArea('preview'); return; }
    renderSidebar(); renderPreview(); syncUrl();
    window.scrollTo({ top: B.scroll[view] || 0 });
}

function headersHtml({ before, after }) {
    const list = o => Object.entries(o.headers || {}).map(([k, v]) => `${k}: ${v}`);
    const lines = lineDiff(list(before), list(after));
    return lines.length ? `<details class="b-words"><summary>Headers in the answer</summary>${sidesHtml(lines, 1e9)}</details>` : '';
}

function replyHtml() {
    const r = B.reply;
    if (!r) return '';
    if (r.error) return `<pre class="b-error">${esc(r.error)}</pre>`;
    const none = r.before.error && r.after.error, same = !r.cmp.differs, pictures = r.before.kind === 'image' && r.after.kind === 'image';
    const kind = o => o.error ? 'bad' : `s${Math.floor(o.status / 100)}`;
    const s = (o, label) => `<div><span>${label}</span><b class="${kind(o)}">${o.error ? 'No answer' : o.status}</b><span>${o.ms} ms</span></div>`;
    const all = o => o.error ? `<pre class="b-error">${esc(o.error)}</pre>` : oneHtml(linesOf(o), B.answer === 'before' ? 'Before' : 'After');
    const shown = B.answer !== 'diff' ? all(r[B.answer]) : none ? `<pre class="b-error">${esc(r.after.error)}</pre>` : pictures ? shotsHtml({ ...r.cmp, before: r.before, after: r.after, i: -1 }) : sidesHtml(r.cmp.lines, 3, '', r.cmp.turned);
    return `<p class="b-old muted">You've changed the request since this answer.</p>
        <div class="b-status">${s(r.before, 'Before')}${s(r.after, 'After')}<span class="tools-spacer"></span>
            <div class="pill-group" role="group" aria-label="What to show">${[['diff', 'Difference'], ['before', 'Before'], ['after', 'After']].map(([k, l]) => `<button class="pill-btn${B.answer === k ? ' active' : ''}" data-b="answer" data-how="${k}" aria-pressed="${B.answer === k}">${l}</button>`).join('')}</div></div>
        <p class="b-sum">${none ? 'Neither version answered.' : same ? 'Both gave the same answer.' : r.cmp.summary}</p>${shown}${headersHtml(r)}`;
}

/** The commands someone agrees to. For only starting both, that's without the checks'. */
const terms = onlyStart => B.data.terms[onlyStart ? 'start' : 'run'];
const agreed = onlyStart => store.get(onlyStart ? 'preview-start-ok' : 'preview-ok', null) === terms(onlyStart) || onlyStart && !B.data.alone.commands.length;
function agree(onlyStart) { store.set('preview-start-ok', terms(true)); if (!onlyStart) store.set('preview-ok', terms(false)); }

/** Asks first when starting again or stopping would lose what someone did by hand. */
async function clearing(label, go, stops = false) {
    // What was done in one that stopped is gone already.
    if (downNow().length) { go(); return; }
    const turn = B.turn, d = isUp() && await fetch('/api/preview?brief').then(r => r.json()).catch(() => null);
    // What was pressed last counts, and that was something else.
    if (turn !== B.turn) return;
    if (!d?.changed) { go(); return; }
    showDialog({
        title: `Clear what you did in ${views().includes('api') ? 'App and API' : 'App'}?`,
        body: `<p>${stops ? 'Both versions stop.' : 'Both versions start again with fresh data.'} Your results and answers stay.</p>`,
        actions: [{ label: 'Cancel' }, { label, primary: true, onClick: go }],
    });
}

function runDialog(onlyStart, then = () => runPreview(onlyStart)) {
    const { base } = B.data, { commands, scripts: files } = onlyStart ? B.data.alone : B.data;
    const go = () => { agree(onlyStart); then(); };
    if (agreed(onlyStart)) { go(); return; }
    const { setup = [], start, share = [] } = B.data.plan, used = new Set([...setup, start?.run, start?.stop]);
    const scripts = (files || []).map(([name, text]) => `<details class="b-words"><summary>What's in <code>${esc(name)}</code></summary><pre class="b-commands">${esc(text)}</pre></details>`).join('');
    const part = (label, list) => list.length ? `<h3>${label}</h3><pre class="b-commands">${list.map(esc).join('\n')}</pre>` : '';
    showDialog({
        title: 'Run these commands?',
        body: `${mustBuild() ? `<p>${buildNote()}</p>` : ''}<p>perspica runs them on this machine, in its own copies of the old version (${esc(base)}) and of your code as it is now. They can still do anything a command you type can, so read them first.</p>
            ${part('To build it', setup)}${part('To start it', start ? [start.run] : [])}${part(onlyStart ? 'To sign in' : 'In the checks', commands.filter(c => !used.has(c)))}${part('Afterwards', start?.stop ? [start.stop] : [])}
            ${scripts}
            ${share.length ? `<p class="muted">Each copy also gets ${andList(share.map(f => `<code>${esc(f)}</code>`), 6)}, which git ignores.</p>` : ''}${onlyStart ? '<p class="muted">The checks aren\'t run.</p>' : '<p class="muted">The old version runs twice, to see what varies by itself. A check that saves something is followed by a fresh start.</p>'}`,
        actions: [{ label: 'Cancel' }, { label: 'Run them', primary: true, onClick: go }],
    });
}

/** They count as off right away, so what's pressed next starts them again. */
async function stopBoth() {
    B.turn++;
    Object.assign(B, { opening: false, halted: true, urls: null, openError: null });
    B.data.ports = null;
    drawPreview();
    const mine = B.stopping = postJson('/api/preview/stop', {}).catch(() => {});
    await mine;
    if (B.stopping === mine) B.stopping = null;
    if (!B.data.step && !B.opening) await loadPreview();
}

async function runPreview(onlyStart) {
    B.onlyStart = !!onlyStart; B.writeError = null; B.halted = false; B.opening = false;
    B.error = null; B.reply = null; B.took = false; B.wentOff = null;
    B.turn++; B.urls = null;
    Object.assign(B.data, { step: 'Getting ready', seconds: 0, ports: null });
    if (!onlyStart) { B.open = {}; B.at = null; }
    drawPreview();
    const watch = setInterval(async () => {
        const d = await (await fetch('/api/preview?brief')).json().catch(() => null);
        if (d?.step && B.data.step) { B.data.step = d.step; B.data.seconds = d.seconds; const el = document.getElementById('b-live'); if (el) el.innerHTML = runningHtml(); renderState(); }
    }, 700);
    try {
        // Both may still be stopping, or starting for a check.
        await B.stopping; await B.sent;
        // Stopped before it had begun.
        if (B.halted) throw 'You stopped it.';
        const resp = await postJson('/api/preview/run', { plan: B.data.plan_id, only_start: onlyStart });
        if (!resp.ok) B.error = (await resp.json()).error;
    } catch (e) { B.error = String(e.message || e); }
    // Whoever stops them while they start knows why they're off.
    if (onlyStart && B.error === 'You stopped it.') B.error = null;
    clearInterval(watch);
    // Until this is in, nothing that's clicked can go to the ones from before.
    if (!await loadPreview()) { B.data.step = null; drawPreview(); }
    const n = previewOpen().length;
    if (S.area !== 'preview' && !B.error) toast(onlyStart ? 'Both versions are up in Preview.' : n ? `Preview has ${n} difference${pl(n)} to look at.` : 'Both versions do the same.', 'ok');
}

function renderPreview() {
    const panel = document.getElementById('learn-panel'), d = B.data;
    renderPreviewHeader();
    if (d && !views().includes(B.view)) B.view = 'checks';
    const live = B.view === 'app' && isUp() && !d.step;
    document.body.classList.toggle('preview-app', live);
    if (live || !isUp()) renderApp();
    if (live) return;
    const page = html => { panel.innerHTML = `<div class="b-page">${html}</div>`; };
    if (!d) { page('<p class="muted">Loading…</p>'); return; }
    const intro = '<h2>What does it do differently?</h2><p>perspica can run the code from before and after this change and show you what each one does. That covers pages, API answers, and what a command prints.</p>';
    if (d.unavailable) { page(`<div class="learn-empty">${intro}<p class="muted">${esc(d.unavailable)}</p></div>`); return; }
    const error = errorHtml(), none = !d.plan?.checks.length;
    if (d.step && !(d.results && B.view === 'checks')) { page(`<div class="learn-empty" id="b-live">${runningHtml()}</div>`); return; }
    if (d.writing && (B.view === 'checks' ? !d.results : !d.plan?.start)) { page(writingPage()); return; }
    if (d.plan_error && !d.results || d.plan_error && B.view !== 'checks') { page(`<div class="learn-empty b-setup">${error}<p class="muted">This page picks the file up again when it changes. <button class="link-btn" data-b="write">${canWrite() ? 'Write the checks again…' : 'Start over with a new prompt'}</button></p></div>`); return; }
    if (B.view === 'app') { page(d.plan?.start && !B.editing ? notUpHtml('use them side by side') : startHtml()); return; }
    if (B.view === 'api') { page(apiHtml()); renderDown(); return; }
    if (none && !d.results) {
        const { eps, pages } = touched(), agent = canWrite();
        const found = [...eps.map(e => `<li><code>${esc(e.method)} ${esc(e.path)}</code>${e.via ? ` <span class="muted">through ${esc(e.via)}</span>` : ''}</li>`), ...(pages.length ? [`<li>${pages.length} page or style file${pl(pages.length)}</li>`] : [])];
        const copy = `<button class="${agent ? 'link-btn' : `accent-btn${B.copied ? '' : ' primary'}`}" data-b="prompt">${B.copied ? 'Copy it again' : agent ? 'Copy a prompt for your own agent instead' : 'Copy the prompt for your agent'}</button>`;
        page(`<div class="learn-empty b-setup">${intro}
            <ol class="b-phases"><li class="now">${agent ? 'Claude Code' : 'Your coding agent'} writes down what to try. This uses tokens</li><li>You look at its checks and the commands they need</li><li>perspica runs both versions and compares them. This uses none</li></ol>
            ${found.length ? `<div class="b-found"><b>This change can reach</b><ul>${found.slice(0, 8).join('')}</ul></div>` : ''}${writeErrorHtml()}
            ${B.copied ? `<div class="b-wait"><p><b>Copied.</b> Paste it into Claude Code, Codex or another agent in this repository. Waiting for its checks in <code>${esc(d.file)}</code>.</p><span class="progress-line" aria-hidden="true"></span></div>` : ''}
            <div class="b-actions">${agent ? '<button class="accent-btn primary" data-b="write">Write checks…</button>' : ''}${copy}${agent ? '' : '<button class="link-btn" data-b="see-prompt">See the prompt</button>'}</div>
            <p class="muted">Nothing starts until you press a button. To only click around, <button class="link-btn" data-b="app">use both versions yourself</button> without any checks.</p></div>`);
        return;
    }
    if (!d.results) {
        const n = d.plan.checks.length, want = { change: 'Should change', same: 'Should stay the same' };
        page(`<div class="b-setup"><div class="b-head"><div>${error || `<h2>${n} check${pl(n)} ready</h2><p class="muted">From <code>${esc(d.file)}</code>. They haven't run yet.</p>`}</div>
            ${error ? '' : `<button class="accent-btn primary" data-b="run">Run all checks</button>`}</div>
            <p class="muted">Running them uses no tokens. ${buildNote()}</p>
            <ul class="b-plan">${d.plan.checks.map(c => `<li><span>${esc(c.title)}${c.asked ? `<span class="b-asked">Asked for: ${esc(c.asked)}</span>` : ''}</span><span class="b-want">${want[c.expect] || 'Not said'}</span><span class="b-how mono">${esc(wayOf(c))}</span></li>`).join('')}</ul></div>`);
        return;
    }
    const all = ordered(), of = f => all.filter(i => i.flag === f);
    const gaps = S.static ? [] : touched().gaps;
    const section = f => {
        const its = of(f), shut = B.folded.page[f] && !its.some(wrongBefore);
        return its.length ? `<section class="b-group${shut ? ' shut' : ''}" id="g-${f}"><header class="b-bar"><button class="b-fold" data-b="fold-group" data-g="${f}" aria-expanded="${!shut}"><span class="chev"></span><h3${f === 'broke' ? ' class="bad"' : ''}>${flagName(f)}</h3><span class="n">${its.length}</span></button>${f === 'failed' && !S.static ? '<button class="link-btn" data-b="fix-checks">Copy as a prompt…</button>' : ''}</header><div class="b-cards">${its.map(cardHtml).join('')}</div></section>` : '';
    };
    const failed = error && !B.onlyStart && B.error !== 'You stopped it.', above = d.step && !B.onlyStart ? `<div class="b-running" id="b-live">${runningHtml()}</div>` : failed || d.plan_error ? `<div class="b-running">${error}</div>` : '';
    keepOpen(panel, () => { page(`${above}<div class="b-results${d.step && !B.onlyStart ? ' old' : ''}"><div id="b-top">${topHtml()}</div>
        ${Object.keys(RANK).map(section).join('')}
        ${gaps.length ? `<p class="b-last"><span class="ic">!</span><span>Not tried: ${andList(gaps.map(g => g.text), 6)}. <button class="link-btn" data-b="more">Ask for checks…</button></span></p>` : ''}</div>`); return panel; });
    aimShots();
}

/** Which code and which checks the results are from. */
function whenHtml() {
    const d = B.data, at = ago(d.results.saved_at), old = t => `<span class="b-stale">${t}</span>`;
    if (d.step && !B.onlyStart) return `Showing the previous results while the checks run. They're from ${at}.`;
    if (B.error && !B.onlyStart) return old(`${B.error === 'You stopped it.' ? 'You stopped the last run.' : 'The last run didn\'t finish.'} These results are from ${at}.`);
    if (d.earlier) return old('These results are from before your latest changes.') + ` Your answers are kept. ${buildNote()}`;
    return `Ran ${at}${d.results.plan !== d.plan_id ? `. ${old('The checks have changed since.')}` : ''}`;
}

/** The verdict, and what's left to do. */
function topHtml() {
    const d = B.data;
    const marked = v => B.items.filter(i => previewMark(i)?.v === v).length, repair = toRepair().length, n = B.data.results.checks.length;
    const note = html => `<p class="b-last"><span class="ic">!</span><span>${html}</span></p>`;
    return `<div><div class="b-title"><h2>${verdict()}</h2>${d.plan?.checks.length && !d.writing && !d.step ? `<button class="accent-btn${d.earlier || d.results.plan !== d.plan_id ? ' primary' : ''}" data-b="run">Run all checks</button>` : ''}</div>
        <p>perspica tried ${n === 1 ? 'the same thing' : `the same ${n} things`} with the version from before this change and with ${S.static ? 'the one after it' : 'your code now'}.${!S.static && B.items.some(i => !['same', 'failed'].includes(i.flag)) ? ' Say which differences you want.' : ''}</p>
        <p class="muted b-ago">${whenHtml()}</p></div>
        ${d.writing ? `<p class="b-last"><span>Claude Code is writing checks. <span id="b-writing">${writingHtml()}</span> <button class="link-btn" data-b="halt-writing">Stop</button></span></p>` : writeErrorHtml()}
        ${B.items.filter(i => i.after.first_try && !i.pages).map(i => note(`The new version failed at “${esc(i.check.title)}” the first time and got through it the second. <code>${esc(truncate(gist(i.after.first_try), 140))}</code> <button class="link-btn" data-b="goto" data-i="${i.i}">See it</button>`)).join('')}
        ${B.items.filter(i => i.after.differed_once && !i.pages).map(i => note(`The new version was different at “${esc(i.check.title)}” the first time, and the same as the old one the second. <button class="link-btn" data-b="goto" data-i="${i.i}">See it</button>`)).join('')}
        ${(d.results.stumbled || []).map(v => note(`The ${esc(v)} stopped by itself once as it started. It did start the second time.`)).join('')}
        ${marked('check') ? note(`${marked('check')} check${pl(marked('check'))} to fix. <button class="link-btn" data-b="fix-checks">Copy ${repair === 1 ? 'it' : `all ${repair} that don't work`} as a prompt…</button>`) : ''}`;
}

/** The switch, Preview's own tabs and its button. */
function renderPreviewHeader() {
    const d = B.data, n = previewOpen().length, has = d ? views() : ['checks'];
    const el = document.getElementById('preview-badge'), failed = B.error && B.error !== 'You stopped it.' && !d?.step;
    el.classList.toggle('hidden', !!S.static || !n && !d?.step && !failed);
    el.classList.toggle('busy', !!d?.step);
    el.classList.toggle('failed', !!failed);
    el.textContent = failed ? '!' : n || '';
    el.title = d?.step ? 'Running both versions' : failed ? 'The last run failed' : `${n} difference${pl(n)} you haven't looked at`;
    renderState();
    document.querySelectorAll('[data-view-tab]').forEach(b => {
        b.classList.toggle('hidden', !has.includes(b.dataset.viewTab));
        b.classList.toggle('active', b.dataset.viewTab === B.view);
        b.setAttribute('aria-selected', String(b.dataset.viewTab === B.view));
    });
    const wrong = B.items.filter(i => previewMark(i)?.v === 'no').length, copy = document.getElementById('preview-copy');
    copy.classList.toggle('hidden', !wrong || !!d?.step);
    copy.textContent = `Copy ${wrong} problem${pl(wrong)}…`;
}

function apiListHtml() {
    const asked = checksOf('request').find(c => c.title === B.asking && c.request.path === B.form?.path.trim());
    const all = B.endpoints = endpoints();
    const row = (e, i) => `<button class="concept-row b-ep${formIsFor(e) ? ' current' : ''}" data-b="ep" data-i="${i}"><b class="v-${e.method}">${e.method}</b><span class="concept-main"><span class="mono">${esc(e.path)}</span>${e.via ? `<span class="concept-kind">through ${esc(e.via)}</span>` : ''}</span></button>`;
    const n = all.filter(e => e.reached).length, part = (key, label, reached) => { const rows = all.map((e, i) => !!e.reached === reached ? row(e, i) : '').join(''); return n && n < all.length ? listGroup(key, label, reached ? n : all.length - n, rows) : rows; };
    return `${asked ? `<div class="toc-caption"><div><b>${esc(asked.title)}</b></div></div>${tryHtml(asked)}` : ''}<div class="toc-caption"><b>${n === all.length ? 'Endpoints this change can reach' : 'Endpoints'}</b></div><div class="concept-list b-list">${part('reached', 'This change can reach', true)}${part('others', 'Also in the checks', false)}</div>`;
}

function appListHtml() {
    const rows = appChecks().map(c => {
        const it = B.items.find(i => i.check.title === c.title && i.flag !== 'same' && i.flag !== 'failed'), m = it && previewMark(it), at = isUp() && c.title === B.trying;
        return `<div class="concept-row b-check${at ? ' current' : ''}" data-b="${at ? '' : 'try'}" data-title="${esc(c.title)}"><span class="mark ${it ? m?.v || '' : 'none'}"${m ? ` title="${MARKS[m.v]}"` : ''}></span><button class="concept-title" data-b="${at ? '' : 'try'}" data-title="${esc(c.title)}"${at ? ' aria-current="true"' : ''}>${esc(c.title)}</button></div>${at ? tryHtml(c) : ''}`;
    }).join('');
    return `<div class="toc-caption"><div><b>${rows ? 'Try a check' : 'App'}</b></div></div><div class="concept-list b-list">${rows}</div>`;
}

/** Brings the first change into view in pictures taller than their frame. */
function aimShots() {
    for (const pair of document.querySelectorAll('.b-shots')) {
        const box = pair.querySelector('.b-box'), shot = pair.querySelectorAll('.b-shot.long');
        if (box) for (const s of shot) s.scrollTop = Math.max(0, box.offsetTop - 60);
    }
}

/** A part of the list, drawn like the parts of Changes in Files. */
const listGroup = (key, label, n, rows) => `<div class="toc-group${B.folded.list[key] ? ' collapsed' : ''}"><button class="toc-head" data-b="fold-list" data-g="${key}" aria-expanded="${!B.folded.list[key]}"><span class="chev"></span><span class="title">${label}</span><span class="n">${n}</span></button><div class="toc-body">${rows}</div></div>`;

function previewListHtml() {
    if (B.view === 'api') return apiListHtml();
    if (B.view === 'app') return appListHtml();
    const d = B.data, hint = !d?.results ? 'What the code did before this change, and what it does now.' : '';
    // The same circles as in Files. Clicking one says it looks right.
    const row = it => {
        const m = previewMark(it), asks = !S.static && it.flag !== 'same' && it.flag !== 'failed', what = m ? `${MARKS[m.v]}. Press to undo` : 'It\'s fine (r)';
        return `<div class="concept-row b-check${B.at === it.i ? ' current' : ''}" data-b="goto" data-i="${it.i}">${asks ? `<button class="mark ${m?.v || ''}" data-b="${m?.v || 'ok'}" data-i="${it.i}" aria-pressed="${!!m}" title="${what}" aria-label="${what}"></button>` : '<span class="mark none"></span>'}<button class="concept-title${m || it.flag === 'same' || it.flag === 'failed' ? ' seen' : ''}" data-b="goto" data-i="${it.i}">${esc(it.check.title)}</button></div>`;
    };
    const parts = Object.keys(RANK).map(f => { const of = ordered().filter(i => i.flag === f); return of.length ? listGroup(f, flagName(f), of.length, of.map(row).join('')) : ''; }).join('');
    const look = S.static ? 0 : B.items.filter(i => i.flag !== 'same' && i.flag !== 'failed').length, done = look - previewOpen().length;
    return `<div class="toc-caption"><div class="cap-row"><b>Checks</b>${look ? `<span>${done} of ${look} answered</span>` : ''}</div>${look ? `<div class="progress"><span style="width:${Math.round(done / look * 100)}%"></span></div>` : ''}${hint ? `<div class="hint">${hint}</div>` : ''}</div><div class="concept-list b-list">${parts}</div>`;
}

/** What went wrong in Preview and wasn't answered yet, for the review's Before merging card. */
const previewBad = () => previewOpen().filter(i => RANK[i.flag] < RANK.planned).sort((a, b) => RANK[a.flag] - RANK[b.flag] || a.i - b.i);

const namesIn = g => g.ids.map(id => E.get(id)?.entry?.name || '').filter(Boolean).concat(g.label);

/** For a section of the review: the checks its functions show up in. */
function previewSeen(names) {
    const hits = B.items.filter(it => it.flag !== 'same' && it.flag !== 'failed' && (it.check.code || []).some(c => names.includes(c)));
    return hits.length ? `Seen in ${hits.slice(0, 3).map(it => `<button class="link-btn" data-b="goto" data-i="${it.i}">${esc(it.check.title)}</button>`).join(', ')}` : '';
}

function drawPreview() {
    renderPreviewHeader();
    if (S.area === 'preview') { renderSidebar(); renderPreview(); }
}

async function loadPreview() {
    const up = String(B.data?.ports), turn = B.turn;
    let d;
    try { d = S.static ? S.data.preview : await (await fetch('/api/preview')).json(); } catch { return false; }
    // Both were stopped or started again since this was asked for, so it's about ones that are gone.
    if (turn !== B.turn) return loadPreview();
    // They may be starting again for a page that's being opened. That isn't being off, and it says itself how it goes.
    if (B.opening) Object.assign(d, { ports: B.data.ports, step: null });
    B.data = d;
    if (String(B.data.ports) !== up) B.urls = null;
    await compareAll();
    drawPreview();
    if (S.area === 'review') renderOverview();
    // The sections already drawn get their links to these results.
    groups.forEach((g, gi) => { const el = document.querySelector(`#s-g${gi} .group-intro`); if (el && previewSeen(namesIn(g))) el.outerHTML = groupIntroHtml(g); });
    if (B.data.writing) followWriting();
    // A run started before the page was reloaded.
    if (B.data.step) {
        const again = async () => { const d = await fetch('/api/preview?brief').then(r => r.json()).catch(() => null); if (d?.step) { Object.assign(B.data, { step: d.step, seconds: d.seconds }); const el = document.getElementById('b-live'); if (el) el.innerHTML = runningHtml(); renderState(); setTimeout(again, 1000); } else loadPreview(); };
        setTimeout(again, 1000);
    }
    return true;
}

/** Draws some cards again, and what counts them, and leaves the rest of the page as it is. */
function redraw(is) {
    for (const i of is) { const el = document.getElementById('b-' + i); if (el) keepOpen(el, () => { el.outerHTML = cardHtml(B.items[i]); return document.getElementById('b-' + i); }); }
    const top = document.getElementById('b-top');
    if (top) top.innerHTML = topHtml();
    renderPreviewHeader(); renderSidebar(); aimShots();
}

/** Folds that were opened stay open when what they're in is drawn again. */
function keepOpen(el, draw) {
    const name = d => (d.closest('.b-card')?.id || '') + d.className + d.querySelector('summary')?.textContent, open = new Set([...el.querySelectorAll('details[open]')].map(name));
    draw().querySelectorAll('details').forEach(d => { if (open.has(name(d))) d.open = true; });
}

function markPreview(i, v) {
    const it = B.items[i], all = S.progress.preview ||= {}, off = previewMark(it)?.v === v;
    // The same change needs one answer. A check can be wrong by itself.
    const marked = v === 'check' || previewMark(it)?.v === 'check' ? [it] : alike(it);
    for (const o of marked) {
        for (const [k, m] of Object.entries(all)) if (k !== o.key && m.title === o.check.title) delete all[k];
        delete B.open[o.key];
        if (off) delete all[o.key]; else all[o.key] = { v, title: o.check.title, at: Math.floor(Date.now() / 1000), note: all[o.key]?.note || '' };
    }
    if (!off && v !== 'ok') B.open[it.key] = true;
    saveProgress();
    B.at = i;
    redraw(marked.map(o => o.i));
    document.getElementById('b-' + i)?.scrollIntoView({ block: 'nearest' });
    if (!off && v !== 'ok') document.querySelector(`[data-note="${i}"]`)?.focus();
}

/** On to the next one nobody has looked at, after `B.at` or from the top. */
function nextOpen() {
    const all = ordered(), at = all.findIndex(i => i.i === B.at), left = previewOpen(), next = [...all.slice(at + 1), ...all].find(i => left.includes(i));
    if (next) goToCheck(next.i);
}

/** The checks in the order they're on the page, for the keys. */
function stepCheck(by) {
    const all = ordered().filter(i => i.flag !== 'same'), at = all.findIndex(i => i.i === B.at), next = all[Math.max(0, Math.min(all.length - 1, at < 0 ? 0 : at + by))];
    if (B.view === 'checks' && next) goToCheck(next.i);
}

function goToCheck(i, open = false) {
    B.at = i;
    if (open) B.open[B.items[i].key] = true;
    if (S.area !== 'preview' || B.view !== 'checks') showView('checks'); else if (open) redraw([i]); else renderSidebar();
    document.querySelectorAll('.b-card').forEach(c => c.classList.toggle('at', c.id === 'b-' + i));
    const card = document.getElementById('b-' + i), group = card?.closest('.b-group.shut');
    if (group) foldGroup(B.items[i].flag, false);
    card?.scrollIntoView({ block: 'start', behavior: scrollBehavior() });
}

function foldGroup(f, shut) {
    B.folded.page[f] = shut;
    const el = document.getElementById('g-' + f);
    el?.classList.toggle('shut', shut);
    el?.querySelector('.b-fold').setAttribute('aria-expanded', String(!shut));
}

const previewKeys = {
    j: () => stepCheck(1), k: () => stepCheck(-1),
    r: () => markAt('ok'), w: () => markAt('no'),
    o: () => { const it = B.items[B.at]; if (it) { B.open[it.key] = !isOpen(it); redraw([B.at]); goToCheck(B.at); } },
};
const markAt = v => {
    if (S.static) return;
    if (B.at == null) { nextOpen(); return; }
    const it = B.items[B.at]; if (it && B.view === 'checks' && !['same', 'failed'].includes(it.flag)) { markPreview(B.at, v); if (v === 'ok' && previewMark(it)) nextOpen(); }
};

function copyDialog(title, about, text) {
    showDialog({ title, body: `<p class="muted">${about}</p><textarea id="prompt-text" aria-label="Prompt" spellcheck="false">${esc(text)}</textarea>`,
        // What's in the box, since it can be edited there.
        actions: [{ label: 'Close' }, { label: 'Copy', primary: true, onClick: () => copyPlain(document.getElementById('prompt-text').value) }] });
}

async function sendRequest(form) {
    B.form = Object.fromEntries(new FormData(form));
    const { method, path, body } = B.form;
    let parsed = null;
    if (body.trim()) try { parsed = JSON.parse(body); } catch { parsed = body; }
    const headers = Object.fromEntries(B.form.headers.split('\n').map(l => l.match(/^\s*([^:\s]+)\s*:\s*(.*)$/)).filter(Boolean).map(m => [m[1], m[2]]));
    const out = document.getElementById('b-reply');
    out.classList.remove('old');
    out.innerHTML = '<p class="muted">Sending…</p>';
    // One at a time, so the answer is always to the last one.
    form.querySelector('button.primary').disabled = true;
    try {
        const resp = await postJson('/api/preview/send', { method, path: path.trim(), headers, body: parsed, as: B.form.as || null }), r = await resp.json();
        B.reply = resp.ok ? { ...r, cmp: await compareOutputs(r.before, r.before, r.after) } : r;
    } catch (e) { B.reply = { error: String(e.message || e) }; }
    form.querySelector('button.primary').disabled = false;
    const shown = document.getElementById('b-reply');
    if (shown) shown.innerHTML = replyHtml();
    if (B.reply?.before?.error || B.reply?.after?.error) lookAgain();
}

function setupPreview() {
    const panel = document.getElementById('learn-panel');
    // A browser can bring back this page as it was when it left, and what it shows and waits for is over by then.
    addEventListener('pageshow', e => { if (e.persisted) { sessionStorage.removeItem('preview-again'); location.reload(); } });
    // Loaded again for an app that needed it, so App goes on where it was.
    const again = sessionStorage.getItem('preview-again');
    if (again && again !== '1') { B.pending = JSON.parse(again); B.width = B.pending.width; }
    if (again) { if (crossOriginIsolated) sessionStorage.removeItem('preview-again'); else sessionStorage.setItem('preview-again', '1'); }
    document.addEventListener('click', e => {
        const app = e.target.closest('[data-app]'), tab = e.target.closest('[data-view-tab]');
        if (app) { if ((app.dataset.app === 'preview') !== (S.area === 'preview')) switchApp(); return; }
        if (tab) { showView(tab.dataset.viewTab); return; }
        const b = e.target.closest('[data-b]');
        if (!b) return;
        const i = +b.dataset.i, act = b.dataset.b;
        if (act === 'ok' || act === 'no' || act === 'check') markPreview(i, act);
        else if (act === 'fold') { const it = B.items[i]; B.at = i; B.open[it.key] = !isOpen(it); redraw([i]); document.querySelector(`#b-${i} .b-fold`)?.focus({ preventScroll: true }); }
        else if (act === 'fold-group') foldGroup(b.dataset.g, b.getAttribute('aria-expanded') === 'true');
        else if (act === 'fold-list') { const f = b.dataset.g, shut = !B.folded.list[f]; B.folded.list[f] = shut; b.setAttribute('aria-expanded', String(!shut)); b.closest('.toc-group').classList.toggle('collapsed', shut); }
        else if (act === 'group') document.getElementById('g-' + b.dataset.g)?.scrollIntoView({ block: 'start', behavior: scrollBehavior() });
        else if (act === 'zoom') zoomShot(b.dataset.i, b.dataset.side);
        else if (act === 'answer') { B.answer = b.dataset.how; document.getElementById('b-reply').innerHTML = replyHtml(); }
        else if (act === 'stop') clearing('Clear and stop', stopBoth, true);
        else if (act === 'try') tryCheck(b.dataset.title);
        else if (act === 'take') tryCheck(b.dataset.title, true);
        else if (act === 'halt' && B.opening) stopBoth();
        else if (act === 'halt') { B.halted = true; b.disabled = true; b.textContent = 'Stopping…'; const mine = B.stopping = postJson('/api/preview/stop', {}).catch(() => {}).then(() => { if (B.stopping === mine) B.stopping = null; }); }
        else if (act === 'run') clearing('Clear and run all checks', () => runDialog(false));
        else if (act === 'start') clearing('Start fresh', () => runDialog(true));
        else if (act === 'checks') showView('checks');
        else if (act === 'fix-checks') copyDialog('Copy as a prompt', 'For Claude Code, Codex or another agent to fix these checks. Nothing is sent from here.', brokenChecks());
        else if (act === 'fix-plan') copyDialog('Copy as a prompt', 'For Claude Code, Codex or another agent to fix this. Nothing is sent from here.', `${/^The new version doesn't start/.test(B.error || '') ? 'The code from before this change starts, and the code after it doesn\'t. Fix the code and not the checks.' : `perspica couldn't run ${B.data.file}. Fix it, and don't run the checks yourself.`}\n\n${B.error || B.data.plan_error}`);
        else if (act === 'fix-down') copyDialog('Copy as a prompt', 'For Claude Code, Codex or another agent to look into. Nothing is sent from here.', `I was using the app with this change in it, and it stopped by itself.${B.view === 'app' ? ` The page I opened was ${B.page}.` : B.form ? ` The last request was ${B.form.method} ${B.form.path}.` : ''} Find out why, and fix it if this change did it.\n\nThe last it printed:\n${B.data.down?.[1]?.trim() || '(nothing)'}`);
        else if (act === 'seen') { const it = B.items[i]; for (const [k, m] of Object.entries(S.progress.preview || {})) if (k !== it.key && m.title === it.check.title) delete S.progress.preview[k]; saveProgress(); redraw([i]); }
        else if (act === 'show') { B.show = b.dataset.show; renderApp(); renderState(); }
        else if (act === 'write' || act === 'more' || act === 'write-start') writeDialog({ write: 'checks', 'write-start': 'start' }[act] || act);
        else if (act === 'halt-writing') { b.disabled = true; b.textContent = 'Stopping…'; postJson('/api/preview/stop', { writing: true }).catch(() => {}); }
        else if (act === 'own-tab') postJson('/api/preview/hand', {}).catch(() => {});
        else if (act === 'app') showView('app');
        else if (act === 'edit-start' || act === 'keep-start') { B.editing = act === 'edit-start'; B.starting = null; B.writeError = null; if (B.editing) B.error = null; renderPreview(); }
        else if (act === 'prompt') copyPlain(previewPrompt('checks')).then(ok => { if (ok) { B.copied = true; renderPreview(); } else showPreviewPrompt('checks'); });
        else if (act === 'see-prompt') showPreviewPrompt('checks');
        else if (act === 'view') { B.pick[b.dataset.i] = b.dataset.how; redraw([parseInt(b.dataset.i)]); }
        else if (act === 'goto') {
            goToCheck(i, true);
        } else if (act === 'ep' || act === 'edit') {
            B.form = act === 'ep' ? asForm(B.endpoints[i].request, B.endpoints[i].as) : asForm(B.items[i].check.request, B.items[i].check.as);
            B.reply = null;
            B.asking = act === 'edit' ? B.items[i].check.title : null;
            B.scroll.api = 0;
            showView('api');
        } else if (act === 'width') {
            B.width = +b.dataset.width; store.set('preview-width', B.width); renderApp();
        } else if (act === 'feedback') {
            picturesForAgent().then(p => copyDialog('What to fix', `For Claude Code, Codex or another agent. Nothing is sent from here. When it's done, refresh and run the checks again. This page then shows what became of these.${p.size ? ' The pictures it names are in <code>.perspica/pictures</code>, which git ignores.' : ''}`, previewFeedback(p)));
        }
    });
    document.getElementById('diff-panel').addEventListener('submit', e => {
        if (e.target.matches('[data-b-form]')) { e.preventDefault(); sendRequest(e.target); }
        if (e.target.matches('[data-b-start]')) { e.preventDefault(); startByHand(e.target); }
        if (e.target.matches('[data-b-page]')) { e.preventDefault(); const p = new FormData(e.target).get('page').trim(); openApp({ page: p.startsWith('/') ? p : '/' + p }); }
    });
    document.getElementById('preview-app').addEventListener('change', e => { if (e.target.name === 'who') openApp({ who: e.target.value }); });
    addEventListener('resize', fitFrames);
    addEventListener('message', e => {
        const up = String(B.data?.ports), i = (B.data?.ports || []).findIndex(p => e.origin === `http://127.0.0.1:${p}`);
        if (i < 0 || !e.data?.perspica) return;
        // Someone's own click. What the pages send by themselves isn't theirs to lose.
        if (e.data.perspica.hand) { if (B.handled !== up) { B.handled = up; postJson('/api/preview/hand', {}).catch(() => { B.handled = null; }); } return; }
        if (e.data.perspica.alone) {
            // Loading this page again is what makes it work, and once is enough to know if it does.
            if (B.leaving) return;
            if (!sessionStorage.getItem('preview-again')) {
                B.leaving = true;
                // Written when this page goes, with what was pressed until then.
                addEventListener('pagehide', () => sessionStorage.setItem('preview-again', JSON.stringify({ page: B.page, who: B.who, check: B.trying, take: B.took || !!B.pressed, width: B.width })), { once: true });
                location.reload();
                return;
            }
            e.source.postMessage({ perspica: 'stay' }, e.origin);
            if (!B.openError) { B.openError = "This app may only work in a tab of its own in this browser. Use Open in a tab."; document.getElementById('preview-app').dataset.key = ''; renderApp(); }
            return;
        }
        if (e.data.perspica.here) { B.heard.add(e.source); return; }
        B.states[i] = e.data.perspica;
        nextTurn(i, e);
    });
    // Only a page of HTML or a drawing can say how far it is. A PDF or a picture is just there.
    document.getElementById('preview-app').addEventListener('load', e => {
        const frame = e.target, i = [...document.querySelectorAll('#preview-app iframe')].indexOf(frame);
        if (i < 0 || !B.states[i] || over(B.states[i])) return;
        const at = B.states[i], page = frame.contentWindow, up = String(B.data?.ports);
        B.heard.delete(page);
        page.postMessage({ perspica: 'there' }, '*');
        setTimeout(() => {
            if (!frame.isConnected || B.heard.has(page) || B.states[i] !== at || up !== String(B.data?.ports)) return;
            const of = at.of || 0;
            B.states[i] = of ? { of, stuck: at.step || 1, why: "This page is a file, and steps can't be taken in one." } : { of, done: true };
            nextTurn();
        }, 2500);
    }, true);
    panel.addEventListener('load', e => { if (e.target.closest?.('.b-shot')) aimShots(); }, true);
    panel.addEventListener('scroll', e => {
        const s = e.target.classList?.contains('b-shot') && e.target;
        if (s) for (const o of s.closest('.b-shots').querySelectorAll('.b-shot')) if (o !== s && Math.abs(o.scrollTop - s.scrollTop) > 1) o.scrollTop = s.scrollTop;
    }, true);
    panel.addEventListener('input', e => {
        const form = e.target.closest('[data-b-form]');
        if (form) {
            B.form = Object.fromEntries(new FormData(form));
            form.classList.toggle('no-body', ['GET', 'DELETE'].includes(B.form.method) && !B.form.body);
            document.getElementById('b-reply').classList.toggle('old', !!B.reply);
        }
        const start = e.target.closest('[data-b-start]');
        if (start) B.starting = Object.fromEntries(new FormData(start));
        const n = e.target.closest('[data-note]');
        if (n) { S.progress.preview[B.items[+n.dataset.note].key].note = n.value; saveProgress(); }
    });
    panel.addEventListener('keydown', e => {
        if (e.key === 'Enter' && e.target.matches('.b-note')) { const it = B.items[+e.target.dataset.note]; B.open[it.key] = false; redraw([it.i]); e.target.blur?.(); nextOpen(); }
    });
    B.width = store.get('preview-width', 0);
    loadPreview();
    // The agent may be writing the checks while this is open.
    if (!S.static) setInterval(lookAgain, 3000);
}
