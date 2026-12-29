"""Deterministic, network-free extraction of explicitly requested raw-HTML fields."""
from __future__ import annotations

import json
import re
from html import unescape
from typing import Any

_META = re.compile(
    r'<meta\s+[^>]*?(?:property|name)=(["\'])(.*?)\1[^>]*?content=(["\'])(.*?)\3',
    re.IGNORECASE | re.DOTALL,
)
_META_REV = re.compile(
    r'<meta\s+[^>]*?content=(["\'])(.*?)\1[^>]*?(?:property|name)=(["\'])(.*?)\3',
    re.IGNORECASE | re.DOTALL,
)
_JSONLD = re.compile(
    r'<script[^>]+type=["\']application/ld\+json["\'][^>]*>(.*?)</script>',
    re.IGNORECASE | re.DOTALL,
)


def _path(value: Any, path: str) -> Any:
    for part in path.split("."):
        if isinstance(value, dict):
            value = value.get(part)
        elif isinstance(value, list) and part.isdigit() and int(part) < len(value):
            value = value[int(part)]
        else:
            return None
    return value


def extract_fields(content: str, fields: dict[str, str]) -> dict[str, Any]:
    """Extract explicit fields from raw HTML with missing names and 1-based line evidence.

    Supported selectors are ``og:*``, ``meta:<name>``, and ``jsonld.<path>``.
    No CSS selectors, JavaScript evaluation, or network calls are performed.
    """
    meta: dict[str, str] = {}
    pairs = [(m[1], m[3]) for m in _META.findall(content)]
    pairs += [(m[3], m[1]) for m in _META_REV.findall(content)]
    for key, value in pairs:
        meta.setdefault(key.lower(), unescape(value))

    jsonlds: list[Any] = []
    for raw in _JSONLD.findall(content):
        try:
            parsed = json.loads(raw.strip())
            jsonlds.extend(parsed if isinstance(parsed, list) else [parsed])
        except (ValueError, TypeError):
            continue

    values: dict[str, Any] = {}
    evidence: dict[str, list[int]] = {}
    missing: list[str] = []
    lines = content.splitlines()
    for name, selector in fields.items():
        low = selector.lower()
        value: Any = None
        if low.startswith("og:"):
            value = meta.get(low)
        elif low.startswith("meta:"):
            value = meta.get(low[5:])
        elif low.startswith("jsonld."):
            path = selector[7:]
            for item in jsonlds:
                value = _path(item, path)
                if value is not None:
                    break
        if value is None or value == "":
            missing.append(name)
        else:
            values[name] = value
            needle = str(value).strip()
            evidence[name] = [
                i + 1 for i, line in enumerate(lines) if needle and needle in line
            ][:3]
    return {"fields": values, "missing": missing, "evidence": evidence}
