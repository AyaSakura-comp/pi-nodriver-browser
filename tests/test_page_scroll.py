"""Unit tests for Tab.scroll smart container targeting and wheel fallback."""
import unittest
from unittest import mock

from pibrowser.page import SCROLL_FALLBACK_JS, SCROLL_TARGET_JS, StaleRef, Tab


class _FakeChrome:
    def __init__(self):
        self.sent = []
        self.conn = self

    async def send(self, method, params=None, *, session=None, timeout=10.0):
        self.sent.append((method, params))
        return {}


class TestSmartScroll(unittest.IsolatedAsyncioTestCase):
    async def test_scroll_wheels_at_inner_scroller_center_not_viewport_center(self):
        chrome = _FakeChrome()
        tab = Tab(chrome, 't1', 's1')
        calls = []

        async def fake_call(fn, *args, timeout=10.0):
            calls.append((fn, args))
            if fn == SCROLL_TARGET_JS:
                # Google Maps layout: non-scrollable doc, left sidebar list at x=284, y=353, clientH=545
                return {
                    'x': 284, 'y': 353, 'isDoc': False, 'found': True,
                    'innerW': 1280, 'innerH': 633, 'clientH': 545,
                    'scrollTop': 0, 'scrollHeight': 2187, 'canMove': True,
                }
            # Fallback sees wheel already moved scrollTop
            return False

        tab.call = fake_call
        with mock.patch('pibrowser.page.asyncio.sleep', new_callable=mock.AsyncMock):
            await tab.scroll('down')

        wheel_events = [p for m, p in chrome.sent if m == 'Input.dispatchMouseEvent' and p['type'] == 'mouseWheel']
        self.assertEqual(len(wheel_events), 1)
        self.assertEqual(wheel_events[0]['x'], 284)
        self.assertEqual(wheel_events[0]['y'], 353)
        # Step uses container's clientH (545 * 0.8 = 436), not innerH, so virtualized lists never skip items
        self.assertAlmostEqual(wheel_events[0]['deltaY'], 545 * 0.8)
        self.assertEqual(calls[0], (SCROLL_TARGET_JS, ('down', None)))
        self.assertEqual(calls[1][0], SCROLL_FALLBACK_JS)

    async def test_scroll_passes_explicit_ref_and_raises_on_stale(self):
        chrome = _FakeChrome()
        tab = Tab(chrome, 't1', 's1')

        async def fake_call(fn, *args, timeout=10.0):
            return {'error': 'stale'}

        tab.call = fake_call
        with self.assertRaises(StaleRef):
            await tab.scroll('down', ref='e213')

    async def test_scroll_top_and_bottom_use_targeted_scroller(self):
        chrome = _FakeChrome()
        tab = Tab(chrome, 't1', 's1')
        calls = []

        async def fake_call(fn, *args, timeout=10.0):
            calls.append((fn, args))
            if fn == SCROLL_TARGET_JS:
                return {
                    'x': 284, 'y': 353, 'isDoc': False, 'found': True,
                    'innerW': 1280, 'innerH': 633, 'clientH': 545,
                    'scrollTop': 1200, 'scrollHeight': 2187, 'canMove': True,
                }
            return True

        tab.call = fake_call
        with mock.patch('pibrowser.page.asyncio.sleep', new_callable=mock.AsyncMock):
            await tab.scroll('top', ref='e213')

        self.assertEqual(calls, [
            (SCROLL_TARGET_JS, ('top', 'e213')),
            (SCROLL_FALLBACK_JS, (0, 1200, 'top')),
        ])
        self.assertEqual(chrome.sent, [])


if __name__ == '__main__':
    unittest.main()
