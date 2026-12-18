"""Redact secret-bearing parts of URLs before they reach logs or stdout.

Masks credential-shaped query parameter values and ``user:pass@`` userinfo at
the output boundary (trace logs, JSON envelopes, ``content_origin``, and
untrusted-content headers) while keeping parameter names, host, and path intact
for diagnosis. Never mutates what the fetch chain sends over the wire.
"""
from __future__ import annotations

import re
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

REDACTED = "REDACTED"

# Matched against query parameter names. Anchored alternatives (e.g. ``^sig$``,
# ``^key$``) avoid redacting benign lookalikes such as ``keyword``,
# ``country_code``, or ``signature_help``.
_SENSITIVE_PARAM = re.compile(
    r"token|secret|password|passwd|credential|signature|bearer|session"
    r"|api[-_]?key|apikey|access[-_]?key|auth"
    r"|^sig$|^key$|^pwd$|^sid$|^code$|^state$|^access$|^refresh$",
    re.IGNORECASE,
)


def _mask_query(query: str) -> str:
    if not query:
        return query
    pairs = parse_qsl(query, keep_blank_values=True)
    masked = [
        (name, REDACTED if value and _SENSITIVE_PARAM.search(name) else value)
        for name, value in pairs
    ]
    if masked == pairs:
        return query
    return urlencode(masked)


def mask_url(url: str) -> str:
    """Return ``url`` with credential-shaped values replaced by ``REDACTED``.

    Masks sensitive query-parameter values and any ``user:pass@`` userinfo.
    Host, path, and non-sensitive parameters survive untouched. Never raises:
    an unparseable URL is returned as-is so logging never alters a fetch outcome.
    """
    if not url or ("?" not in url and "@" not in url):
        return url
    try:
        parts = urlsplit(url)
    except ValueError:
        return url

    netloc = parts.netloc
    if "@" in netloc:
        _, _, host = netloc.rpartition("@")
        netloc = f"{REDACTED}@{host}"

    return urlunsplit(
        (parts.scheme, netloc, parts.path, _mask_query(parts.query), parts.fragment)
    )
