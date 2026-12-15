"""Real Chrome + Xvfb through the worker socket on local fixture pages.

Skipped unless PI_BROWSER_LIVE=1 (needs google-chrome and xvfb-run; ~20 s).
"""
import functools
import http.server
import importlib.util
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
SITE = ROOT / 'tests' / 'live' / 'site'
MARKER = b'__PI_NODRIVER__'


@unittest.skipUnless(os.environ.get('PI_BROWSER_LIVE') == '1' and shutil.which('xvfb-run'),
                     'set PI_BROWSER_LIVE=1 (needs Chrome and xvfb-run)')
class WorkerLiveTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        class Handler(http.server.SimpleHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def page(self, body, status=200, kind='text/html; charset=utf-8', headers=()):
                data = body.encode()
                self.send_response(status)
                for name, value in (('Content-Type', kind), ('Content-Length', str(len(data))), *headers):
                    self.send_header(name, value)
                self.end_headers()
                self.wfile.write(data)

            def do_GET(self):
                if self.path.startswith('/slow'):
                    time.sleep(1.5)  # a popup stays on about:blank until this answers
                if self.path == '/dl':
                    return self.page('name,price\napple,30\n', kind='text/csv',
                                     headers=[('Content-Disposition', 'attachment; filename="report-2026.csv"')])
                if self.path == '/auth':
                    return self.page('<h1>401</h1>', 401, headers=[('WWW-Authenticate', 'Basic realm="members"')])
                return super().do_GET()

            def do_POST(self):
                body = self.rfile.read(int(self.headers.get('Content-Length') or 0))
                name = re.search(rb'filename="([^"]*)"', body)
                cls.uploads.append((name.group(1).decode() if name else '', len(body)))
                self.page(f'<title>Upload received</title><p>Pickup code: A{len(cls.uploads)}77 for {cls.uploads[-1][0]}</p>')

        cls.uploads = []

        cls.http = http.server.ThreadingHTTPServer(('127.0.0.1', 0), functools.partial(Handler, directory=str(SITE)))
        threading.Thread(target=cls.http.serve_forever, daemon=True).start()
        cls.base = f'http://127.0.0.1:{cls.http.server_address[1]}'
        cls.tmp = tempfile.TemporaryDirectory()
        cls.sock = os.path.join(cls.tmp.name, 'w.sock')
        env = {**os.environ, 'PI_NODRIVER_PROFILE': os.path.join(cls.tmp.name, 'profile'),
               'PI_AGENT_DIR': cls.tmp.name}
        cls.proc = subprocess.Popen(['xvfb-run', '-a', '-s', '-screen 0 1366x768x24', sys.executable,
                                     str(ROOT / 'worker.py'), '--server', cls.sock],
                                    env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                    start_new_session=True)
        for _ in range(100):
            if os.path.exists(cls.sock):
                break
            time.sleep(0.1)
        cls.next_id = 0

    @classmethod
    def tearDownClass(cls):
        try:
            cls.request('shutdown')
        except Exception:
            pass
        try:
            cls.proc.wait(20)
        except subprocess.TimeoutExpired:
            os.killpg(cls.proc.pid, 9)
        cls.http.shutdown()
        cls.tmp.cleanup()

    @classmethod
    def request(cls, command, session='live'):
        cls.next_id += 1
        with socket.socket(socket.AF_UNIX) as client:
            client.settimeout(90)
            client.connect(cls.sock)
            client.sendall((json.dumps({'id': cls.next_id, 'command': command, 'sessionId': session}) + '\n').encode())
            buffer = b''
            while True:
                chunk = client.recv(1 << 20)
                if not chunk:
                    raise ConnectionError('worker closed the connection')
                buffer += chunk
                while b'\n' in buffer:
                    line, buffer = buffer.split(b'\n', 1)
                    if line.startswith(MARKER):
                        response = json.loads(line[len(MARKER):])
                        if response.get('id') == cls.next_id:
                            return response

    def ok(self, command, session='live'):
        response = self.request(command, session)
        self.assertTrue(response.get('ok'), f'{command}: {response.get("error")}')
        return response

    @staticmethod
    def ref(snapshot, pattern):
        match = re.search(r'^\[(e\d+)\] ' + pattern, snapshot, re.M)
        if not match:
            raise AssertionError(f'no element matching {pattern!r} in:\n{snapshot}')
        return match.group(1)

    def test_browsing_flow(self):
        snap = self.ok(f'open {self.base}/fixture.html')['snapshot']
        self.assertIn('Lazy item 2 $200', snap, 'requestAnimationFrame content must render')
        self.assertIn('Visible link', snap)
        self.assertNotIn('Clipped hidden link', snap, 'content clipped by overflow:hidden is not visible')
        self.assertIn('Inner button', snap, 'same-origin iframe content is part of the snapshot')
        # PChome wraps the whole product box in role=button: its text and buttons must be listed.
        self.assertIn('Delivery: 24h到貨, ships from the Taipei warehouse', snap)
        self.ref(snap, r'button "Add to wishlist"')

        selected = self.ok(f'select {self.ref(snap, "select")} "R02 台北車站"')
        self.assertIn('Selected: R10 台北車站', selected['snapshot'])

        covered = self.ref(snap, r'button "Covered button"')
        snap = self.ok(f'click {covered}')['snapshot']
        self.assertIn('covered clicked', snap)

        alert = self.ref(snap, r'button "Save with alert"')
        snap = self.ok(f'click {alert}')['snapshot']
        self.assertIn('after alert', snap)
        self.assertIn('Dialog closed automatically: alert: Saved!', snap)

        inner = self.ref(snap, r'button "Inner button"')
        snap = self.ok(f'click {inner}')['snapshot']
        self.assertIn('Inner clicked', snap)

        link = self.ref(snap, r'link "Open report in new tab"')
        result = self.ok(f'click {link}')
        self.assertIn('/newtab.html', result['url'])
        self.assertIn('opened a new tab', result['snapshot'])
        result = self.ok('back')
        self.assertIn('/fixture.html', result['url'])

        slow = self.ref(result['snapshot'], r'button "Open scripted report"')
        result = self.ok(f'click {slow}')
        self.assertIn('/slow-report.html', result['url'], 'a popup is read after it loads, not on about:blank')
        self.assertIn('Slow report loaded', result['snapshot'])
        result = self.ok('back')
        self.assertIn('/fixture.html', result['url'])

        snap = result['snapshot']
        result = self.ok(f'type {self.ref(snap, "textbox")} 手機散熱器 --submit')
        self.assertIn('/results.html?q=', result['url'])
        self.assertIn('Results for 手機散熱器', result['snapshot'])
        result = self.ok('back')
        self.assertIn('/fixture.html', result['url'])

        # A link's address is not in its line: it comes beside the text, by ref.
        report = self.ref(result['snapshot'], r'link "Open report in new tab"$')
        self.assertEqual(result['links'][report], f'{self.base}/newtab.html')
        links = self.ok('get links')['text'].split('\n')
        self.assertIn(f'{self.base}/newtab.html', links)
        scrolled = self.ok('scroll down')
        self.assertEqual(self.ref(scrolled['snapshot'], r'link "Open report in new tab"$'), report,
                         'an element keeps its ref from one snapshot to the next')
        self.assertIn('/fixture.html', self.ok('press Escape')['url'])

        shot = self.ok('screenshot')
        self.assertTrue(Path(shot['path']).stat().st_size > 1000)
        self.ok('session-cleanup')

    def test_whole_page_is_listed_wherever_it_is_scrolled_to(self):
        # A body one screen tall with the content overflowing it (momo, PChome, 104, Yahoo,
        # Wikipedia, YouTube): after two scrolls the snapshot was "(no visible text)".
        first = self.ok(f'open {self.base}/tall.html', session='tall')
        self.assertIn('Row 40 product', first['body'], 'the whole page, not one screen of it')
        row = self.ref(first['body'], r'link "Row 30 product"')
        for _ in range(3):
            result = self.ok('scroll down', session='tall')
        self.assertGreater(result['scrollY'], 1000)
        self.assertEqual(result['body'], first['body'], 'scrolling a page that loads nothing changes nothing')
        self.assertEqual(result['doc'], first['doc'])
        self.assertEqual(self.ref(result['body'], r'link "Row 30 product"'), row)
        body = first['body']
        # A site menu (a nav of many links) stands after the content, not before it.
        self.assertLess(body.index('Row 1 product'), body.index('Site menu:'))
        self.assertLess(body.index('Site menu:'), body.index('分類 16'))
        # Text that only says an element's name again is listed once.
        self.assertEqual(body.count('快速到貨'), 1, body[-600:])
        self.assertEqual(body.count('冰封散熱背夾 3 Pro'), 1, body[-600:])
        self.assertIn('$1,990', body)
        # Another page of the session goes on counting refs: none names two elements.
        other = self.ok(f'open {self.base}/fixture.html', session='tall')
        self.assertNotEqual(other['doc'], first['doc'])
        used = {int(n) for n in re.findall(r'^\[e(\d+)\]', first['body'], re.M)}
        again = {int(n) for n in re.findall(r'^\[e(\d+)\]', other['body'], re.M)}
        self.assertFalse(used & again)
        self.assertGreater(min(again), max(used))
        self.ok('session-cleanup', session='tall')

    def test_site_chrome_after_content_and_waits_that_follow_the_page(self):
        first = self.ok(f'open {self.base}/chrome.html', session='chrome')
        body = first['body']
        # The header's search box stays on top; its 16 category links, the account links and
        # the footer come after the content. An article's own header is content.
        self.assertLess(body.index('placeholder="搜尋商品"'), body.index('主機比較'))
        self.assertLess(body.index('主機比較'), body.index('Site menu:'))
        for chrome in ('館別 16', '關於'):
            self.assertLess(body.index('Site menu:'), body.index(chrome), chrome)
        # A drawn rating is read from its label (its digits are hidden from assistive tech).
        self.assertIn('4.2 顆星 2,287 則評論', body)
        self.assertLess(body.index('一風堂'), body.index('4.2 顆星'))
        self.assertLess(body.index('4.2 顆星'), body.index('北平西路3號2樓'))
        # A click that changes nothing is over in about a second (it used to take 1.6 s at least).
        started = time.monotonic()
        same = self.ok(f"click {self.ref(body, 'button \"沒有反應的按鈕\"')}", session='chrome')
        self.assertLess(time.monotonic() - started, 1.45)
        self.assertEqual(same['body'], body)
        # A click whose result comes 0.7 s after a "loading" line: the result is in the snapshot.
        later = self.ok(f"click {self.ref(body, 'button \"查詢時刻\"')}", session='chrome')
        self.assertIn('15:11 發車 0837 次', later['body'])
        # A click that empties a line at once and fills it when its request returns 1.5 s later
        # (momo's page 2 said "no such product" meanwhile): the wait is for the request.
        stock = self.ok(f"click {self.ref(body, 'button \\"查庫存\\"')}", session='chrome')
        self.assertIn('庫存 12 件', stock['body'])
        # A link whose server takes 1.5 s to answer: the wait is for the new page, not the old one.
        slow = self.ok(f"click {self.ref(body, 'link \"慢的報表\"')}", session='chrome')
        self.assertIn('slow-report.html', slow['url'])
        self.assertNotEqual(slow['doc'], first['doc'])
        self.ok('session-cleanup', session='chrome')

    def test_first_look_while_the_wait_runs(self):
        # --early: the result is the page at the wait's first quiet look; "settle" ends the wait.
        first = self.ok(f'open {self.base}/chrome.html --early', session='early')
        self.assertIn(first.get('settling'), (True, False))
        if first['settling']:
            settled = self.ok('settle', session='early')
            self.assertTrue(settled['same'])
            self.assertEqual(settled['body'], first['body'])
        body = first['body']
        # A click that changes nothing: the look comes 0.2 s on, the wait still takes its second.
        started = time.monotonic()
        look = self.ok(f"click {self.ref(body, 'button \"沒有反應的按鈕\"')} --early", session='early')
        looked = time.monotonic() - started
        self.assertTrue(look['settling'])
        self.assertLess(looked, 0.8)
        settled = self.ok('settle', session='early')
        self.assertGreater(time.monotonic() - started, 0.95)
        self.assertTrue(settled['same'])
        self.assertEqual(settled['body'], body)
        # A result that comes 0.7 s after a "loading" line: the look shows the line, the wait's
        # end shows the result and says the page is not the one the look showed.
        look = self.ok(f"click {self.ref(body, 'button \"查詢時刻\"')} --early", session='early')
        self.assertTrue(look['settling'])
        self.assertNotIn('15:11 發車 0837 次', look['body'])
        settled = self.ok('settle', session='early')
        self.assertFalse(settled['same'])
        self.assertIn('15:11 發車 0837 次', settled['body'])
        # No wait is running now.
        self.assertIn('no wait is running', self.request('settle', session='early').get('error', ''))
        # A command sent while a wait runs acts on the page that wait ends on.
        look = self.ok(f"click {self.ref(body, 'button \"查詢時刻\"')} --early", session='early')
        self.assertTrue(look['settling'])
        self.assertIn('查詢中…', look['body'])
        after = self.ok('snapshot', session='early')['body']
        self.assertIn('15:11 發車 0837 次', after)
        self.assertNotIn('查詢中…', after)
        self.assertIn('no wait is running', self.request('settle', session='early').get('error', ''))
        # While a request of the page's own is out there is no first look: the answer (1.5 s
        # on) is in whatever comes back, never the emptied line from before it.
        look = self.ok(f"click {self.ref(body, 'button \"查庫存\"')} --early", session='early')
        self.assertIn('庫存 12 件', look['body'])
        if look['settling']:
            self.assertTrue(self.ok('settle', session='early')['same'])
        # A new page: the look and the wait's end are the same document, or settle says not.
        look = self.ok(f"click {self.ref(body, 'link \"慢的報表\"')} --early", session='early')
        settled = self.ok('settle', session='early') if look['settling'] else look
        self.assertIn('slow-report.html', settled['url'])
        if look['settling']:
            self.assertEqual(settled['same'], settled['body'] == look['body'] and settled['doc'] == look['doc'])
        # Typing without Enter may open a list after any first look: it is waited out.
        again = self.ok(f'open {self.base}/chrome.html', session='early')['body']
        box = self.ref(again, r'\S+ [^\n]*placeholder="搜尋商品"')
        typed = self.ok(f'type {box} "switch" --early', session='early')
        self.assertIs(typed['settling'], False)
        self.ok('session-cleanup', session='early')

    def test_open_dialog_is_listed_first(self):
        snap = self.ok(f'open {self.base}/modal.html', session='modal')['snapshot']
        snap = self.ok(f'click {self.ref(snap, r"button \"地區\"")}', session='modal')['snapshot']
        dialog = snap.split('[dialog]', 1)[1].split('[/dialog]', 1)[0]
        self.assertIn('地區類別選單', dialog)
        self.ref(dialog, r'checkbox "台北市"')
        self.ref(dialog, r'checkbox "新北市"')  # named after its row: the text is a sibling
        self.ref(dialog, r'button "確定"')
        self.ok('session-cleanup', session='modal')

    def test_what_an_action_does_outside_the_page(self):
        """A file chooser, a download, a print, a confirm box, another program, the clipboard: none
        of them is on the page. Each is done or reported, and none leaves a system window open."""
        photo = Path(self.tmp.name) / 'photo.jpg'
        photo.write_bytes(b'\xff\xd8\xff\xe0' + b'made-up test file' * 40)
        notes = Path(self.tmp.name) / 'notes.txt'
        notes.write_text('made-up test file\n')

        def page():
            return self.ok(f'open {self.base}/outside.html', session='outside')['snapshot']

        def act(command):
            result = self.ok(command, session='outside')
            return result, ' '.join(result['notes']), result['snapshot']

        # A click that opens the chooser says so and how to go on; upload gives it the file.
        snap = page()
        self.assertIn('[canvas 400x200 Sales chart (drawn content: not readable)]', snap)
        self.assertIn('link "Email us" (mailto:service@example.com)', snap)
        made = self.ref(snap, r'button "Create file"')
        _, said, _ = act(f'click {made}')
        self.assertIn('opened a file chooser (for one file)', said)
        self.assertIn(f'"action":"upload","ref":"{made}"', said)
        _, said, snap = act(f'upload {made} {photo}')
        self.assertIn('Gave photo.jpg to the file chooser', said)
        self.assertIn(f'received photo.jpg ({photo.stat().st_size} bytes)', snap)
        self.assertEqual(self.uploads[-1][0], 'photo.jpg')
        # A hidden input behind a button, then the form's own submit.
        snap = page()
        _, said, snap = act(f'upload {self.ref(snap, r"button \"Pick file\"")} {photo}')
        self.assertIn('picked photo.jpg', snap)
        _, _, snap = act(f'click {self.ref(snap, r"button \"Send form\"")}')
        self.assertIn('Pickup code: A277 for photo.jpg', snap)
        # A file field itself takes several files; a box that only takes a drop gets one.
        snap = page()
        _, said, snap = act(f'upload {self.ref(snap, r"file \"Photos\"")} {photo} {notes}')
        self.assertIn('photo.jpg, notes.txt', snap)
        _, said, snap = act(f'upload {self.ref(snap, r"clickable \"Drop a file here\"")} {notes}')
        self.assertIn('dropped notes.txt onto it', said)
        self.assertIn('received notes.txt', snap)
        missing = self.request(f'upload {self.ref(snap, r"button \"Create file\"")} {self.tmp.name}/none.jpg', session='outside')
        self.assertIn('no such file', missing['error'])
        _, said, _ = act(f'upload {self.ref(snap, r"button \"Open with picker\"")} {photo}')
        self.assertIn('TOOL LIMIT', said)
        self.assertIn('File System Access picker', said)

        # A download and a print come back as files.
        snap = page()
        result, said, _ = act(f'click {self.ref(snap, r"link \"Download report\"")}')
        self.assertIn('downloaded a file: report-2026.csv (20 bytes)', said)
        self.assertEqual(Path(result['files'][0]).read_text(), 'name,price\napple,30\n')
        started = time.monotonic()
        result, said, snap = act(f'click {self.ref(snap, r"button \"Print ticket\"")}')
        self.assertLess(time.monotonic() - started, 6, 'print() must not hold the click (it took the 10 s timeout)')
        self.assertIn('status: print returned', snap)
        self.assertIn('saved as a PDF', said)
        self.assertEqual(Path(result['files'][0]).read_bytes()[:5], b'%PDF-')

        # A confirm box is answered Cancel unless the action is done again with --ok.
        snap = page()
        box = self.ref(snap, r'button "Cancel reservation"')
        _, said, snap = act(f'click {box}')
        self.assertIn('confirm: Cancel the reservation for 2 people? → answered Cancel (to answer OK', said)
        self.assertIn('status: reservation kept', snap)
        _, said, snap = act(f'click {box} --ok')
        self.assertIn('answered OK', said)
        self.assertIn('status: reservation cancelled', snap)

        # A link to another program is not clicked; a script that hands off to one is reported,
        # and the system window it opens is closed.
        refused = self.request(f'click {self.ref(snap, r"link \"Email us\"")}', session='outside')
        self.assertIn('opens another program, not a page (mailto:service@example.com', refused['error'])
        _, said, _ = act(f'click {self.ref(snap, r"button \"Email via script\"")}')
        self.assertIn('tried to open another program (mailto:help@example.com)', said)
        if all(shutil.which(tool) for tool in ('xwininfo', 'xprop', 'xdotool', 'xdg-open')) and 'system window' in said:
            self.assertIn('it was closed', said)
        if shutil.which('xclip'):
            snap = page()
            _, said, _ = act(f'click {self.ref(snap, r"button \"Copy coupon code\"")}')
            self.assertIn('copied to the clipboard: "SAVE-2026-XK9"', said)
        # The browser's own sign-in box is named as what it is.
        snap = page()
        _, said, _ = act(f'click {self.ref(snap, r"link \"Members area\"")}')
        self.assertIn('TOOL LIMIT', said)
        self.assertIn("browser's own sign-in box", said)
        self.ok('session-cleanup', session='outside')

    def test_crawl_and_health(self):
        result = self.ok(f'crawl {self.base}/results.html?q=abc {self.base}/missing-page.html')
        self.assertEqual(result['successCount'], 1)
        self.assertIn('Results for abc', result['text'])
        health = self.ok('browser-health')
        self.assertEqual(health['browser'], 'ok')
        refused = self.request(f'fetch-image {self.base}/missing.png')
        self.assertIn('private address', refused['error'], 'downloads go to public addresses only')
        # The watchdog's own check, against this worker.
        spec = importlib.util.spec_from_file_location('watchdog', ROOT / 'ops' / 'browser-agent-watchdog.py')
        watchdog = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(watchdog)
        with mock.patch.object(watchdog, 'SOCKET', Path(self.sock)):
            status, detail = watchdog.health()
        self.assertEqual(status, 'ok', detail)


if __name__ == '__main__':
    unittest.main()
