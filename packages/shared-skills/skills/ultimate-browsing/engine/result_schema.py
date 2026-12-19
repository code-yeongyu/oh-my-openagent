from __future__ import annotations

from dataclasses import asdict, dataclass, field
from typing import Any, Literal, Optional

from .content_safety import (
    CONTENT_TRUST_UNTRUSTED_PUBLIC_WEB,
    ContentSafetyReport,
    analyze_untrusted_content,
    wrap_untrusted_content,
)
from .url_masking import mask_url

Provenance = Literal["live", "snapshot", "proxy"]
Trust = Literal["origin", "archive", "untrusted"]


@dataclass
class Attempt:
    phase: str
    executor: str
    url: str
    url_transform: str
    impersonate: Optional[str]
    referer: str
    status: int = 0
    body_size: int = 0
    verdict: str = ""
    reasons: list[str] = field(default_factory=list)
    elapsed_s: float = 0.0
    error: Optional[str] = None

    def to_dict(self) -> dict:
        data = asdict(self)
        data["url"] = mask_url(self.url)
        data["referer"] = mask_url(self.referer)
        return data


@dataclass
class FetchResult:
    ok: bool
    content: str = ""
    final_url: str = ""
    verdict: str = ""
    profile_used: Optional[str] = None
    trace: list[Attempt] = field(default_factory=list)
    summary: str = ""
    provenance: str = "live"                       # live | snapshot | proxy
    snapshot_timestamp: Optional[str] = None      # archive's own timestamp, when snapshot
    trust: str = "origin"                         # origin | archive | untrusted
    content_trust: str = CONTENT_TRUST_UNTRUSTED_PUBLIC_WEB
    prompt_injection_risk: str = "none"
    prompt_injection_signals: list[str] = field(default_factory=list)
    untrusted_content_boundary: dict[str, str] = field(default_factory=dict)
    fields: dict[str, Any] = field(default_factory=dict)
    field_errors: list[str] = field(default_factory=list)
    field_evidence: dict[str, list[int]] = field(default_factory=dict)

    def __post_init__(self) -> None:
        report = analyze_untrusted_content(self.content, source_url=self.final_url)
        if not self.content_trust:
            self.content_trust = report.content_trust
        if self.prompt_injection_risk == "none" and not self.prompt_injection_signals:
            self.prompt_injection_risk = report.prompt_injection_risk
            self.prompt_injection_signals = list(report.prompt_injection_signals)
        if not self.untrusted_content_boundary:
            self.untrusted_content_boundary = dict(report.untrusted_content_boundary)

    def to_untrusted_text(self) -> str:
        report = ContentSafetyReport(
            content_trust=self.content_trust,
            prompt_injection_risk=self.prompt_injection_risk,
            prompt_injection_signals=list(self.prompt_injection_signals),
            untrusted_content_boundary={
                "begin": self.untrusted_content_boundary["begin"],
                "end": self.untrusted_content_boundary["end"],
            },
        )
        return wrap_untrusted_content(self.content, report=report, source_url=self.final_url)

    def to_dict(self) -> dict:
        masked_origin = mask_url(self.final_url)
        payload = {
            "ok": self.ok,
            "final_url": masked_origin,
            "verdict": self.verdict,
            "profile_used": self.profile_used,
            "trace": [a.to_dict() for a in self.trace],
            "summary": self.summary,
            "provenance": self.provenance,
            "snapshot_timestamp": self.snapshot_timestamp,
            "trust": self.trust,
            "content_length": len(self.content),
            "untrusted_content": True,
            "content_origin": masked_origin,
            "content_trust": self.content_trust,
            "prompt_injection_risk": self.prompt_injection_risk,
            "prompt_injection_signals": list(self.prompt_injection_signals),
            "untrusted_content_boundary": dict(self.untrusted_content_boundary),
        }
        if self.fields or self.field_errors or self.field_evidence:
            payload["fields"] = dict(self.fields)
            payload["field_errors"] = list(self.field_errors)
            payload["field_evidence"] = dict(self.field_evidence)
        return payload
