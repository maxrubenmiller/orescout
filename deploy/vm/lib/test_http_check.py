import unittest

from http_check import check, parse

OK = "HTTP/1.1 200 OK\r\nContent-Type: application/vnd.mapbox-vector-tile\r\nCache-Control: public, max-age=3600\r\n\r\n"


class HttpCheck(unittest.TestCase):
    def test_correct(self):
        self.assertEqual(check(OK, 200, "public, max-age=3600"), (True, ""))

    def test_missing_header(self):
        ok, msg = check("HTTP/1.1 200 OK\r\nContent-Type: x\r\n\r\n", 200, "public, max-age=3600")
        self.assertFalse(ok)
        self.assertIn("got none", msg)

    def test_duplicated_header_is_the_launch_bug(self):
        text = ("HTTP/2 200\r\ncache-control: public, max-age=86400\r\ncache-control: no-store\r\n"
                "cf-cache-status: BYPASS\r\n\r\n")
        ok, msg = check(text, 200, "public, max-age=86400")
        self.assertFalse(ok)
        self.assertIn("'no-store'", msg)

    def test_combined_contradiction_in_one_line(self):
        ok, _ = check("HTTP/1.1 200 OK\r\nCache-Control: public, max-age=3600, no-store\r\n\r\n",
                      200, "public, max-age=3600")
        self.assertFalse(ok)

    def test_wrong_status(self):
        ok, msg = check(OK.replace("200 OK", "500 Internal Server Error"), 200, "public, max-age=3600")
        self.assertFalse(ok)
        self.assertIn("expected 200 / got 500", msg)

    def test_name_case_and_whitespace(self):
        text = "HTTP/1.1 404 Not Found\nCACHE-CONTROL:   no-store  \n\n"
        self.assertEqual(check(text, 404, "no-store"), (True, ""))

    def test_only_final_block_counts(self):
        text = ("HTTP/1.1 100 Continue\r\n\r\n"
                "HTTP/1.1 301 Moved\r\nCache-Control: no-store\r\nLocation: /x\r\n\r\n"
                "HTTP/1.1 200 OK\r\nCache-Control: no-cache\r\n\r\n")
        self.assertEqual(parse(text), (200, ["no-cache"]))
        self.assertTrue(check(text, 200, "no-cache")[0])

    def test_empty_input(self):
        ok, msg = check("", 200, "no-store")
        self.assertFalse(ok)
        self.assertIn("got None", msg)


if __name__ == "__main__":
    unittest.main()
