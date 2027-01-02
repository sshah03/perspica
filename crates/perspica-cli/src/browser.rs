//! Opens pages in headless Chrome over its debugging pipe, to see what a change does to them.

use serde_json::{json, Value};
use std::path::PathBuf;

/// What to do on a page before looking at it. One thing per step.
#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Step {
    /// Click the element this selector finds.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub click: Option<String>,
    /// Press a key, like `j`, `Enter` or `Control+z`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub press: Option<String>,
    /// Put the text in `with` into the field this selector finds.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fill: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub with: Option<String>,
    /// Wait until this selector finds something. If it never does, the page is shown as it is.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wait: Option<String>,
    /// Run a command, for things that happen outside the page.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
}

/// How the problem ends when a step waited for nothing.
pub const NEVER: &str = "never appeared.";

/// A piece of text on a page, and its lines as left, top, right and bottom.
pub type Block = (String, Vec<[i64; 4]>);

#[derive(Default)]
pub struct Seen {
    /// PNG as base64.
    pub image: String,
    /// How it looked a few moments later, when it never stops moving.
    pub moving: Vec<String>,
    /// How the window looked after each step but the last.
    pub shots: Vec<String>,
    pub text: String,
    /// The same a moment before, when it never stops moving.
    pub earlier: Option<String>,
    /// Errors the page logged, and steps that didn't work.
    pub problems: Vec<String>,
    /// The step that didn't work.
    pub failed: Option<String>,
    /// Which one that was, from 0.
    pub failed_at: Option<usize>,
    /// The HTTP status of the page it ended on.
    pub status: Option<i64>,
    /// Where it says when something was, as left, top, right and bottom.
    pub ages: Vec<[i64; 4]>,
    /// Numbers on the page and the words beside each, like "Payment webhook" and "80%".
    pub values: Vec<(String, String)>,
    /// What time it was, in minutes of the day, here and in UTC.
    pub clock: Option<[u16; 2]>,
    /// Each piece of text and where its lines are.
    pub blocks: Vec<Block>,
    /// The steps may have saved something.
    pub saved: bool,
}

/// A Mac's fields take these from the menu's commands and not from the keys. Copying and pasting aren't among them,
/// since whoever runs the checks may have something on the clipboard.
#[cfg_attr(not(unix), allow(dead_code))]
fn mac_command(held: i32, key: &str) -> Option<&'static str> {
    const ALT: i32 = 1;
    const CMD: i32 = 4;
    const CMD_SHIFT: i32 = 12;
    if key == "Backspace" && held & 7 == 0 { return Some("deleteBackward"); }
    if !cfg!(target_os = "macos") { return None; }
    Some(match (held, key) {
        (CMD, "a") => "selectAll",
        (CMD, "z") => "undo",
        (CMD_SHIFT, "Z") => "redo",
        (ALT, "Backspace") => "deleteWordBackward",
        (ALT, "Delete") => "deleteWordForward",
        (CMD, "Backspace") => "deleteToBeginningOfLine",
        (CMD, "ArrowLeft") => "moveToLeftEndOfLine",
        (CMD, "ArrowRight") => "moveToRightEndOfLine",
        (CMD, "ArrowUp") => "moveToBeginningOfDocument",
        (CMD, "ArrowDown") => "moveToEndOfDocument",
        (CMD_SHIFT, "ArrowLeft") => "moveToLeftEndOfLineAndModifySelection",
        (CMD_SHIFT, "ArrowRight") => "moveToRightEndOfLineAndModifySelection",
        (CMD_SHIFT, "ArrowUp") => "moveToBeginningOfDocumentAndModifySelection",
        (CMD_SHIFT, "ArrowDown") => "moveToEndOfDocumentAndModifySelection",
        _ => return None,
    })
}

/// What a page logged, as words. An object that stands for an error has them in its message.
#[cfg_attr(not(unix), allow(dead_code))]
fn logged(arg: &Value) -> String {
    let message = || arg["preview"]["properties"].as_array()?.iter().find(|p| p["name"] == "message" && p["type"] == "string")?["value"].as_str();
    arg["value"].as_str().or_else(message).or(arg["description"].as_str()).unwrap_or("…").to_string()
}

/// What a page sends over a socket only to keep it open, like Socket.IO's "3" and {"type":"ping"}.
#[cfg_attr(not(unix), allow(dead_code))]
fn heartbeat(sent: &str) -> bool {
    sent.len() <= 2 || sent.len() <= 60 && ["ping", "pong", "heartbeat", "phoenix"].iter().any(|w| sent.to_ascii_lowercase().contains(&format!("\"{w}\"")))
}

/// Finds text like "just now", "2 minutes ago", "10:48:05" and "12ms", inside components too. It's something else each
/// time a page is opened. The words of a page are compared too, so one that shouldn't change is still noticed.
const AGES: &str = r#"(() => {
    const out = [], age = /^\W*(just )?now\W*$|\b(an?|a few|\d+) ?(s|m|h|secs?|mins?|hrs?|seconds?|minutes?|hours?|moments?)\.? ago\b|\b\d{1,2}:\d\d:\d\d\b|\b\d+(\.\d+)? ?(ms|\u00b5s)\b/i;
    // A date and time from the last hour, also in a file name. Older ones stay what they are.
    const stamp = /\b(\d{4})-?(\d\d)-?(\d\d)[T _-]{0,2}(\d\d)[:.-]?(\d\d)/, recent = t => { const m = stamp.exec(t)?.slice(1).map(Number); return !!m && [new Date(m[0], m[1] - 1, m[2], m[3], m[4]).getTime(), Date.UTC(m[0], m[1] - 1, m[2], m[3], m[4])].some(at => Math.abs(Date.now() - at) < 36e5); };
    // The time it is now, without the seconds.
    const d = new Date(), now = [d.getHours() * 60 + d.getMinutes(), d.getUTCHours() * 60 + d.getUTCMinutes()], current = t => { const m = /^\W*(\d{1,2}):(\d\d)( ?[ap]\.?m\.?)?\W*$/i.exec(t); return !!m && now.some(at => (at - m[1] * 60 - m[2] + 1440) % 720 < 3); };
    const walk = n => {
        // The number of ms can stand apart from the word after it.
        const beside = n.nodeType === 3 && /^\s*\d+(\.\d+)?\s*$/.test(n.data) && /^\s*(ms|\u00b5s)\b/.test(n.parentElement?.nextSibling?.data || '');
        if (n.nodeType === 3 && n.data.length < 80 && (beside || age.test(n.data) || recent(n.data) || current(n.data))) {
            const r = document.createRange(); r.selectNodeContents(n);
            for (const b of r.getClientRects()) if (b.width) out.push([b.left + scrollX, b.top + scrollY, b.right + scrollX, b.bottom + scrollY].map(Math.round));
        }
        if (n.shadowRoot) walk(n.shadowRoot);
        for (const c of n.childNodes) walk(c);
    };
    if (document.body) walk(document.body);
    // What's between two of them moves when the first gets longer.
    for (const a of out) for (const b of out) if (a !== b && a[1] === b[1] && b[0] > a[2] && b[0] - a[2] < 120) a[2] = b[2];
    return out;
})()"#;

/// Finds the numbers on a page and what each one is about, which is the closest words around it.
const VALUES: &str = r#"(() => {
    const out = [], walk = document.createTreeWalker(document.body || document, NodeFilter.SHOW_TEXT);
    for (let n; (n = walk.nextNode()) && out.length < 2000;) {
        const t = n.data.trim();
        if (!t || t.length > 24 || !/\d/.test(t) || /\p{L}{3}/u.test(t) || !n.parentElement?.getClientRects().length) continue;
        for (let e = n.parentElement, up = 0; e && up < 6; e = e.parentElement, up++) {
            const words = (e.innerText || '').replace(/\s+/g, ' ').replace(t, '').trim();
            if (words.length > 60) break;
            if (/\p{L}{2}/u.test(words)) { out.push([words, t]); break; }
        }
    }
    return out;
})()"#;

/// Finds each piece of text on a page, like a paragraph or a cell, and where its lines are.
const BLOCKS: &str = r#"(() => {
    const all = new Map();
    const walk = n => {
        if (n.nodeType === 3 && n.data.trim() && n.parentElement) {
            let e = n.parentElement;
            while (e.parentElement && /^(inline|contents)/.test(getComputedStyle(e).display)) e = e.parentElement;
            const r = document.createRange(); r.selectNodeContents(n);
            const at = [...r.getClientRects()].filter(b => b.width).map(b => [b.left + scrollX, b.top + scrollY, b.right + scrollX, b.bottom + scrollY].map(Math.round));
            if (!at.length) return;
            if (!all.has(e)) all.set(e, ['', []]);
            const b = all.get(e);
            b[0] += n.data; b[1].push(...at);
        }
        if (all.size > 3000) return;
        if (n.shadowRoot) walk(n.shadowRoot);
        for (const c of n.childNodes) walk(c);
    };
    if (document.body) walk(document.body);
    return [...all.values()];
})()"#;

/// What to open and how.
pub struct Look<'a> {
    pub url: String,
    pub size: (u32, u32),
    pub steps: &'a [Step],
    /// Seconds to wait for what a step looks for.
    pub patience: u64,
    /// Whose cookies and storage to use. Empty ones when it's left out.
    pub context: Option<&'a str>,
}

/// The first element a selector names, and one that can be seen when there is one. Agents are used to
/// Playwright, so its `:has-text("words")`, `text=words` and `nav >> text=words >> nth=1` work too.
pub const FIND: &str = r#"/** What's inside an element that a page keeps apart: a component's own part, or a frame of the same site. */
const within = e => { try { return e.shadowRoot || (e.tagName === 'IFRAME' || e.tagName === 'FRAME') && e.contentDocument || null; } catch { return null; } };
/** A part of the page and everything kept apart in it. */
const parts = top => [top, ...[top, ...top.querySelectorAll('*')].map(e => e.nodeType === 1 && within(e)).filter(Boolean).flatMap(parts)];
/** The words someone sees in an element, with the ones kept apart in it. */
const wordsIn = top => {
    const shown = e => e.getClientRects().length || getComputedStyle(e).display === 'contents', own = p => p.nodeType === 1 ? [p] : p.body ? [p.body] : [...p.children];
    return parts(top).flatMap((p, i) => own(p).filter(e => !i || shown(e) && !/^(STYLE|SCRIPT|LINK|TEMPLATE)$/.test(e.tagName)).map(e => e.innerText || '')).filter(t => t.trim()).join('\n');
};
/** Those words with a space between boxes that stand side by side, like the cells of a grid. A browser writes the
    cells 7 and 48 as 748. */
const spaced = all => {
    let at = 0;
    for (const p of parts(document)) for (const e of p.querySelectorAll('*')) {
        const boxes = e.children;
        if (boxes.length < 2 || boxes.length > 200 || !e.innerText || ![...boxes].every(c => /^inline-(block|flex|grid|table)$/.test(getComputedStyle(c).display) || !c.innerText)) continue;
        const words = [...boxes].map(c => c.innerText || '').filter(t => t.trim()), one = words.join('');
        const i = words.length > 1 && !one.includes('\n') ? all.indexOf(one, at) : -1;
        if (i < 0) continue;
        all = all.slice(0, i) + words.join(' ') + all.slice(i + one.length);
        at = i + words.join(' ').length;
    }
    return all;
};
/** How far inside a frame's own box its page begins: past the border and the padding. */
const insetOf = f => { const s = f.ownerDocument.defaultView.getComputedStyle(f); return [f.clientLeft + parseFloat(s.paddingLeft), f.clientTop + parseFloat(s.paddingTop)]; };
/** Where an element is on the whole page, also when it's in a frame. */
const placeOf = e => {
    const r = e.getBoundingClientRect(), out = { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    for (let w = e.ownerDocument.defaultView; w && w !== window && w.frameElement; w = w.parent) { const f = w.frameElement, b = f.getBoundingClientRect(), by = f.offsetWidth ? b.width / f.offsetWidth : 1, [left, top] = insetOf(f); out.x = b.left + (left + out.x) * by; out.y = b.top + (top + out.y) * by; }
    return out;
};
/** What's on top there, as deep as it goes, with the place inside its own frame. */
const topAt = (x, y) => {
    for (let doc = document, e = null; ;) {
        const n = doc.elementFromPoint(x, y);
        if (!n || n === e) return { on: e, x, y };
        e = n;
        const inner = within(e);
        if (!inner) return { on: e, x, y };
        if (inner.nodeType === 9) { const b = e.getBoundingClientRect(), by = e.offsetWidth ? b.width / e.offsetWidth : 1, [left, top] = insetOf(e); x = (x - b.left) / by - left; y = (y - b.top) / by - top; }
        doc = inner;
    }
};
/** A page made on the server is there before its scripts listen to it, and what's done to it until then is lost.
    This says if they do, for Next, React Router and Nuxt. Elsewhere there's no way to tell. */
const awake = e => {
    const w = e?.ownerDocument.defaultView;
    if (!w) return true;
    const vue = w.document.getElementById('__nuxt');
    if (vue) return !!vue.__vue_app__ || !vue.contains(e);
    if (!(w.__next_f || w.__NEXT_DATA__ || w.__remixContext || w.__reactRouterContext)) return true;
    for (; e; e = e.parentElement) if (Object.keys(e).some(k => k.startsWith('__react'))) return true;
    return false;
};
/** Nobody can type in it. */
const off = e => !!e && (!!e.matches?.(':disabled') || e.readOnly === true);
const holds = (a, b) => { for (; b; b = b.assignedSlot || b.parentNode || b.host || b.defaultView?.frameElement) if (a === b) return true; return false; };
/** Scrolls to an element, unless it can be clicked where it is. Some pages, like maps, put themselves back when they're
    scrolled, and then the click would miss. */
const reach = e => { const { x, y } = placeOf(e), { on } = topAt(x, y); if (!on || !holds(e, on)) e.scrollIntoView({ block: 'center', behavior: 'instant' }); };
/** The words in an element, also while it's hidden. What a script or the title says isn't on the page. */
const textOf = e => /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|HEAD|TITLE)$/.test(e.tagName) ? '' : String(e.innerText || e.value || [...e.childNodes].map(n => n.nodeType === 3 ? n.data : n.nodeType === 1 ? textOf(n) : '').join(''));
/** Whether someone can see it. What's in a list that's closed counts, and so does what has no box of its own. */
const shown = e => {
    if (e.matches('option, optgroup')) return !!e.closest('select')?.getClientRects().length;
    if (getComputedStyle(e).display === 'contents') { const r = e.ownerDocument.createRange(); r.selectNodeContents(e); return r.getClientRects().length > 0; }
    return e.getClientRects().length > 0 && getComputedStyle(e).visibility === 'visible';
};
const find = full => {
    // `text=/that|this/i` is a pattern in Playwright.
    const pattern = words => { const m = words.match(/^\/(.+)\/([imsu]*)$/s); try { return m && new RegExp(m[1], m[2]); } catch { return null; } };
    const says = words => { const like = pattern(words); return e => like ? like.test(textOf(e)) : textOf(e).toLowerCase().includes(words.toLowerCase()); };
    const has = words => e => says(words)(e) || !!within(e) && wordsIn(e).toLowerCase().includes(words.toLowerCase());
    const innermost = (words, top) => [...top.querySelectorAll('*')].filter(e => says(words)(e) && ![...e.children].some(says(words)));
    // What's before a :has-text is looked up as CSS, and what's after it is looked up inside what that found.
    const narrow = (some, rest) => {
        const m = rest.match(/^(.*?):(?:has-)?text(?:-is)?\((["'])(.*?)\2\)(.*)$/s), css = m ? m[1] : rest;
        const [, own, inner] = css.match(/^((?:\[[^\]]*\]|\([^)]*\)|[^\s>+~[(])*)(.*)$/s);
        if (own) some = some.filter(e => e.matches(own));
        if (inner.trim()) some = [...new Set(some.flatMap(e => [...e.querySelectorAll(':scope ' + inner + (/[\s>]$/.test(inner) ? '*' : ''))]))];
        return m ? narrow(some.filter(has(m[3])), m[4]) : some;
    };
    const inside = (top, sel) => {
        const m = sel.match(/^(.*?):(?:has-)?text(?:-is)?\((["'])(.*?)\2\)(.*)$/s);
        return sel.startsWith('text=') ? innermost(sel.slice(5).replace(/^(["'])(.*)\1$/, '$2'), top)
            : !m ? [...top.querySelectorAll(sel)]
            : narrow(m[1] ? [...top.querySelectorAll(/[\s>]$/.test(m[1]) ? m[1] + '*' : m[1])].filter(has(m[3])) : innermost(m[3], top), m[4]);
    };
    // Each part is looked up inside what the one before it found. A >> in quotes is only text.
    const look = (sel, apart) => {
        let all = [document];
        for (const part of sel.replace(/("[^"]*"|'[^']*')|>>/g, (_, quoted) => quoted || '\0').split('\0')) {
            const nth = part.trim().match(/^nth=(-?\d+)$/);
            all = nth ? [all.at(+nth[1])].filter(Boolean) : [...new Set(all.flatMap(top => apart ? parts(top) : [top]).flatMap(top => inside(top, part.trim())))];
        }
        return all;
    };
    const seen = shown, plain = look(full, false);
    if (plain.some(seen)) return plain.find(seen);
    // Then in what the page keeps apart. There, what `form input` names can be on two sides of an edge.
    const deep = look(full, true), split = full.replace(/("[^"]*"|'[^']*'|\([^)]*\)|\[[^\]]*\])|(?<![\s>+~,])\s+(?![\s>+~,])/g, (_, kept) => kept || ' >> ');
    const all = deep.length ? deep : full.includes('text=') || split === full ? plain : [...look(split, true), ...plain];
    return all.find(seen) || all[0];
};
/** What a step waits for. Words have to be showing. Anything else only has to be there, like a mark on the page. */
const come = full => { const e = find(full); return e && (!/(^|>>)\s*text=[^>]*(>>\s*nth=-?\d+\s*)?$/.test(full) || shown(e)) ? e : null; };"#;

/// What the keyboard does, for the steps taken here and the ones taken in App. `keyOf` reads a key like `j`,
/// `Enter` or `Control+z`. `put` sets a field that isn't typed in, like a list or a date, and says if it was one.
pub const HANDS: &str = r#"const keyOf = full => {
    const held = { ctrlKey: false, metaKey: false, altKey: false, shiftKey: false }, mac = /Mac/.test(navigator.platform);
    const names = { control: 'ctrlKey', ctrl: 'ctrlKey', meta: 'metaKey', cmd: 'metaKey', command: 'metaKey', alt: 'altKey', option: 'altKey', shift: 'shiftKey', controlormeta: mac ? 'metaKey' : 'ctrlKey' };
    let key = full;
    for (let m; (m = key.match(/^([a-z]+)\+(?=.)/i)) && names[m[1].toLowerCase()];) { held[names[m[1].toLowerCase()]] = true; key = key.slice(m[0].length); }
    key = { Esc: 'Escape', Return: 'Enter', Space: ' ', Up: 'ArrowUp', Down: 'ArrowDown', Left: 'ArrowLeft', Right: 'ArrowRight', Del: 'Delete' }[key] || key.replace(/^Key([A-Z])$/, (_, l) => l.toLowerCase()).replace(/^Digit(\d)$/, '$1');
    if (held.shiftKey && key.length === 1) key = key.toUpperCase();
    const plain = /^[a-z0-9]$/i.test(key), up = key.toUpperCase();
    const keyCode = plain ? up.charCodeAt(0) : { Backspace: 8, Tab: 9, Enter: 13, Escape: 27, ' ': 32, PageUp: 33, PageDown: 34, End: 35, Home: 36, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Delete: 46 }[key] || 0;
    return { key, code: plain ? (/\d/.test(key) ? 'Digit' : 'Key') + up : key === ' ' ? 'Space' : key.length > 1 ? key : '', keyCode, ...held, shortcut: !held.altKey && (mac ? held.metaKey && !held.ctrlKey : held.ctrlKey && !held.metaKey) };
};
/** The field to type in, when what was named is a component around one. */
const isField = f => /^(INPUT|TEXTAREA|SELECT)$/.test(f.tagName) || f.isContentEditable;
const fieldOf = e => {
    if (isField(e)) return e;
    const all = parts(e).flatMap(p => [...p.querySelectorAll('input:not([type="hidden"]), textarea, select, [contenteditable]')]).filter(isField);
    return all.find(f => f.getClientRects().length) || all[0] || e;
};
const put = (e, text) => {
    // A frame has its own kinds of elements.
    const list = e.tagName === 'SELECT', kinds = e.ownerDocument.defaultView;
    if (!list && !(e.tagName === 'INPUT' && /^(date|time|datetime-local|month|week|color|range)$/.test(e.type))) return false;
    if (list) text = [...e.options].find(o => o.value === text || o.text.trim() === text)?.value ?? text;
    // Past what a framework put over it, or it wouldn't notice.
    Object.getOwnPropertyDescriptor((list ? kinds.HTMLSelectElement : kinds.HTMLInputElement).prototype, 'value').set.call(e, text);
    for (const kind of ['input', 'change']) e.dispatchEvent(new Event(kind, { bubbles: true, composed: true }));
    return true;
};"#;

/// Taller pages are cut off here.
const TALLEST: u64 = 6000;

fn chrome() -> Result<PathBuf, String> {
    let known = [
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Chromium.app/Contents/MacOS/Chromium",
        "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
        "/usr/bin/google-chrome",
        "/usr/bin/chromium",
        "/usr/bin/chromium-browser",
    ];
    std::env::var_os("CHROME").map(PathBuf::from).into_iter().chain(known.iter().map(PathBuf::from)).find(|p| p.exists())
        .ok_or_else(|| "Chrome wasn't found, so pages can't be opened. Set CHROME to its path.".into())
}

#[cfg(not(unix))]
pub struct Browser;

#[cfg(not(unix))]
impl Browser {
    pub fn open() -> Result<Browser, String> {
        chrome().and(Err("Pages can't be checked on Windows yet.".into()))
    }

    pub fn gone(&mut self) -> bool { false }
    pub fn visit(&mut self, _: &Look, _: &dyn Fn(&str) -> Result<(), String>) -> Result<Seen, String> { Err("Pages can't be checked on Windows yet.".into()) }
    pub fn context(&mut self) -> Result<String, String> { Err("Pages can't be checked on Windows yet.".into()) }
    pub fn cookies(&mut self, _: &str) -> Result<Cookies, String> { Ok(Default::default()) }
    pub fn set_cookies(&mut self, _: &str, _: &str, _: &Cookies) -> Result<(), String> { Ok(()) }
}

pub type Cookies = std::collections::BTreeMap<String, String>;

#[cfg(unix)]
pub use pipe::Browser;

#[cfg(unix)]
mod pipe {
    use super::*;
    use std::io::{BufRead, BufReader, Write};
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    use std::os::unix::process::CommandExt;
    use std::sync::mpsc::{Receiver, RecvTimeoutError};
    use std::time::{Duration, Instant};

    pub struct Browser {
        child: std::process::Child,
        /// Its folder, which goes with it.
        profile: std::path::PathBuf,
        to: std::fs::File,
        from: Receiver<Value>,
        id: u64,
        session: Option<String>,
        errors: Vec<String>,
        loaded: bool,
        /// The page's main frame, and whether it's loading something.
        frame: String,
        loading: bool,
        /// The last picture stayed the same for as long as it was asked to.
        still: bool,
        /// What the page's alerts and questions said.
        said: Vec<String>,
        /// The HTTP status of the page it's on.
        status: Option<i64>,
        /// Something was sent that may have saved something.
        sent: bool,
    }

    /// Both ends of a pipe, numbered above the ones Chrome expects its own at.
    fn pipe() -> Result<(OwnedFd, OwnedFd), String> {
        let mut fds = [0; 2];
        // SAFETY: plain calls on file descriptors made here and owned from here on.
        unsafe {
            if libc::pipe(fds.as_mut_ptr()) != 0 { return Err("couldn't make a pipe to Chrome".into()); }
            let high = fds.map(|fd| { let h = libc::fcntl(fd, libc::F_DUPFD_CLOEXEC, 10); libc::close(fd); h });
            if high.iter().any(|&h| h < 0) { return Err("couldn't make a pipe to Chrome".into()); }
            Ok((OwnedFd::from_raw_fd(high[0]), OwnedFd::from_raw_fd(high[1])))
        }
    }

    impl Browser {
        /// A fresh browser with an empty profile, kept in `profile`.
        pub fn open() -> Result<Browser, String> {
            static COUNT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
            let profile = std::env::temp_dir().join(format!("perspica-run-{}-chrome{}", std::process::id(), COUNT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)));
            let (chrome_reads, we_write) = pipe()?;
            let (we_read, chrome_writes) = pipe()?;
            let (r, w) = (chrome_reads.as_raw_fd(), chrome_writes.as_raw_fd());
            let mut cmd = std::process::Command::new(chrome()?);
            cmd.args(["--headless=new", "--remote-debugging-pipe", "--no-first-run", "--hide-scrollbars", "--force-prefers-reduced-motion"])
                .arg(format!("--user-data-dir={}", profile.display()))
                .stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null())
                .process_group(0);
            // SAFETY: only dup2 runs between fork and exec. Chrome reads commands on 3 and answers on 4.
            unsafe { cmd.pre_exec(move || if libc::dup2(r, 3) < 0 || libc::dup2(w, 4) < 0 { Err(std::io::Error::last_os_error()) } else { Ok(()) }); }
            let mut child = cmd.spawn().map_err(|e| format!("couldn't start Chrome: {e}"))?;
            crate::preview::started(&mut child);
            let (tx, from) = std::sync::mpsc::channel();
            std::thread::spawn(move || {
                let mut messages = BufReader::new(std::fs::File::from(we_read)).split(0);
                while let Some(Ok(m)) = messages.next() {
                    if serde_json::from_slice(&m).is_ok_and(|v| tx.send(v).is_err()) { return; }
                }
            });
            let mut b = Browser { profile, said: vec![], status: None, sent: false, child, to: std::fs::File::from(we_write), from, id: 0, session: None, errors: vec![], loaded: false, frame: String::new(), loading: false, still: true };
            b.call("Target.getTargets", json!({}))?;
            Ok(b)
        }

        /// It ended by itself, so it can't open anything any more.
        pub fn gone(&mut self) -> bool { !matches!(self.child.try_wait(), Ok(None)) }

        fn event(&mut self, m: &Value) {
            match m["method"].as_str() {
                Some("Page.loadEventFired") => self.loaded = true,
                Some("Page.frameStartedLoading") if m["params"]["frameId"] == self.frame => self.loading = true,
                Some("Page.frameStoppedLoading") if m["params"]["frameId"] == self.frame => self.loading = false,
                Some("Runtime.exceptionThrown") => {
                    let d = &m["params"]["exceptionDetails"];
                    let text = d["exception"]["description"].as_str().or(d["text"].as_str()).unwrap_or("an error");
                    self.errors.push(text.lines().next().unwrap_or_default().to_string());
                }
                Some("Runtime.consoleAPICalled") if m["params"]["type"] == "error" => {
                    let args = m["params"]["args"].as_array().into_iter().flatten().map(logged).collect::<Vec<_>>();
                    self.errors.push(args.join(" "));
                }
                Some("Network.responseReceived") if m["params"]["type"] == "Document" && m["params"]["frameId"] == self.frame => self.status = m["params"]["response"]["status"].as_i64(),
                Some("Network.requestWillBeSent") if !matches!(m["params"]["request"]["method"].as_str(), Some("GET" | "HEAD" | "OPTIONS") | None) => self.sent = true,
                Some("Network.webSocketFrameSent") => self.sent |= !heartbeat(m["params"]["response"]["payloadData"].as_str().unwrap_or_default()),
                // The page stands still until someone answers.
                Some("Page.javascriptDialogOpening") => {
                    let p = &m["params"];
                    self.said.push(p["message"].as_str().unwrap_or_default().to_string());
                    self.tell("Page.handleJavaScriptDialog", json!({ "accept": true, "promptText": p["defaultPrompt"] }));
                }
                _ => {}
            }
        }

        /// Sends something without waiting for an answer.
        fn tell(&mut self, method: &str, params: Value) {
            self.id += 1;
            let mut m = json!({ "id": self.id, "method": method, "params": params });
            if let Some(s) = &self.session { m["sessionId"] = s.clone().into(); }
            let _ = self.to.write_all(format!("{m}\0").as_bytes());
        }

        fn call(&mut self, method: &str, params: Value) -> Result<Value, String> { self.call_for(method, params, 20) }

        fn call_for(&mut self, method: &str, params: Value, seconds: u64) -> Result<Value, String> {
            self.id += 1;
            // Answering a dialog in the meantime takes another number.
            let id = self.id;
            let mut m = json!({ "id": id, "method": method, "params": params });
            if let Some(s) = &self.session { m["sessionId"] = s.clone().into(); }
            self.to.write_all(format!("{m}\0").as_bytes()).map_err(|_| "Chrome stopped".to_string())?;
            let end = Instant::now() + Duration::from_secs(seconds);
            loop {
                match self.from.recv_timeout(end.saturating_duration_since(Instant::now())) {
                    Ok(r) if r["id"] == id => {
                        return match r["error"]["message"].as_str() { Some(e) => Err(e.to_string()), None => Ok(r["result"].clone()) };
                    }
                    Ok(r) => self.event(&r),
                    Err(RecvTimeoutError::Timeout) => return Err("Chrome didn't answer in time".into()),
                    Err(_) => return Err("Chrome stopped".into()),
                }
            }
        }

        fn eval(&mut self, js: &str) -> Result<Value, String> {
            let r = self.call("Runtime.evaluate", json!({ "expression": js, "awaitPromise": true, "returnByValue": true }))?;
            match r["exceptionDetails"]["exception"]["description"].as_str() { Some(e) => Err(e.lines().next().unwrap_or_default().into()), None => Ok(r["result"]["value"].clone()) }
        }

        fn wait_for(&mut self, js: &str, seconds: u64) -> bool {
            let end = Instant::now() + Duration::from_secs(seconds);
            while Instant::now() < end {
                if self.eval(js).is_ok_and(|v| v == true) { return true; }
                std::thread::sleep(Duration::from_millis(60));
            }
            false
        }

        /// Waits for what a selector names.
        fn find(&mut self, sel: &str, patience: u64, missing: String) -> Result<(), String> {
            if self.eval(&format!("(() => {{ {FIND} try {{ find({}); return true; }} catch {{ return false; }} }})()", json!(sel)))? == false {
                return Err(format!("{sel} isn't a selector this understands. It can be CSS, with :has-text(\"some words\") in it."));
            }
            if self.wait_for(&format!("(() => {{ {FIND} return !!find({}); }})()", json!(sel)), patience) { Ok(()) } else { Err(missing) }
        }

        fn press(&mut self, name: &str) -> Result<(), String> {
            let k = self.eval(&format!("(() => {{ {HANDS} return keyOf({}); }})()", json!(name)))?;
            let held = ["altKey", "ctrlKey", "metaKey", "shiftKey"].iter().enumerate().map(|(i, h)| if k[h] == true { 1 << i } else { 0 }).sum::<i32>();
            let key = k["key"].as_str().unwrap_or_default();
            let mut e = json!({ "type": "keyDown", "key": key, "code": k["code"], "windowsVirtualKeyCode": k["keyCode"], "modifiers": held });
            // With only Shift held, or nothing, it's text.
            if held & 7 == 0 { if let Some(t) = if key == "Enter" { Some("\r") } else { Some(key).filter(|k| k.chars().count() == 1) } { e["text"] = t.into(); } }
            if let Some(does) = mac_command(held, key) { e["commands"] = json!([does]); }
            self.call("Input.dispatchKeyEvent", e.clone())?;
            e["type"] = "keyUp".into();
            if let Some(o) = e.as_object_mut() { o.remove("text"); o.remove("commands"); }
            self.call("Input.dispatchKeyEvent", e).map(|_| ())
        }

        fn step(&mut self, s: &Step, patience: u64, run: &dyn Fn(&str) -> Result<(), String>) -> Result<(), String> {
            if let Some(sel) = &s.click {
                self.find(sel, patience, format!("There's no {sel} to click."))?;
                self.wait_for(&format!("(() => {{ {FIND} return awake(find({})); }})()", json!(sel)), 3);
                if !self.wait_for(&format!("(() => {{ {FIND} return !!find({})?.getClientRects().length; }})()", json!(sel)), patience) {
                    return Err(format!("{sel} is there, but it's hidden."));
                }
                // Where it is once it has stopped moving, and nothing is on top of it, like a menu that's closing.
                let place = format!("(() => {{ {FIND} const e = find({}); if (!e) return null; reach(e); const {{ x, y }} = placeOf(e), {{ on }} = topAt(x, y); return [x, y, !on || holds(e.parentElement || e, on) || holds(on, e)]; }})()", json!(sel));
                let mut at = self.eval(&place)?;
                let end = Instant::now() + Duration::from_secs(2);
                while Instant::now() < end {
                    self.listen(60);
                    let now = self.eval(&place)?;
                    let still = now == at && now[2] == true;
                    if !now.is_null() { at = now; }
                    if still { break; }
                }
                if at[2] == false { return Err(format!("{sel} is there, but something else on the page is on top of it.")); }
                // A click has to look like a mouse's. Some pages leave out ones without a pressed button or a move before.
                for (kind, held) in [("mouseMoved", 0), ("mousePressed", 1), ("mouseReleased", 0)] {
                    let mut e = json!({ "type": kind, "x": at[0], "y": at[1], "buttons": held });
                    if kind != "mouseMoved" { e["button"] = "left".into(); e["clickCount"] = 1.into(); }
                    self.call("Input.dispatchMouseEvent", e)?;
                }
            }
            if let Some(key) = &s.press { self.press(key)?; }
            if let Some(sel) = &s.fill {
                self.find(sel, patience, format!("There's no {sel} to fill in."))?;
                self.wait_for(&format!("(() => {{ {FIND} return awake(find({})); }})()", json!(sel)), 3);
                if !self.wait_for(&format!("(() => {{ {FIND} {HANDS} return !off(fieldOf(find({}))); }})()", json!(sel)), 3) {
                    return Err(format!("{sel} is there, but nobody can type in it."));
                }
                let text = s.with.as_deref().unwrap_or_default();
                let done = self.eval(&format!("(() => {{ {FIND} {HANDS} const e = fieldOf(find({})); e.focus(); if (put(e, {})) return true; if (e.select) e.select(); else e.ownerDocument.getSelection().selectAllChildren(e); }})()", json!(sel), json!(text)))? == true;
                // An editor hears a moment later that everything in its field is selected, and selects its own text then.
                if !done { self.eval("new Promise(r => setTimeout(r, 60))")?; }
                // The last letter is typed, since some pages only look at a field when a key goes up.
                match text.chars().next_back() {
                    _ if done => {}
                    None => self.press("Backspace")?,
                    Some(last) if last == ' ' || last.is_ascii_graphic() => {
                        let start = &text[..text.len() - 1];
                        if !start.is_empty() { self.call("Input.insertText", json!({ "text": start }))?; }
                        self.press(&last.to_string())?;
                    }
                    Some(_) => { self.call("Input.insertText", json!({ "text": text }))?; }
                }
            }
            if let Some(command) = &s.command { run(command)?; }
            if let Some(sel) = &s.wait {
                self.find(sel, patience, format!("{sel} {NEVER}"))?;
                if !self.wait_for(&format!("(() => {{ {FIND} return !!come({}); }})()", json!(sel)), patience) { return Err(format!("{sel} {NEVER}")); }
            }
            Ok(())
        }

        /// Cookies and storage that nothing else shares.
        pub fn context(&mut self) -> Result<String, String> {
            let session = self.session.take();
            let r = self.call("Target.createBrowserContext", json!({}));
            self.session = session;
            r.map(|v| v["browserContextId"].as_str().unwrap_or_default().to_string())
        }

        pub fn cookies(&mut self, context: &str) -> Result<Cookies, String> {
            let r = self.call("Storage.getCookies", json!({ "browserContextId": context }))?;
            Ok(r["cookies"].as_array().into_iter().flatten().filter_map(|c| Some((c["name"].as_str()?.to_string(), c["value"].as_str()?.to_string()))).collect())
        }

        pub fn set_cookies(&mut self, context: &str, url: &str, cookies: &Cookies) -> Result<(), String> {
            let list: Vec<Value> = cookies.iter().map(|(k, v)| json!({ "name": k, "value": v, "url": url })).collect();
            self.call("Storage.setCookies", json!({ "browserContextId": context, "cookies": list })).map(|_| ())
        }

        /// Opens the page in a tab of its own, takes the steps, and returns how it looks once it stops moving.
        pub fn visit(&mut self, look: &Look, run: &dyn Fn(&str) -> Result<(), String>) -> Result<Seen, String> {
            let context = match look.context { Some(c) => c.to_string(), None => self.context()? };
            let target = self.call("Target.createTarget", json!({ "url": "about:blank", "browserContextId": context }))?["targetId"].clone();
            let attached = self.call("Target.attachToTarget", json!({ "targetId": target, "flatten": true }))?;
            self.session = attached["sessionId"].as_str().map(str::to_string);
            let seen = self.look(look, run);
            self.session = None;
            let _ = self.call("Target.closeTarget", json!({ "targetId": target }));
            if look.context.is_none() { let _ = self.call("Target.disposeBrowserContext", json!({ "browserContextId": context })); }
            seen
        }

        fn look(&mut self, look: &Look, run: &dyn Fn(&str) -> Result<(), String>) -> Result<Seen, String> {
            self.errors.clear();
            self.said.clear();
            (self.loaded, self.loading) = (false, false);
            self.call("Page.enable", json!({}))?;
            self.call("Runtime.enable", json!({}))?;
            self.call("Network.enable", json!({}))?;
            // The blinking cursor in a text field would never look the same twice.
            self.call("Page.addScriptToEvaluateOnNewDocument", json!({ "source": "{ const s = new CSSStyleSheet(); s.replaceSync('* { caret-color: transparent !important }'); document.adoptedStyleSheets.push(s); }" }))?;
            self.frame = self.call("Page.getFrameTree", json!({}))?["frameTree"]["frame"]["id"].as_str().unwrap_or_default().to_string();
            self.status = None;
            self.call("Emulation.setDeviceMetricsOverride", json!({ "width": look.size.0, "height": look.size.1, "deviceScaleFactor": 1, "mobile": false }))?;
            // Or a page would be dark in the evening on a computer that goes dark by itself.
            self.call("Emulation.setEmulatedMedia", json!({ "features": [{ "name": "prefers-color-scheme", "value": "light" }] }))?;
            let nav = self.call("Page.navigate", json!({ "url": look.url }))?;
            // An error with nothing in it still answered. Chrome shows a page of its own for it.
            if let Some(e) = nav["errorText"].as_str().filter(|e| *e != "net::ERR_HTTP_RESPONSE_CODE_FAILURE") { return Err(format!("The page didn't open ({e}).")); }
            let end = Instant::now() + Duration::from_secs(15);
            while !self.loaded && Instant::now() < end { self.listen(30); }
            let (mut failed, mut failed_at, mut shots) = (None, None, vec![]);
            let mut acted = false;
            for (i, s) in look.steps.iter().enumerate() {
                let now = self.settle()?;
                if i > 0 { shots.push(now); }
                // What a page sends by itself as it opens isn't someone doing something, and neither is waiting.
                if !acted && s.wait.is_none() { (acted, self.sent) = (true, false); }
                if let Err(e) = self.step(s, look.patience, run) { (failed, failed_at) = (Some(e), Some(i)); break; }
            }
            let mut image = self.settle_for(800, 5)?;
            let still = self.still;
            // The whole page, not only what fits in the window.
            let tall = self.eval("Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight || 0)")?.as_u64().unwrap_or(0).min(TALLEST);
            let clip = json!({ "x": 0, "y": 0, "width": look.size.0, "height": tall, "scale": 1 });
            let whole = |b: &mut Self| match tall > look.size.1.into() {
                true => b.call("Page.captureScreenshot", json!({ "format": "png", "captureBeyondViewport": true, "clip": clip })).ok().and_then(|v| v["data"].as_str().map(String::from)),
                false => None,
            };
            if let Some(all) = whole(self) { image = all; }
            let words = format!("(() => {{ {FIND} return document.body ? spaced(wordsIn(document)) : ''; }})()");
            let (mut moving, mut earlier) = (vec![], None);
            if !still {
                earlier = self.eval(&words)?.as_str().map(String::from);
                for ms in [250, 400, 550] {
                    self.listen(ms);
                    moving.push(match whole(self) { Some(all) => all, None => self.shot()? });
                }
                moving.retain(|m| *m != image);
            }
            let mut text = self.eval(&words)?.as_str().unwrap_or_default().to_string();
            for s in self.said.drain(..) { text.push_str(&format!("\n(asked or said: {s})")); }
            let ages = serde_json::from_value(self.eval(AGES)?).unwrap_or_default();
            let values = serde_json::from_value(self.eval(VALUES)?).unwrap_or_default();
            let clock = serde_json::from_value(self.eval("(() => { const d = new Date(); return [d.getHours() * 60 + d.getMinutes(), d.getUTCHours() * 60 + d.getUTCMinutes()]; })()")?).ok();
            let blocks = serde_json::from_value(self.eval(BLOCKS)?).unwrap_or_default();
            let status = self.status;
            let mut problems = std::mem::take(&mut self.errors);
            problems.extend(failed.clone());
            let saved = acted && self.sent || look.steps.iter().any(|s| s.command.is_some());
            Ok(Seen { image, moving, shots, text, earlier, problems, failed, failed_at, status, ages, values, clock, blocks, saved })
        }

        /// Reads what Chrome has to say for a moment.
        fn listen(&mut self, ms: u64) {
            let end = Instant::now() + Duration::from_millis(ms);
            while let Ok(m) = self.from.recv_timeout(end.saturating_duration_since(Instant::now())) { self.event(&m); }
        }

        fn settle(&mut self) -> Result<String, String> { self.settle_for(120, 2) }

        /// Waits until a page a step went to has loaded, and then until its picture stays the same for
        /// `still` milliseconds, for up to `most` seconds. Pages often show a list first and its
        /// numbers a moment later.
        fn settle_for(&mut self, still: u64, most: u64) -> Result<String, String> {
            self.listen(80);
            let end = Instant::now() + Duration::from_secs(10);
            while self.loading && Instant::now() < end { self.listen(40); }
            let mut last = self.shot()?;
            let end = Instant::now() + Duration::from_secs(most);
            let mut since = Instant::now();
            loop {
                self.listen(120);
                // The badge of Next's dev server isn't part of the app. A video looks different until it has loaded.
                let busy = self.eval("(() => { document.querySelectorAll('nextjs-portal').forEach(p => p.shadowRoot?.querySelectorAll('[data-nextjs-toast]').forEach(e => { e.style.display = 'none'; })); return [...document.querySelectorAll('video')].some(v => v.networkState === 2 && v.readyState < 2); })()").is_ok_and(|v| v == true);
                let now = self.shot()?;
                if now != last { since = Instant::now(); }
                self.still = !busy && now == last && since.elapsed() >= Duration::from_millis(still);
                if self.still || Instant::now() > end { return Ok(now); }
                last = now;
            }
        }

        /// Chrome sometimes never answers when a picture is asked for as the page goes away. Asking
        /// again works.
        fn shot(&mut self) -> Result<String, String> {
            let mut r = Err(String::new());
            for _ in 0..4 {
                r = self.call_for("Page.captureScreenshot", json!({ "format": "png" }), 3);
                if let Ok(v) = &r { return Ok(v["data"].as_str().unwrap_or_default().to_string()); }
            }
            r.map(|_| String::new())
        }
    }

    impl Drop for Browser {
        fn drop(&mut self) {
            // Asked to close, Chrome takes its helper processes with it. Killed, it leaves them behind.
            self.session = None;
            let _ = self.call("Browser.close", json!({}));
            let end = Instant::now() + Duration::from_secs(3);
            while Instant::now() < end && matches!(self.child.try_wait(), Ok(None)) { std::thread::sleep(Duration::from_millis(20)); }
            crate::preview::stop(&mut self.child);
            let _ = std::fs::remove_dir_all(&self.profile);
        }
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn an_error_says_its_message() {
        let of = |v| super::logged(&v);
        assert_eq!(of(serde_json::json!({ "type": "string", "value": "No beans" })), "No beans");
        assert_eq!(of(serde_json::json!({ "type": "object", "description": "Object", "preview": { "properties": [{ "name": "hash", "type": "object", "value": "Object" }, { "name": "message", "type": "string", "value": "No beans" }] } })), "No beans");
        assert_eq!(of(serde_json::json!({ "type": "object", "description": "Object", "preview": { "properties": [] } })), "Object");
    }

    #[test]
    fn keeping_a_socket_open_saves_nothing() {
        for sent in ["2", "3", "{\"type\":\"ping\"}", "[\"3\",\"4\",\"phoenix\",\"heartbeat\",{}]"] { assert!(super::heartbeat(sent), "{sent}"); }
        for sent in ["42[\"pauseMonitor\",4]", "{\"type\":\"save\"}", "{\"type\":\"note\",\"text\":\"ping me when the build is done, please\"}"] { assert!(!super::heartbeat(sent), "{sent}"); }
    }
}
