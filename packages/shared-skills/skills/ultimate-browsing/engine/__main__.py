#!/usr/bin/env python3
"""CLI entrypoint for the insane-search engine.

Usage:
    python3 -B -m engine URL [--selector CSS] [--device auto|desktop|mobile]
                             [--timeout N] [--max-attempts N] [--json] [--trace]

`-B` is required: `-m` compiles the package before any engine code runs, so only
the interpreter flag keeps bytecode caches out of a signed app bundle.

Examples:
    python3 -B -m engine "https://example.com/" --selector "h1"
    python3 -B -m engine "https://example.com/" --json
    python3 -B -m engine "https://example.com/" --device mobile --trace

Exit codes:
    0   strong_ok or weak_ok
    1   ok=False (all attempts failed)
    2   CLI arg error
"""
from __future__ import annotations

import argparse
import json
import sys

from . import fetch
from .url_masking import mask_url


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="python3 -B -m engine",
                                description="Generic WAF-profile fetch chain.")
    p.add_argument("url", help="URL to fetch.")
    p.add_argument("--selector", "-s", action="append", default=None,
                   dest="selectors", metavar="CSS",
                   help="Positive-proof CSS selector. Repeatable.")
    p.add_argument("--device", choices=("auto", "desktop", "mobile"), default="auto",
                   help="Device class pin.")
    p.add_argument("--timeout", type=int, default=25,
                   help="Per-attempt timeout seconds (default 25).")
    p.add_argument("--max-attempts", type=int, default=12,
                   help="Upper bound across all phases (default 12).")
    p.add_argument("--no-playwright", action="store_true",
                   help="Skip Playwright fallback (curl-only).")
    p.add_argument("--allow-proxy", action="store_true",
                   help=("Enable kind=proxy surrogate entries (raw relay routes; "
                        "MITM by construction — never citable alone, never "
                        "receives cookies/auth headers). Off by default."))
    p.add_argument("--json", action="store_true",
                   help="Emit FetchResult as JSON to stdout (content omitted).")
    p.add_argument("--json-content", action="store_true",
                   help="Emit FetchResult JSON plus boundary-wrapped untrusted_text from one fetch.")
    p.add_argument("--field", action="append", default=[], metavar="NAME=SELECTOR",
                   help="Extract explicit raw-HTML field (og:*, meta:<name>, or jsonld.<path>); repeatable.")
    p.add_argument("--trace", action="store_true",
                   help="Print per-attempt trace to stderr.")
    return p


def _parse_fields(items: list[str]) -> dict[str, str]:
    parsed: dict[str, str] = {}
    for item in items:
        if "=" in item:
            name, selector = item.split("=", 1)
            if name and selector:
                parsed[name] = selector
    return parsed


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    fields = _parse_fields(args.field)
    try:
        fetch_kwargs: dict = dict(
            success_selectors=args.selectors,
            device_class=args.device,
            timeout=args.timeout,
            max_attempts=args.max_attempts,
            enable_playwright=not args.no_playwright,
            allow_surrogate_proxy=args.allow_proxy,
        )
        if fields:
            fetch_kwargs["fields"] = fields
        result = fetch(args.url, **fetch_kwargs)
    except Exception as e:
        print(f"engine fatal: {type(e).__name__}: {e}", file=sys.stderr)
        return 2

    if args.trace:
        print("=== trace ===", file=sys.stderr)
        for att in result.trace:
            d = att.to_dict()
            imp = d.get("impersonate") or "-"
            ref = mask_url(d.get("referer") or "") or "-"
            url_masked = mask_url(d.get("url") or "")
            print(
                f"[{d['phase']:<8}] {d['executor']:<18} "
                f"url={url_masked} "
                f"xform={d['url_transform']:<16} imp={imp:<14} ref={ref:<14} "
                f"status={d['status']:>4} size={d['body_size']:>8} "
                f"verdict={d['verdict']} {('err=' + d['error'][:60]) if d.get('error') else ''}",
                file=sys.stderr,
            )
        print(f"=== summary: {result.summary} ===", file=sys.stderr)

    # Surface R7 hint (API-first route) prominently when summary contains it,
    # regardless of --trace flag — this is actionable guidance, not noise.
    if "R7 API-first" in (result.summary or ""):
        print(
            "\n════════════════════════════════════════════════════════════════\n"
            "⚠️  R7 triggered — consider API-first route instead of HTML grid.\n"
            "   See summary below (or re-run with --trace for full attempt log).\n"
            "════════════════════════════════════════════════════════════════",
            file=sys.stderr,
        )
        # Also print the full summary (which includes the hint) so caller sees it.
        print(result.summary, file=sys.stderr)

    if args.field and not args.json and not args.json_content:
        origin = mask_url(result.final_url)
        print(json.dumps(
            {
                "fields": result.fields,
                "missing": result.field_errors,
                "evidence": result.field_evidence,
                "source_url": origin,
                "untrusted_content": True,
                "content_origin": origin,
            },
            ensure_ascii=False,
            indent=2,
        ))
    elif args.json or args.json_content:
        payload = result.to_dict()
        if args.json_content:
            payload["untrusted_text"] = result.to_untrusted_text()
        print(json.dumps(payload, ensure_ascii=False, indent=2))
    else:
        # Default: raw content to stdout, status to stderr.
        print(result.content, end="")
        if result.prompt_injection_risk in ("medium", "high"):
            signals = ",".join(result.prompt_injection_signals) or "none"
            print(
                f"\n[engine] prompt_injection_risk={result.prompt_injection_risk} "
                f"signals={signals} origin={mask_url(result.final_url)}",
                file=sys.stderr,
            )
        print(f"\n[engine] ok={result.ok} verdict={result.verdict} "
              f"profile={result.profile_used} attempts={len(result.trace)} "
              f"provenance={result.provenance}"
              + (f" snapshot_ts={result.snapshot_timestamp}" if result.snapshot_timestamp else ""),
              file=sys.stderr)

    return 0 if result.ok else 1


if __name__ == "__main__":
    sys.exit(main())
