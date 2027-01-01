"""One browser tab driven over a flat CDP session.

Page scripts run in an isolated world ("pi"): the page cannot see or tamper with
them, and the Runtime domain is never enabled (a common automation tell).
"""
import asyncio
import base64
import contextlib
import json
import re
import time
from pathlib import Path
from urllib.parse import urlsplit

from .cdp import CDPClosed, CDPError, CDPTimeout

JS_DIR = Path(__file__).with_name('js')
SNAPSHOT_JS = (JS_DIR / 'snapshot.js').read_text()

READY_JS = ("[document.readyState, document.body ? document.body.innerText.length : 0, "
            "document.getElementsByTagName('*').length, location.href]")

FIRST_QUIET = 0.2   # how long a loaded page has stood at wait_ready's first look

# Resolve a snapshot ref to viewport coordinates for a real mouse click.
# Avoid scrolling an element that is already visible and hittable: forcing
# scrollIntoView({block: 'center'}) on floating popups / autocomplete options
# shifts containers that re-anchor on the next frame (Google Maps jumped 24px
# up and snapped back 1px past the option, landing on the listbox padding).
TARGET_JS = r'''((ref, allowScroll = true) => {
  const el = window.__pi?.refs?.get(ref);
  if (!el) return {error: 'stale'};
  if (!el.isConnected) return {error: 'detached'};
  const measure = () => {
    const r = el.getBoundingClientRect();
    const ownCx = r.left + r.width / 2, ownCy = r.top + r.height / 2;
    let x = ownCx, y = ownCy;
    let win = el.ownerDocument.defaultView;
    const inOwn = r.width > 0 && r.height > 0
      && ownCx >= 0 && ownCx <= (win ? win.innerWidth : window.innerWidth)
      && ownCy >= 0 && ownCy <= (win ? win.innerHeight : window.innerHeight);
    while (win && win.frameElement) {
      const f = win.frameElement.getBoundingClientRect();
      x += f.left; y += f.top; win = win.parent;
    }
    const inView = inOwn && x >= 0 && x <= window.innerWidth && y >= 0 && y <= window.innerHeight;
    let hit = false;
    if (inView) {
      const at = el.ownerDocument === document
        ? document.elementFromPoint(x, y)
        : el.ownerDocument.elementFromPoint(ownCx, ownCy);
      hit = !!at && (at === el || el.contains(at) || (at.closest && at.closest('label') && at.closest('label').control === el));
    }
    return {x, y, hit};
  };
  let pos = measure();
  let scrolled = false;
  if (allowScroll && !pos.hit) {
    el.scrollIntoView({block: 'center', inline: 'center', behavior: 'instant'});
    scrolled = true;
    pos = measure();
  }
  const tag = el.tagName.toLowerCase();
  const anchor = el.closest ? el.closest('a[href]') : null;
  return {x: pos.x, y: pos.y, hit: pos.hit, scrolled, tag, type: (el.type || '').toLowerCase(),
          editable: el.isContentEditable, href: anchor ? anchor.getAttribute('href') || '' : ''};
})'''

# Where a file for `ref` can go when clicking it opened no file chooser: the ref's own file
# input, one inside it or in its form or label, else the document's only one.
FILE_INPUT_JS = r'''((ref) => {
  const el = window.__pi?.refs?.get(ref);
  if (!el || !el.isConnected) return null;
  const isFile = (e) => e && e.tagName === 'INPUT' && (e.type || '').toLowerCase() === 'file';
  const inputs = (root) => Array.from(root.querySelectorAll('input[type=file]'));
  let found = isFile(el) ? el : null;
  if (!found && el.tagName === 'LABEL' && isFile(el.control)) found = el.control;
  if (!found) found = inputs(el)[0] || null;
  for (let up = el.parentElement, depth = 0; up && !found && depth < 4; up = up.parentElement, depth++) {
    const near = inputs(up);
    if (near.length === 1) found = near[0];
    if (up.tagName === 'FORM') break;
  }
  if (!found) { const all = inputs(el.ownerDocument); if (all.length === 1) found = all[0]; }
  return found;
})'''

# window.print() opens Chrome's print preview and does not return until a person closes it:
# the click that called it never answers (measured: the mouse release timed out after 10 s).
# In its place the call is counted, and the worker saves the page as a PDF.
PRINT_GUARD_JS = ("(() => { const k = Symbol.for('pi.print'); const f = function print() { window[k] = (window[k] | 0) + 1; };"
                  " try { Object.defineProperty(window, 'print', {value: f, writable: true, configurable: true, enumerable: true}); }"
                  " catch (e) {} })();")
PRINT_COUNT_JS = "(() => { const k = Symbol.for('pi.print'); const n = window[k] | 0; if (n) window[k] = 0; return n; })()"
# An address that leaves the browser for another program (mailto:, tel:, line://, intent://).
OTHER_APP = re.compile(r'^(?!(?:https?|about|blob|data|javascript|file|chrome|chrome-error|view-source|ws|wss):)[a-z][a-z0-9+.\-]*:', re.I)

JS_CLICK = r'''((ref) => {
  const el = window.__pi?.refs?.get(ref);
  if (!el || !el.isConnected) return false;
  el.click();
  return true;
})'''

FOCUS_JS = r'''((ref) => {
  const el = window.__pi?.refs?.get(ref);
  if (!el || !el.isConnected) return {error: 'stale'};
  const r = el.getBoundingClientRect();
  const win = el.ownerDocument.defaultView || window;
  if (r.top < 0 || r.bottom > win.innerHeight || r.left < 0 || r.right > win.innerWidth) {
    el.scrollIntoView({block: 'center', behavior: 'instant'});
  }
  el.focus();
  if (typeof el.select === 'function') { try { el.select(); } catch (e) {} }
  else if (el.isContentEditable) {
    const range = el.ownerDocument.createRange(); range.selectNodeContents(el);
    const sel = el.ownerDocument.getSelection(); sel.removeAllRanges(); sel.addRange(range);
  }
  const active = el.ownerDocument.activeElement;
  return {focused: active === el || el.contains(active), tag: el.tagName.toLowerCase(),
          type: (el.type || '').toLowerCase(), editable: el.isContentEditable};
})'''

VALUE_JS = r'''((ref) => {
  const el = window.__pi?.refs?.get(ref);
  if (!el) return null;
  return el.isContentEditable ? el.innerText : (el.value ?? null);
})'''

# Fallback for inputs that ignore inserted text: React-style native setter + events.
SET_VALUE_JS = r'''((ref, value) => {
  const el = window.__pi?.refs?.get(ref);
  if (!el) return false;
  const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
  setter.call(el, value);
  el.dispatchEvent(new Event('input', {bubbles: true}));
  el.dispatchEvent(new Event('change', {bubbles: true}));
  return true;
})'''

SELECT_JS = r'''((ref, wanted) => {
  const el = window.__pi?.refs?.get(ref);
  if (!el || !el.isConnected) return {error: 'stale'};
  if (el.tagName !== 'SELECT') return {error: 'not a <select>; click it, then click the option'};
  const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
  // "R10 台北車站" vs "台北車站": compare without a leading code too.
  const core = (s) => norm(s).replace(/^[a-z]{0,3}\d{1,4}[a-z]?[\s\-.:]*/i, '');
  const w = norm(wanted), wc = core(wanted);
  const options = Array.from(el.options).filter((o) => !o.disabled);
  const tests = [
    (o) => norm(o.text) === w, (o) => norm(o.value) === w, (o) => wc && core(o.text) === wc,
    (o) => w && norm(o.text).includes(w), (o) => wc && core(o.text).includes(wc),
    (o) => core(o.text).length >= 2 && wc.includes(core(o.text)),
  ];
  let option = null;
  for (const test of tests) { option = options.find(test); if (option) break; }
  if (!option) {
    const chars = new Set(wc.replace(/\s/g, ''));
    const near = options.filter((o) => [...core(o.text)].filter((c) => chars.has(c)).length >= Math.min(2, chars.size));
    return {error: 'no option matches', options: (near.length ? near : options).map((o) => o.text.trim()).slice(0, 40)};
  }
  el.value = option.value;
  option.selected = true;
  el.dispatchEvent(new Event('input', {bubbles: true}));
  el.dispatchEvent(new Event('change', {bubbles: true}));
  return {selected: option.text.trim()};
})'''

SCROLL_TARGET_JS = r'''((direction, ref = null) => {
  const doc = document.scrollingElement || document.documentElement;
  const body = document.body || doc;
  const isScrollableStyle = (el) => /(auto|scroll|overlay)/.test(getComputedStyle(el).overflowY);
  const canDocScroll = () => {
    if (!doc || doc.scrollHeight <= innerHeight + 2) return false;
    return !/^(hidden|clip)$/.test(getComputedStyle(doc).overflowY)
      && !/^(hidden|clip)$/.test(getComputedStyle(body).overflowY);
  };
  const canElScroll = (el) => !!el && el !== doc && el !== body
    && el.scrollHeight > el.clientHeight + 2 && isScrollableStyle(el);
  const canMove = (el) => {
    if (!el) return false;
    const ch = el === doc ? innerHeight : el.clientHeight;
    return (direction === 'up' || direction === 'top')
      ? el.scrollTop > 2
      : el.scrollTop + ch < el.scrollHeight - 2;
  };
  const hitPoint = (el) => {
    const r = el.getBoundingClientRect();
    const l = Math.max(0, r.left), ri = Math.min(innerWidth, r.right);
    const t = Math.max(0, r.top), b = Math.min(innerHeight, r.bottom);
    const vw = ri - l, vh = b - t;
    if (vw < 40 || vh < 40) return null;
    const probes = [
      [l + vw * 0.5, t + vh * 0.5],
      [l + vw * 0.25, t + vh * 0.5],
      [l + vw * 0.75, t + vh * 0.5],
      [l + vw * 0.5, t + vh * 0.25],
      [l + vw * 0.5, t + vh * 0.75],
    ];
    for (const [x, y] of probes) {
      const at = document.elementFromPoint(x, y);
      if (at && (at === el || el.contains(at))) return {x, y, area: vw * vh};
    }
    return null;
  };
  const pickBest = (root) => {
    let best = null;
    const nodes = root ? [root, ...root.querySelectorAll('*')] : document.querySelectorAll('*');
    for (const el of nodes) {
      if (!canElScroll(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 80 || r.height < 80) continue;
      const pt = hitPoint(el);
      if (!pt) continue;
      const movable = canMove(el) ? 1 : 0;
      if (!best || movable > best.movable || (movable === best.movable && pt.area > best.area)) {
        best = {el, x: pt.x, y: pt.y, area: pt.area, movable};
      }
    }
    return best;
  };
  const finish = (el, x, y, isDoc, found) => {
    const state = window.__pi || (window.__pi = {});
    state.lastScrollEl = el;
    return {
      x, y, isDoc, found,
      innerW: innerWidth, innerH: innerHeight,
      clientH: isDoc ? innerHeight : (el ? el.clientHeight : innerHeight),
      scrollTop: el ? el.scrollTop : 0,
      scrollHeight: el ? el.scrollHeight : innerHeight,
      canMove: canMove(el),
    };
  };

  if (ref) {
    const anchor = window.__pi?.refs?.get(ref);
    if (!anchor || !anchor.isConnected) return {error: 'stale'};
    for (let cur = anchor; cur; cur = cur.parentElement) {
      if (canElScroll(cur)) {
        const pt = hitPoint(cur);
        if (pt) return finish(cur, pt.x, pt.y, false, true);
        const r = cur.getBoundingClientRect();
        return finish(cur, Math.max(1, Math.min(innerWidth - 1, r.left + r.width / 2)),
          Math.max(1, Math.min(innerHeight - 1, r.top + r.height / 2)), false, true);
      }
    }
    if (canDocScroll()) return finish(doc, innerWidth / 2, innerHeight / 2, true, true);
    const r = anchor.getBoundingClientRect();
    return finish(doc, Math.max(1, Math.min(innerWidth - 1, r.left + r.width / 2)),
      Math.max(1, Math.min(innerHeight - 1, r.top + r.height / 2)), true, false);
  }

  // Prefer a scrollable container inside an open modal dialog over the page behind it.
  for (const dlg of document.querySelectorAll('dialog[open],[role=dialog],[role=alertdialog],[aria-modal=true]')) {
    const r = dlg.getBoundingClientRect();
    if (r.width < 80 || r.height < 80 || r.bottom <= 0 || r.top >= innerHeight) continue;
    const inDlg = pickBest(dlg);
    if (inDlg) return finish(inDlg.el, inDlg.x, inDlg.y, false, true);
  }

  // Normal scrollable document: wheel at viewport centre.
  if (canDocScroll()) return finish(doc, innerWidth / 2, innerHeight / 2, true, true);

  // Split-pane / SPA (Google Maps, Slack, Gmail): wheel over the largest visible inner scroller,
  // avoiding non-scrollable map canvases at viewport centre.
  const inner = pickBest(null);
  if (inner) return finish(inner.el, inner.x, inner.y, false, true);

  return finish(doc, innerWidth / 2, innerHeight / 2, true, false);
})'''

SCROLL_FALLBACK_JS = r'''((delta, prevTop, mode) => {
  const el = window.__pi?.lastScrollEl || document.scrollingElement || document.documentElement;
  if (!el) return false;
  if (mode === 'top' || mode === 'bottom') {
    el.scrollTo({top: mode === 'top' ? 0 : el.scrollHeight, behavior: 'instant'});
    return true;
  }
  if (Math.abs(el.scrollTop - prevTop) > 1) return false;
  const before = el.scrollTop;
  el.scrollTop = before + delta;
  return Math.abs(el.scrollTop - before) > 1;
})'''

KEYS = {
    'enter': ('Enter', 'Enter', 13, '\r'),
    'tab': ('Tab', 'Tab', 9, None),
    'escape': ('Escape', 'Escape', 27, None),
    'esc': ('Escape', 'Escape', 27, None),
    'backspace': ('Backspace', 'Backspace', 8, None),
    'delete': ('Delete', 'Delete', 46, None),
    'space': (' ', 'Space', 32, ' '),
    'arrowdown': ('ArrowDown', 'ArrowDown', 40, None),
    'arrowup': ('ArrowUp', 'ArrowUp', 38, None),
    'arrowleft': ('ArrowLeft', 'ArrowLeft', 37, None),
    'arrowright': ('ArrowRight', 'ArrowRight', 39, None),
    'pagedown': ('PageDown', 'PageDown', 34, None),
    'pageup': ('PageUp', 'PageUp', 33, None),
    'home': ('Home', 'Home', 36, None),
    'end': ('End', 'End', 35, None),
}


def site_of(url):
    """The site a URL belongs to: its last two host labels, three under com.tw/gov.tw/co.jp and the like."""
    parts = (urlsplit(url or '').hostname or '').split('.')
    wide = len(parts) >= 3 and len(parts[-1]) == 2 and parts[-2] in ('com', 'gov', 'net', 'org', 'edu', 'co', 'idv', 'ne', 'or', 'ac')
    return '.'.join(parts[-3 if wide else -2:])


class PageError(Exception):
    pass


class StaleRef(PageError):
    pass


class Tab:
    def __init__(self, chrome, target_id, session):
        self.chrome = chrome
        self.target_id = target_id
        self.session = session
        self.world = None
        self.dialogs = []
        self.created = time.monotonic()
        self.main_frame = target_id
        self.nav_pending = False   # a navigation of the main frame has started and not yet shown its document
        self.requests = {}         # the page's own XHR/fetch requests in flight: id -> start (after watch_network())
        # What an action did outside the page's own content (after watch_outside()):
        self.chooser = None        # the file chooser the page last opened: Page.fileChooserOpened + 'at', 'ref'
        self.other_apps = []       # addresses of other programs the page tried to open
        self.accept_dialogs = False  # answer OK to confirm boxes (one action, when the planner asks for it)
        self.auth_asked = None     # (address, time): the server answered 401 and the browser shows its own sign-in box

    @classmethod
    async def attach(cls, chrome, target_id, *, timeout=5.0):
        result = await chrome.conn.send('Target.attachToTarget', {'targetId': target_id, 'flatten': True},
                                        timeout=timeout)
        tab = cls(chrome, target_id, result['sessionId'])
        chrome.conn.on('Page.javascriptDialogOpening', tab._on_dialog, session=tab.session)
        chrome.conn.on('Page.frameStartedLoading', tab._on_frame_started, session=tab.session)
        chrome.conn.on('Page.frameNavigated', tab._on_frame_navigated, session=tab.session)
        chrome.conn.on('Page.frameStoppedLoading', tab._on_frame_stopped, session=tab.session)
        await tab.send('Page.enable', timeout=timeout)
        return tab

    async def watch_outside(self):
        """Follow what a page does outside its own content, for a session's tab. The file
        chooser is intercepted: Chrome's own is a system window no page tool can reach, and it
        stays open (ibon's upload, 2026-11-14). print() is counted instead of opening the preview."""
        conn = self.chrome.conn
        conn.on('Page.fileChooserOpened', self._on_chooser, session=self.session)
        conn.on('Page.frameRequestedNavigation', self._on_requested, session=self.session)
        await self.send('Page.setInterceptFileChooserDialog', {'enabled': True}, timeout=5)
        await self.send('Page.addScriptToEvaluateOnNewDocument', {'source': PRINT_GUARD_JS}, timeout=5)

    def _on_chooser(self, params):
        self.chooser = {**params, 'at': time.monotonic()}

    def _on_requested(self, params):
        url = str(params.get('url') or '')
        if OTHER_APP.match(url):
            self.other_apps.append(url[:300])
            del self.other_apps[:-3]

    def _on_dialog(self, params):
        # An open alert/confirm blocks the renderer and every later call would hang.
        # Alerts and leave-page prompts are accepted; confirm/prompt are dismissed (safe default).
        kind = params.get('type', 'alert')
        self.dialogs.append(f"{kind}: {str(params.get('message', ''))[:300]}")
        del self.dialogs[:-5]
        accept = kind in ('alert', 'beforeunload') or (kind == 'confirm' and self.accept_dialogs)
        if kind == 'confirm':
            self.dialogs[-1] += ' → answered OK' if accept else ' → answered Cancel'
        asyncio.get_running_loop().create_task(self._answer_dialog(accept))

    # A click on a link changes nothing on the page until the server answers: these events say
    # that a navigation is under way, so the wait after an action does not take the old page
    # for the result (seen with servers that take over a second to answer).
    def _on_frame_started(self, params):
        if params.get('frameId') == self.main_frame:
            self.nav_pending = True

    def _on_frame_navigated(self, params):
        frame = params.get('frame') or {}
        if not frame.get('parentId'):
            self.main_frame = frame.get('id') or self.main_frame
            self.nav_pending = False

    def _on_frame_stopped(self, params):
        if params.get('frameId') == self.main_frame:
            self.nav_pending = False

    async def watch_network(self):
        """Follow the page's XHR/fetch requests to its own site, for the wait after an action:
        momo's page 2 stood as "no such product" for a second while its request was out, and
        the THSR timetable came 2 s after its page. (Other sites' requests are ads and
        trackers; they never end on some pages.)"""
        conn = self.chrome.conn
        conn.on('Network.requestWillBeSent', self._on_request, session=self.session)
        conn.on('Network.loadingFinished', self._on_request_done, session=self.session)
        conn.on('Network.loadingFailed', self._on_request_done, session=self.session)
        conn.on('Network.responseReceived', self._on_response, session=self.session)
        await self.send('Network.enable', timeout=5)

    def _on_request(self, params):
        if params.get('type') not in ('XHR', 'Fetch'):
            return
        url = (params.get('request') or {}).get('url', '')
        if site_of(url) == site_of(params.get('documentURL', '')):
            if len(self.requests) > 300:
                self.requests.clear()
            self.requests[params.get('requestId')] = time.monotonic()

    def _on_response(self, params):
        response = params.get('response') or {}
        if params.get('type') == 'Document' and response.get('status') == 401 and params.get('frameId') == self.main_frame:
            headers = {str(k).lower() for k in (response.get('headers') or {})}
            if 'www-authenticate' in headers:
                self.auth_asked = (str(response.get('url') or '')[:200], time.monotonic())

    def _on_request_done(self, params):
        self.requests.pop(params.get('requestId'), None)

    def data_pending(self, since, max_age=3.0):
        """Is a request of the page's own that started after `since` still out? One out for
        longer than max_age is not counted (a long poll, a log call that never ends)."""
        now = time.monotonic()
        return any(at >= since and now - at < max_age for at in self.requests.values())

    async def _answer_dialog(self, accept):
        with contextlib.suppress(CDPError):
            await self.send('Page.handleJavaScriptDialog', {'accept': accept}, timeout=5)

    async def send(self, method, params=None, *, timeout=10.0):
        return await self.chrome.conn.send(method, params, session=self.session, timeout=timeout)

    async def _new_world(self, timeout):
        tree = await self.send('Page.getFrameTree', timeout=timeout)
        frame_id = tree['frameTree']['frame']['id']
        result = await self.send('Page.createIsolatedWorld', {
            'frameId': frame_id, 'worldName': 'pi', 'grantUniveralAccess': True}, timeout=timeout)
        return result['executionContextId']

    async def eval(self, expression, *, timeout=10.0):
        for attempt in (1, 2, 3):
            if self.world is None:
                self.world = await self._new_world(timeout)
            try:
                result = await self.send('Runtime.evaluate', {
                    'expression': expression, 'contextId': self.world,
                    'returnByValue': True}, timeout=timeout)
            except CDPError as error:
                # The isolated world dies with its document; make a new one.
                if 'context' in str(error).lower() and attempt < 3 and not isinstance(error, CDPTimeout):
                    self.world = None
                    await asyncio.sleep(0.1)
                    continue
                raise
            if 'exceptionDetails' in result:
                details = result['exceptionDetails']
                text = (details.get('exception') or {}).get('description') or details.get('text') or 'script error'
                raise PageError(text.splitlines()[0][:300])
            return (result.get('result') or {}).get('value')
        raise PageError('page kept replacing its document')

    async def call(self, function_source, *args, timeout=10.0):
        expression = f'({function_source})(' + ','.join(json.dumps(arg) for arg in args) + ')'
        return await self.eval(expression, timeout=timeout)

    async def goto(self, url, *, timeout=20.0):
        self.world = None
        result = await self.send('Page.navigate', {'url': url}, timeout=timeout)
        error = result.get('errorText')
        if error and error != 'net::ERR_ABORTED':
            raise PageError(f'{error} while loading {url}')

    async def ready_state(self, timeout=3.0):
        """[readyState, text length, element count, url], or None while the page cannot answer."""
        try:
            return await self.eval(READY_JS, timeout=timeout)
        except CDPTimeout:
            return None  # busy renderer
        except (PageError, CDPError):
            if self.chrome.conn.closed:
                raise CDPClosed('browser connection closed')
            return None

    async def wait_ready(self, timeout=10.0, *, quiet=0.5, min_chars=0, blank_ok=True,
                         tolerance=0.0, thin=0, react=None, stop=None, data_since=None,
                         first=None, first_since=None):
        """Wait until the document is parsed and its text and element count stop changing
        for `quiet` seconds. Returns False at the deadline (the page may still be usable).
        blank_ok=False: a tab still on about:blank is not ready (a popup that has not
        started loading its URL yet looks complete and quiet).
        tolerance: a change smaller than this share of the text or of the elements (and than
        20 characters / 10 elements) does not restart the quiet period. Ad slots and tickers
        kept news pages "changing" for 2-4 s after their content stood.
        thin: a page with fewer characters than this gets 2.5x the quiet period: an app's
        empty shell before its results arrive (Google Maps) is quiet too.
        react=(state, seconds): for the wait after an action; `state` is ready_state() from
        before it. When the page shows no difference from it and no navigation has started
        within `seconds`, the action changed nothing and the wait ends. A page that did react
        without leaving its document is also given those `seconds` at least: a result often
        comes a moment after the first sign of it (a pressed button, a "searching" line).
        stop: called at every look; a true result ends the wait (a popup has opened).
        data_since: a quiet page is waited for a little longer (3.5 s in all) while a request
        of its own that started after this time is still out (needs watch_network()).
        first: called once, at the first look that finds the page loaded (readyState
        complete), the same as FIRST_QUIET seconds before and with no request of its own
        (started after first_since) still out. The wait itself goes on as it would without
        it: the caller may read the page then, and learn at the end whether it stayed so.
        On 63 recorded actions (16 sites) there was such a look before the wait's end in
        41; in 38 of them it showed the page the wait ended on, 0.40 s sooner (median)."""
        started = time.monotonic()
        deadline = started + timeout
        base = None
        since = started
        reacted = react is None
        before = tuple(react[0][1:]) if react and react[0] else None
        floor = started + react[1] if react else started
        navigated = False
        while True:
            if stop is not None and stop():
                return True
            now = time.monotonic()
            remaining = deadline - now
            if remaining <= 0:
                return False
            navigated = navigated or self.nav_pending
            state = None if self.nav_pending else await self.ready_state(max(0.5, min(3.0, remaining)))
            now = time.monotonic()
            if state is None or state[0] == 'loading':
                navigated = True
            if not reacted:
                if self.nav_pending or state is None or state[0] == 'loading' or tuple(state[1:]) != before:
                    reacted = True
                elif now - started >= react[1]:
                    return True
                elif (first is not None and now - started >= FIRST_QUIET and state[0] == 'complete'
                      and not self.data_pending(first_since if first_since is not None else started)):
                    first, _ = None, first()
            if reacted and state and state[0] != 'loading' and state[1] >= min_chars and (blank_ok or state[3] != 'about:blank'):
                same = (base is not None and state[3] == base[2]
                        and abs(state[1] - base[0]) <= (max(20, tolerance * base[0]) if tolerance else 0)
                        and abs(state[2] - base[1]) <= (max(10, tolerance * base[1]) if tolerance else 0))
                if same:
                    if (first is not None and now - since >= FIRST_QUIET and state[0] == 'complete' and state[1] >= thin
                            and not self.data_pending(first_since if first_since is not None else started)):
                        first, _ = None, first()
                    if now - since >= (quiet * 2.5 if state[1] < thin else quiet) and (navigated or now >= floor):
                        if data_since is None or now - started >= 3.5 or not self.data_pending(data_since):
                            return True
                else:
                    base, since = (state[1], state[2], state[3]), now
            elif reacted:
                base = None
            await asyncio.sleep(0.1)

    async def http_status(self):
        try:
            return await self.eval("(performance.getEntriesByType('navigation')[0] || {}).responseStatus || 0",
                                   timeout=3)
        except (CDPError, PageError):
            return 0

    async def snapshot(self, *, base=0):
        """base: the highest ref the session has used, so a new document's refs go on from it."""
        return await self.call(SNAPSHOT_JS, base)

    async def click_ref(self, ref):
        target = await self.call(TARGET_JS, ref)
        if not target or target.get('error'):
            raise StaleRef(f'{ref} is not on the page any more; take a new snapshot')
        if target.get('scrolled'):
            # Let scroll-snap / sticky / floating-anchor listeners finish repositioning
            # before clicking, then re-measure without scrolling a second time.
            await asyncio.sleep(0.05)
            target = await self.call(TARGET_JS, ref, False)
            if not target or target.get('error'):
                raise StaleRef(f'{ref} is not on the page any more; take a new snapshot')
        if OTHER_APP.match(target.get('href') or ''):
            # Chrome hands these to xdg-open, which opens a system window ("Select Application").
            raise PageError(f"not clicked: this link opens another program, not a page ({target['href'][:200]})")
        if target['hit']:
            x, y = target['x'], target['y']
            await self.send('Input.dispatchMouseEvent', {'type': 'mouseMoved', 'x': x, 'y': y}, timeout=5)
            for kind in ('mousePressed', 'mouseReleased'):
                await self.send('Input.dispatchMouseEvent', {
                    'type': kind, 'x': x, 'y': y, 'button': 'left', 'clickCount': 1}, timeout=5)
            return 'mouse'
        # Covered (overlay) or zero-sized (styled checkbox): click the element itself.
        if not await self.call(JS_CLICK, ref):
            raise StaleRef(f'{ref} is not on the page any more; take a new snapshot')
        return 'js'

    async def type_ref(self, ref, text, *, submit=False):
        focus = await self.call(FOCUS_JS, ref)
        if not focus or focus.get('error'):
            raise StaleRef(f'{ref} is not on the page any more; take a new snapshot')
        if not focus.get('focused'):
            await self.click_ref(ref)
            await self.call(FOCUS_JS, ref)
        if text:
            await self.send('Input.insertText', {'text': text}, timeout=5)
        else:
            await self.press('Backspace')
        value = await self.call(VALUE_JS, ref)
        if text and isinstance(value, str) and text not in value and focus.get('tag') in ('input', 'textarea'):
            await self.call(SET_VALUE_JS, ref, text)
        if submit:
            await self.press('Enter')

    async def set_files(self, paths, *, backend_node=None, ref=None):
        """Put files into a file input: the one a chooser was opened for, or the one found for a ref.
        False when the ref has no file input to take them."""
        if backend_node is not None:
            await self.send('DOM.setFileInputFiles', {'files': paths, 'backendNodeId': backend_node}, timeout=20)
            return True
        if self.world is None:
            self.world = await self._new_world(10)
        found = await self.send('Runtime.evaluate', {
            'expression': f'({FILE_INPUT_JS})({json.dumps(ref)})', 'contextId': self.world, 'returnByValue': False}, timeout=10)
        handle = (found.get('result') or {}).get('objectId')
        if not handle:
            return False
        await self.send('DOM.setFileInputFiles', {'files': paths, 'objectId': handle}, timeout=20)
        return True

    async def drop_files(self, ref, paths):
        """Drop files onto an element, as a drag from the desktop does."""
        target = await self.call(TARGET_JS, ref)
        if not target or target.get('error'):
            raise StaleRef(f'{ref} is not on the page any more; take a new snapshot')
        data = {'items': [], 'files': paths, 'dragOperationsMask': 1}
        for kind in ('dragEnter', 'dragOver', 'drop'):
            await self.send('Input.dispatchDragEvent', {'type': kind, 'x': target['x'], 'y': target['y'], 'data': data}, timeout=10)

    async def print_calls(self):
        """How many times the page called print() since the last look (the page's own world)."""
        try:
            result = await self.send('Runtime.evaluate', {'expression': PRINT_COUNT_JS, 'returnByValue': True}, timeout=3)
            return int((result.get('result') or {}).get('value') or 0)
        except (CDPError, ValueError, TypeError):
            return 0

    async def save_pdf(self, path):
        result = await self.send('Page.printToPDF', {'printBackground': True}, timeout=30)
        path = Path(path)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(base64.b64decode(result['data']))
        return path

    async def select_ref(self, ref, option):
        result = await self.call(SELECT_JS, ref, option)
        if not result or result.get('error') == 'stale':
            raise StaleRef(f'{ref} is not on the page any more; take a new snapshot')
        if result.get('error'):
            options = result.get('options')
            raise PageError(result['error'] + (f"; options: {' | '.join(options)}" if options else ''))
        return result['selected']

    async def press(self, key):
        spec = KEYS.get(key.lower().replace('_', '').replace(' ', ''))
        if spec is None:
            if len(key) == 1:
                await self.send('Input.insertText', {'text': key}, timeout=5)
                return
            raise PageError(f'unknown key {key!r}; use one of: ' + ', '.join(sorted(KEYS)))
        name, code, keycode, text = spec
        down = {'type': 'keyDown' if text else 'rawKeyDown', 'key': name, 'code': code,
                'windowsVirtualKeyCode': keycode, 'nativeVirtualKeyCode': keycode}
        if text:
            down['text'] = text
            down['unmodifiedText'] = text
        await self.send('Input.dispatchKeyEvent', down, timeout=5)
        await self.send('Input.dispatchKeyEvent', {
            'type': 'keyUp', 'key': name, 'code': code,
            'windowsVirtualKeyCode': keycode, 'nativeVirtualKeyCode': keycode}, timeout=5)

    async def scroll(self, direction, ref=None):
        direction = direction.lower()
        target = await self.call(SCROLL_TARGET_JS, direction, ref)
        if not target or target.get('error'):
            raise StaleRef(f'{ref} is not on the page any more; take a new snapshot')
        if direction in ('top', 'bottom'):
            await self.call(SCROLL_FALLBACK_JS, 0, target.get('scrollTop', 0), direction)
            await asyncio.sleep(0.3)
            return
        step = max(120, min(target.get('clientH') or 640, target.get('innerH') or 640) * 0.8)
        delta = -step if direction == 'up' else step
        x, y = target['x'], target['y']
        await self.send('Input.dispatchMouseEvent', {'type': 'mouseMoved', 'x': x, 'y': y}, timeout=5)
        await self.send('Input.dispatchMouseEvent', {
            'type': 'mouseWheel', 'x': x, 'y': y, 'deltaX': 0, 'deltaY': delta}, timeout=5)
        await asyncio.sleep(0.3)
        if target.get('found') and not target.get('isDoc') and target.get('canMove'):
            moved = await self.call(SCROLL_FALLBACK_JS, delta, target.get('scrollTop', 0), 'step')
            if moved:
                await asyncio.sleep(0.2)

    async def back(self):
        """Go back one history entry; False when this is the tab's first page."""
        history = await self.send('Page.getNavigationHistory', timeout=5)
        index = history['currentIndex'] - 1
        if index < 0:
            return False
        self.world = None
        await self.send('Page.navigateToHistoryEntry', {'entryId': history['entries'][index]['id']}, timeout=10)
        return True

    async def screenshot(self, path):
        await self.send('Page.bringToFront', timeout=5)
        result = await self.send('Page.captureScreenshot', {'format': 'jpeg', 'quality': 70}, timeout=15)
        path = Path(path)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(base64.b64decode(result['data']))
        return path

    async def close(self):
        self.chrome.conn.drop_session(self.session)
        await self.chrome.close_target(self.target_id)
