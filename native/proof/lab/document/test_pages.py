import unittest

from pages import LINES, fixture, verify


class PrintedPages(unittest.TestCase):
    def test_standard_geometry(self):
        pdf = fixture()
        self.assertEqual(pdf.count(b"/MediaBox [0 0 612 792]"), 3)
        for line in LINES:
            self.assertEqual(pdf.count(f"({line}) Tj".encode()), 1)

    def test_page_binding(self):
        first, middle, last = LINES
        self.assertTrue(verify("\f".join(LINES) + "\n\f"))
        self.assertFalse(verify("\f".join([first, last, middle])))
        self.assertFalse(verify("\f".join([first, last])))
        self.assertFalse(verify("\f".join([first, middle, middle])))
        self.assertFalse(verify("\f".join([first, middle, last + "0"])))
