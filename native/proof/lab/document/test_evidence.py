import unittest

from evidence import check_action, check_page
from pages import LINES


class Evidence(unittest.TestCase):
    def test_native_receipt(self):
        reply = dict(ok=True, generation=1, took_focus=False, effect="changed",
                     acted={"role": "scrollBar"}, method_used="ax")
        self.assertTrue(check_action(reply, 1, "scrollBar"))
        for key in reply.keys() - {"effect"}:
            self.assertFalse(check_action({k: v for k, v in reply.items() if k != key}, 1, "scrollBar"))
        for change in (dict(method_used="event"), dict(raised=True), dict(took_focus=True),
                       dict(fallback="event"), dict(generation=2), dict(acted={"role": "slider"})):
            self.assertFalse(check_action(reply | change, 1, "scrollBar"))
        reply["method"] = reply.pop("method_used")
        self.assertFalse(check_action(reply, 1, "scrollBar"))

    def test_bind_marker(self):
        first, middle, _ = LINES
        before = dict(ok=True, window=9, generation=1, cached=False, truncated=False,
                      text=f'e3 AXStaticText "{first}"\n')
        after = before | dict(text=f'e8 AXStaticText "{middle}"\n')
        e = dict(ref="e8", role="AXStaticText", value=middle, valueTruncated=False)
        scoped = after | dict(element=e)
        self.assertTrue(check_page(2, 9, 1, after, scoped, before))
        rebound = (after | dict(generation=2), scoped | dict(generation=2))
        self.assertTrue(check_page(2, 9, 2, *rebound, before, previous_generation=1))
        self.assertFalse(check_page(2, 9, 2, *rebound, before))
        self.assertFalse(check_page(2, 9, 1, after, scoped, before | dict(generation=2),
                                    previous_generation=2))
        for change in (dict(window=8), dict(generation=2), dict(cached=True), dict(omitted=1),
                       dict(element=e | dict(ref="e3")), dict(element=e | dict(value=first)),
                       dict(element=e | dict(role="AXButton")), dict(element=e | dict(secure=True))):
            self.assertFalse(check_page(2, 9, 1, after, scoped | change, before))
        self.assertFalse(check_page(2, 9, 1, before, scoped, before))
        self.assertFalse(check_page(2, 9, 1, after, scoped, after))
        self.assertFalse(check_page(2, 9, 1, after | dict(text=after["text"] * 2), scoped, before))

    def test_strict_scrollbar(self):
        from evidence import check_scrollbar

        read = dict(ok=True, window=9, generation=2, cached=False, truncated=False, text="")
        printed = read | dict(element=dict(role="AXStaticText",
                              localFrame=dict(x=20, y=42, width=120, height=18)))
        query = read | dict(text='e4 AXScrollBar ""', refs=1)
        bar = dict(role="AXScrollBar", enabled=True, ref="e4", valueTruncated=False,
                   value="0.0", localFrame=dict(x=400, y=0, width=12, height=500))

        def accepts(page=1, role_query=query, **changes):
            return check_scrollbar(9, 2, page, printed, role_query, read | dict(element=bar | changes))

        self.assertTrue(accepts())
        self.assertTrue(accepts(2, value="0.5"))
        self.assertFalse(accepts(value="0.01226276049579129"))
        self.assertFalse(accepts(2))
        self.assertFalse(accepts(3))
        self.assertFalse(accepts(role_query=query | dict(refs=2)))
        self.assertFalse(accepts(role_query=query | dict(generation=1)))
        self.assertFalse(accepts(ref="e5"))
        self.assertFalse(accepts(enabled=False))
        self.assertFalse(accepts(localFrame=dict(x=0, y=0, width=300, height=10)))
