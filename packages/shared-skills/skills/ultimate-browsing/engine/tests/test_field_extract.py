"""Offline tests for explicit raw-HTML --field extraction."""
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
from engine import fetch_chain  # noqa: E402
from engine.field_extract import extract_fields  # noqa: E402
from engine.result_schema import FetchResult  # noqa: E402


class FieldExtractTests(unittest.TestCase):
    def test_extracts_og_meta_and_jsonld_with_line_evidence(self) -> None:
        html = (
            '<html><head>\n'
            '<meta property="og:title" content="Example &amp; Title">\n'
            '<meta name="description" content="Plain desc">\n'
            "<meta content='Reversed Author' name='author'>\n"
            '<script type="application/ld+json">'
            '{"author":{"name":"Ari"},"offers":[{"price":"12.50"}]}'
            '</script>\n'
            '</head><body><p>Body text</p></body></html>'
        )
        got = extract_fields(
            html,
            {
                "title": "og:title",
                "desc": "meta:description",
                "author_meta": "meta:author",
                "author_ld": "jsonld.author.name",
                "price": "jsonld.offers.0.price",
                "missing": "og:missing",
            },
        )
        self.assertEqual(
            got["fields"],
            {
                "title": "Example & Title",
                "desc": "Plain desc",
                "author_meta": "Reversed Author",
                "author_ld": "Ari",
                "price": "12.50",
            },
        )
        self.assertEqual(got["missing"], ["missing"])
        self.assertEqual(got["evidence"]["desc"], [3])
        self.assertEqual(got["evidence"]["author_ld"], [5])
        self.assertEqual(got["evidence"]["price"], [5])

    def test_invalid_jsonld_marks_missing_without_crash(self) -> None:
        got = extract_fields('<script type="application/ld+json">{broken</script>', {"x": "jsonld.x"})
        self.assertEqual(got["fields"], {})
        self.assertEqual(got["missing"], ["x"])

    def test_unsupported_selector_is_missing(self) -> None:
        got = extract_fields("<html><body><h1>Title</h1></body></html>", {"h": "css:h1"})
        self.assertEqual(got["fields"], {})
        self.assertEqual(got["missing"], ["h"])

    def test_fetch_projects_fields_and_leaves_default_unchanged(self) -> None:
        html = (
            '<html><head>'
            '<meta property="og:title" content="Raw Title">'
            '<script type="application/ld+json">{"publisher":{"name":"Acme"}}</script>'
            '</head><body><p>Hello world</p></body></html>'
        )
        fake_res = FetchResult(ok=True, content=html, final_url="https://example.com/doc", verdict="weak_ok")

        with patch.object(fetch_chain, "_fetch", return_value=fake_res):
            projected = fetch_chain.fetch(
                "https://example.com/doc",
                fields={"title": "og:title", "pub": "jsonld.publisher.name", "absent": "meta:keywords"},
            )
        self.assertEqual(projected.fields, {"title": "Raw Title", "pub": "Acme"})
        self.assertEqual(projected.field_errors, ["absent"])
        self.assertEqual(projected.content, html)

        fake_plain = FetchResult(ok=True, content=html, final_url="https://example.com/doc", verdict="weak_ok")
        with patch.object(fetch_chain, "_fetch", return_value=fake_plain):
            default_res = fetch_chain.fetch("https://example.com/doc")
        self.assertEqual(default_res.fields, {})
        self.assertEqual(default_res.field_errors, [])
        self.assertNotIn("fields", default_res.to_dict())

    def test_cli_field_output_includes_untrusted_marker_and_masked_origin(self) -> None:
        html = '<html><head><meta property="og:title" content="Doc Title"></head></html>'
        res = FetchResult(
            ok=True,
            content=html,
            final_url="https://example.com/doc?apikey=SECRET42",
            verdict="weak_ok",
            fields={"title": "Doc Title"},
            field_errors=["missing_key"],
            field_evidence={"title": [1]},
        )
        out = io.StringIO()
        with patch.object(cli, "fetch", return_value=res) as mock_fetch, \
                redirect_stdout(out), redirect_stderr(io.StringIO()):
            rc = cli.main([
                "https://example.com/doc?apikey=SECRET42",
                "--field", "title=og:title",
                "--field", "missing_key=meta:missing",
            ])
        self.assertEqual(rc, 0)
        self.assertEqual(
            mock_fetch.call_args.kwargs["fields"],
            {"title": "og:title", "missing_key": "meta:missing"},
        )
        payload = json.loads(out.getvalue())
        self.assertEqual(payload["fields"], {"title": "Doc Title"})
        self.assertEqual(payload["missing"], ["missing_key"])
        self.assertIs(payload["untrusted_content"], True)
        self.assertNotIn("SECRET42", payload["content_origin"])
        self.assertNotIn("SECRET42", payload["source_url"])


if __name__ == "__main__":
    unittest.main()
