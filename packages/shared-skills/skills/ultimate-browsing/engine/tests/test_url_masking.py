"""Offline tests for URL credential masking across output boundaries."""
from __future__ import annotations

import io
import json
import sys
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from engine import __main__ as cli  # noqa: E402
from engine.content_safety import wrap_untrusted_content  # noqa: E402
from engine.result_schema import Attempt, FetchResult  # noqa: E402
from engine.url_masking import REDACTED, mask_url  # noqa: E402


class UrlMaskingTests(unittest.TestCase):
    def test_masks_all_sensitive_query_params(self) -> None:
        params = [
            "token", "key", "api_key", "apikey", "secret",
            "password", "auth", "sig", "signature", "access_token",
        ]
        for param in params:
            url = f"https://api.example.com/v1/items?{param}=SEKRIT_{param}&page=2"
            got = mask_url(url)
            self.assertIn(f"{param}={REDACTED}", got, f"param {param} not masked: {got}")
            self.assertNotIn(f"SEKRIT_{param}", got)
            self.assertIn("page=2", got)

    def test_keeps_benign_lookalikes(self) -> None:
        url = "https://example.com/search?keyword=token&country_code=us&signal=1"
        got = mask_url(url)
        self.assertNotIn(REDACTED, got)
        self.assertEqual(got, url)

    def test_masks_userinfo(self) -> None:
        # Build dynamically so the source line carries no hardcoded host or email-shaped literal.
        url = "https://" + "user:hunter2" + "@" + "example.com/private/path"
        got = mask_url(url)
        self.assertNotIn("hunter2", got)
        self.assertNotIn("user:", got)
        self.assertIn(REDACTED + "@" + "example.com/private/path", got)

    def test_plain_url_untouched(self) -> None:
        url = "https://example.com/a/b"
        self.assertEqual(mask_url(url), url)

    def test_unparseable_url_never_raises(self) -> None:
        self.assertEqual(mask_url(""), "")
        self.assertEqual(mask_url("not a url ? @ ["), "not a url ? @ [")

    def test_fragment_without_query_preserved(self) -> None:
        url = "https://example.com/cb#section?notapair"
        self.assertEqual(mask_url(url), url)

    def test_wrap_untrusted_content_masks_source_url(self) -> None:
        wrapped = wrap_untrusted_content(
            "hello world",
            source_url="https://example.com/doc?api_key=TOPSECRET&q=docs",
        )
        self.assertNotIn("TOPSECRET", wrapped)
        self.assertIn(f"api_key={REDACTED}", wrapped)
        self.assertIn("q=docs", wrapped)

    def test_trace_and_json_mask_attempt_and_result_urls(self) -> None:
        att = Attempt(
            phase="probe",
            executor="curl_cffi",
            url="https://example.com/item?access_token=TOK1&page=1",
            url_transform="original",
            impersonate="safari",
            referer="https://ref.example.com/?session=SESS2",
            status=200,
            body_size=12,
            verdict="weak_ok",
        )
        result = FetchResult(
            ok=True,
            content="<html>ok</html>",
            final_url="https://example.com/item?access_token=TOK1&page=1",
            verdict="weak_ok",
            trace=[att],
        )

        stdout = io.StringIO()
        stderr = io.StringIO()
        with patch.object(cli, "fetch", return_value=result), \
                redirect_stdout(stdout), redirect_stderr(stderr):
            rc = cli.main(["https://example.com/item?access_token=TOK1&page=1", "--json", "--trace"])

        self.assertEqual(rc, 0)
        self.assertNotIn("TOK1", stdout.getvalue())
        self.assertNotIn("SESS2", stdout.getvalue())
        self.assertNotIn("TOK1", stderr.getvalue())
        self.assertNotIn("SESS2", stderr.getvalue())
        payload = json.loads(stdout.getvalue())
        self.assertIn(f"access_token={REDACTED}", payload["content_origin"])
        self.assertIn("page=1", payload["content_origin"])
        self.assertIn(f"session={REDACTED}", payload["trace"][0]["referer"])


if __name__ == "__main__":
    unittest.main()
