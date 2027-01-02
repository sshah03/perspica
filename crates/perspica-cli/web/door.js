// Runs before a page's own scripts in Preview's App view (door.rs). It gives the page only its own
// version's cookies. It also signs in and takes a check's steps when it was asked to.
(() => {
    // Some pages load others and run what's in them, and this is in there too. Twice would hide every cookie.
    const ran = Symbol.for('perspica');
    if (window[ran]) return;
    Object.defineProperty(window, ran, { value: true });
    const prefix = "PREFIX", job = "JOB", alone = "ALONE";
    const own = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie');
    if (own) Object.defineProperty(Document.prototype, 'cookie', {
        configurable: true, enumerable: true,
        get() { return own.get.call(this).split('; ').filter(c => c.startsWith(prefix)).map(c => c.slice(prefix.length)).join('; '); },
        set(v) { own.set.call(this, prefix + String(v).trimStart().replace(/;\s*(domain=[^;]*|secure|samesite=none)(?=;|$)/gi, '')); },
    });
    // Real clicks and keys, and not the ones made for a check's steps.
    if (window !== top) for (const e of ['pointerdown', 'keydown']) addEventListener(e, v => { if (v.isTrusted) top.postMessage({ perspica: { hand: true } }, '*'); }, true);
    // Only in the frame perspica opened, not in a tab or in a frame of the page's own.
    if (!job || window === top || parent !== top) return;

    /*FIND*/
    const send = fetch.bind(window), wait = setTimeout.bind(window), sleep = ms => new Promise(r => wait(r, ms));
    const tell = (what, more) => send('/__perspica/' + what, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: job.id, ...more }) });
    const say = m => parent.postMessage({ perspica: { of: job.acts.length - job.signing - 1, ...m } }, '*');
    // perspica asks this of every page that loads. A picture or a PDF doesn't answer.
    addEventListener('message', e => { if (e.source === parent && e.data?.perspica === 'there') parent.postMessage({ perspica: { here: true } }, '*'); });
    let leaving = false, changed = 0;
    addEventListener('pagehide', () => { leaving = true; });
    addEventListener('beforeunload', () => { leaving = true; wait(() => { leaving = false; }, 5000); });
    new MutationObserver(() => { changed = Date.now(); }).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });

    /** Only one page in a browser has the keyboard, and a menu closes when its page loses it. So the two versions
        take their steps one after the other, and perspica says whose turn it is. */
    const turn = () => new Promise(go => {
        addEventListener('message', function on(e) { if (e.source === parent && e.data?.perspica === 'go') { removeEventListener('message', on); go(); } });
        say({ asks: true });
    });

    /** Waits until the page has loaded and stopped changing, for up to two seconds after that. */
    async function settle() {
        while (document.readyState !== 'complete' || leaving) await sleep(40);
        const start = Date.now();
        do await sleep(60); while (Date.now() - Math.max(changed, start) < 240 && Date.now() - start < 2000);
        while (leaving) await sleep(40);
    }

    async function found(sel, missing, seconds, look = find) {
        for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(60)) { const e = look(sel); if (e) return e; }
        throw new Error(missing);
    }

    async function seen(sel, seconds) {
        for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(60)) if (find(sel)?.getClientRects().length) return;
        throw new Error(`${sel} is there, but it's hidden.`);
    }

    /** Events are made the way the page or frame an element is in makes them. */
    const make = (e, kind, name, how) => e.dispatchEvent(new (e.ownerDocument.defaultView || window)[kind](name, how));

    /** A page can ask to hear where the mouse goes from a click on, like for a slider. There's no mouse behind a
        click that's made here, and what the browser says to that would end the page's own work on it. */
    function lendMouse(w) {
        for (const name of ['setPointerCapture', 'releasePointerCapture']) {
            const own = w.Element.prototype[name];
            if (!own.lent) (w.Element.prototype[name] = function (id) { try { own.call(this, id); } catch (e) { if (id !== 1 || e.name !== 'NotFoundError') throw e; } }).lent = true;
        }
    }

    async function click(e) {
        reach(e);
        const p = placeOf(e), { on, x: clientX, y: clientY } = topAt(p.x, p.y), to = on && holds(e, on) ? on : e;
        const how = { bubbles: true, cancelable: true, composed: true, view: to.ownerDocument.defaultView, clientX, clientY, detail: 1 }, pointer = { ...how, pointerId: 1, pointerType: 'mouse', isPrimary: true };
        lendMouse(to.ownerDocument.defaultView);
        make(to, 'PointerEvent', 'pointermove', pointer); make(to, 'MouseEvent', 'mousemove', how);
        // A page that takes the first of these for itself doesn't get the older ones, and the keyboard stays where it is.
        const old = make(to, 'PointerEvent', 'pointerdown', { ...pointer, buttons: 1 });
        if (old && make(to, 'MouseEvent', 'mousedown', { ...how, buttons: 1 })) {
            for (let f = to; f; f = f.assignedSlot || f.parentNode || f.host) if (f.matches?.('a[href], button, input, select, textarea, [tabindex], [contenteditable]')) { f.focus({ preventScroll: true }); break; }
            // In an editor the cursor goes where the click is.
            const doc = to.ownerDocument, at = to.isContentEditable && doc.caretRangeFromPoint(clientX, clientY);
            if (at) doc.getSelection().collapse(at.startContainer, at.startOffset);
            // A slider goes there too, and a click is in the middle.
            if (to.matches('[type="range"]') && !to.disabled) slide(to, (_, min, max) => (min + max) / 2);
        }
        // Nobody lets go the moment they press, and a page may only get to what it does with a press after it.
        await sleep(40);
        // When what was pressed is gone by then, a browser doesn't make a click of it.
        const there = to.isConnected ? to : topAt(p.x, p.y).on || document.body;
        make(there, 'PointerEvent', 'pointerup', pointer); if (old) make(there, 'MouseEvent', 'mouseup', how);
        if (there === to) make(to, 'MouseEvent', 'click', how);
    }

    function fill(e, text) {
        e.focus({ preventScroll: true });
        if (put(e, text)) return;
        const doc = e.ownerDocument, kinds = doc.defaultView;
        if (e.isContentEditable) { doc.getSelection().selectAllChildren(e); doc.execCommand(text ? 'insertText' : 'delete', false, text); return; }
        // Past what a framework put over it, or it wouldn't notice.
        Object.getOwnPropertyDescriptor((e.tagName === 'TEXTAREA' ? kinds.HTMLTextAreaElement : kinds.HTMLInputElement).prototype, 'value').set.call(e, text);
        make(e, 'InputEvent', 'input', { bubbles: true, composed: true, data: text, inputType: 'insertText' });
        make(e, 'Event', 'change', { bubbles: true });
    }

    /** What has the keyboard, inside components and frames too. */
    const focused = () => { for (let e = document.activeElement; ;) { const p = e && within(e), n = p?.activeElement; if (!n || n === p.body && !p.body.isContentEditable) return e || document.body || document.documentElement; e = n; } };

    /** Moves a slider, to what `to` makes of where it is and how far it goes. */
    const slide = (e, to) => {
        const min = +e.min || 0, max = Math.max(min, e.max === '' ? 100 : +e.max || 0), was = e.value, now = Math.min(max, Math.max(min, to(+was, min, max, +e.step || (e.step === 'any' ? (max - min) / 100 : 1))));
        if (now !== +was) put(e, String(now));
    };
    const slides = {
        ArrowLeft: (at, min, max, step) => at - step, ArrowDown: (at, min, max, step) => at - step, ArrowRight: (at, min, max, step) => at + step, ArrowUp: (at, min, max, step) => at + step,
        PageDown: (at, min, max, step) => at - Math.max(step, (max - min) / 10), PageUp: (at, min, max, step) => at + Math.max(step, (max - min) / 10), Home: (at, min) => min, End: (at, min, max) => max,
    };

    /** What's selected in a field is replaced by what is typed. Without that, typing goes on at the end. */
    const some = e => e.selectionStart < e.selectionEnd, kept = e => some(e) ? e.value.slice(0, e.selectionStart) : e.value, rest = e => some(e) ? e.value.slice(e.selectionEnd) : '';

    /** Presses a key, and does what the browser would with it, or `then`. */
    function press(name, then) {
        const e = focused(), k = keyOf(name), { key } = k, how = { ...k, which: k.keyCode, bubbles: true, cancelable: true, composed: true };
        const char = !k.ctrlKey && !k.metaKey && !k.altKey && (key.length === 1 || key === 'Enter');
        const goes = make(e, 'KeyboardEvent', 'keydown', how) && (!char || !!then || make(e, 'KeyboardEvent', 'keypress', { ...how, keyCode: key === 'Enter' ? 13 : key.charCodeAt(0), charCode: key === 'Enter' ? 13 : key.charCodeAt(0) })), typed = e.matches('input, textarea');
        if (then) then();
        else if (goes && key === 'Tab') {
            const doc = e.ownerDocument, all = [...doc.querySelectorAll('a[href], button, input, select, textarea, summary, iframe, [tabindex], [contenteditable]')].filter(o => o.tabIndex >= 0 && !o.disabled && o.getClientRects().length && getComputedStyle(o).visibility !== 'hidden');
            const at = all.indexOf(e), past = o => e.compareDocumentPosition(o) & (k.shiftKey ? Node.DOCUMENT_POSITION_PRECEDING : Node.DOCUMENT_POSITION_FOLLOWING);
            const next = at >= 0 ? all[at + (k.shiftKey ? -1 : 1)] : k.shiftKey ? all.filter(past).pop() : e === doc.body ? all[0] : all.find(past);
            if (next) { next.focus(); if (next.matches('input')) next.select?.(); } else e.blur();
        }
        else if (goes && k.shortcut && key === 'a') { if (typed) e.select(); else e.ownerDocument.execCommand('selectAll'); }
        else if (goes && !k.ctrlKey && !k.metaKey && !k.altKey) {
            if (key === 'Enter' && e.matches('input')) e.form?.requestSubmit();
            else if (key === 'Enter' && e.matches('a[href], button') || key === ' ' && e.matches('button, [type="checkbox"], [type="radio"]')) e.click();
            else if (slides[key] && e.matches('[type="range"]')) slide(e, slides[key]);
            else if (key === 'Enter' && e.matches('textarea')) fill(e, kept(e) + '\n' + rest(e));
            else if (e.isContentEditable) {
                const doc = e.ownerDocument, does = { Enter: k.shiftKey ? 'insertLineBreak' : 'insertParagraph', Backspace: 'delete', Delete: 'forwardDelete' }[key], goes = { ArrowLeft: ['left', 'character'], ArrowRight: ['right', 'character'], ArrowUp: ['backward', 'line'], ArrowDown: ['forward', 'line'] }[key];
                if (goes) doc.getSelection().modify(k.shiftKey ? 'extend' : 'move', ...goes); else if (does || key.length === 1) doc.execCommand(does || 'insertText', false, does ? null : key);
            }
            else if (key === 'Backspace' && typed) fill(e, some(e) ? kept(e) + rest(e) : e.value.slice(0, -1));
            else if (key.length === 1 && typed) fill(e, kept(e) + key + rest(e));
        }
        make(e, 'KeyboardEvent', 'keyup', how);
    }

    async function take(s, i) {
        const seconds = i < job.signing ? 10 : 5;
        // The page may go away with a step, so the next one goes in the page after it. Waiting can be done again.
        const e = s.click ? await found(s.click, `There's no ${s.click} to click.`, seconds) : s.fill ? await found(s.fill, `There's no ${s.fill} to fill in.`, seconds) : null;
        if (e) for (const end = Date.now() + 3000; Date.now() < end && !awake(find(s.click || s.fill)); await sleep(60));
        if (s.click && !e.getClientRects().length) await seen(s.click, seconds);
        if (!s.wait) await tell('at', { at: i + 1 });
        // Someone who does this has the page in front of them. Getting the keyboard halfway through a click looks
        // like coming back from another window, and some pages drop the click then.
        if (!s.wait && !s.command && !document.hasFocus()) { window.focus(); await sleep(20); }
        if (s.click) await click(find(s.click) || e);
        // Some pages only look at a field when a key goes up.
        if (s.fill) {
            for (const end = Date.now() + 3000; off(fieldOf(find(s.fill))); await sleep(60)) if (Date.now() > end) throw new Error(`${s.fill} is there, but nobody can type in it.`);
            const named = fieldOf(find(s.fill));
            named.focus({ preventScroll: true });
            const e = isField(named) ? named : focused();
            if (!isField(e)) throw new Error(`${s.fill} isn't a field to type in.`);
            press((s.with || '').slice(-1) || 'Backspace', () => fill(e, s.with || ''));
        }
        if (s.press) press(s.press);
        if (s.command) { const r = await tell('run', { at: i }); if (!r.ok) throw new Error(await r.text()); }
        if (s.wait) await found(s.wait, `${s.wait} never appeared.`, seconds, come);
    }

    (async () => {
        let mine = false;
        // This app only works when the page around it is loaded in another way. perspica does that, and then begins again.
        if (alone && !crossOriginIsolated && !location.pathname.startsWith('/__perspica/')) await new Promise(stay => {
            addEventListener('message', function on(e) { if (e.source === parent && e.data?.perspica === 'stay') { removeEventListener('message', on); stay(); } });
            say({ alone: true });
        });
        for (let i = job.at; i < job.acts.length; i++) {
            const s = job.acts[i];
            say(i <= job.signing ? { opening: true, signing: i > 0 && i < job.signing } : { step: i - job.signing });
            if (s.go) {
                await tell('at', { at: i + 1 });
                const to = new URL(s.go, location.href);
                location.replace(to);
                // A page that only differs in what's after the # isn't loaded again by itself.
                if (to.href.split('#')[0] === location.href.split('#')[0]) location.reload();
                return;
            }
            await settle();
            if (!mine) { await turn(); mine = true; say(i < job.signing ? { opening: true, signing: true } : { step: i - job.signing }); }
            try { await take(s, i); } catch (e) { say(i < job.signing ? { failed: String(e.message || e) } : { stuck: i - job.signing, why: String(e.message || e) }); await tell('done').catch(() => {}); return; }
        }
        await settle();
        say({ done: true });
        // Both can be stopped by now, and then there's no one to tell.
        await tell('done').catch(() => {});
    })();
})();
