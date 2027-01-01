"""Unit tests for Tab.click_ref target resolution and scroll-settle behavior."""
import unittest
from unittest import mock

from pibrowser.page import TARGET_JS, Tab


class _FakeChrome:
    def __init__(self):
        self.sent = []
        self.conn = self

    async def send(self, method, params=None, *, session=None, timeout=10.0):
        self.sent.append((method, params))
        return {}


class TestClickRefTargetResolution(unittest.IsolatedAsyncioTestCase):
    async def test_already_hittable_element_skips_scroll_remeasure(self):
        chrome = _FakeChrome()
        tab = Tab(chrome, 't1', 's1')
        calls = []

        async def fake_call(fn, *args, timeout=10.0):
            calls.append((fn, args))
            return {'x': 284, 'y': 340, 'hit': True, 'scrolled': False, 'tag': 'div', 'type': '', 'editable': False, 'href': ''}

        tab.call = fake_call
        method = await tab.click_ref('e38')

        self.assertEqual(method, 'mouse')
        # Only one TARGET_JS call (no post-scroll re-measure)
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0], (TARGET_JS, ('e38',)))
        mouse_events = [(m, p['type'], p['x'], p['y']) for m, p in chrome.sent if m == 'Input.dispatchMouseEvent']
        self.assertEqual(mouse_events, [
            ('Input.dispatchMouseEvent', 'mouseMoved', 284, 340),
            ('Input.dispatchMouseEvent', 'mousePressed', 284, 340),
            ('Input.dispatchMouseEvent', 'mouseReleased', 284, 340),
        ])

    async def test_scrolled_element_remeasures_post_settle_coordinates(self):
        chrome = _FakeChrome()
        tab = Tab(chrome, 't1', 's1')
        calls = []

        async def fake_call(fn, *args, timeout=10.0):
            calls.append((fn, args))
            if len(calls) == 1:
                # Immediately after scrollIntoView: shifted up 24px before layout snaps back
                return {'x': 284, 'y': 316, 'hit': True, 'scrolled': True, 'tag': 'div', 'type': '', 'editable': False, 'href': ''}
            # Post-settle re-measure (allowScroll=False): snapped back to real y=340
            return {'x': 284, 'y': 340, 'hit': True, 'scrolled': False, 'tag': 'div', 'type': '', 'editable': False, 'href': ''}

        tab.call = fake_call
        with mock.patch('pibrowser.page.asyncio.sleep', new_callable=mock.AsyncMock) as sleep_mock:
            method = await tab.click_ref('e38')

        self.assertEqual(method, 'mouse')
        sleep_mock.assert_awaited_once_with(0.05)
        self.assertEqual(calls, [
            (TARGET_JS, ('e38',)),
            (TARGET_JS, ('e38', False)),
        ])
        mouse_events = [(p['type'], p['x'], p['y']) for m, p in chrome.sent if m == 'Input.dispatchMouseEvent']
        self.assertEqual(mouse_events, [
            ('mouseMoved', 284, 340),
            ('mousePressed', 284, 340),
            ('mouseReleased', 284, 340),
        ])

    async def test_target_js_source_checks_hit_before_scrolling(self):
        # Guard against regressions that reintroduce unconditional scrollIntoView()
        self.assertIn('if (allowScroll && !pos.hit)', TARGET_JS)
        self.assertLess(TARGET_JS.index('let pos = measure();'), TARGET_JS.index('el.scrollIntoView'))


if __name__ == '__main__':
    unittest.main()
