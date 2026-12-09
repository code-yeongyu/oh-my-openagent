import { describe, expect, test } from "bun:test"
import { NextRequest } from "next/server"

import { locales } from "../i18n/config"
import proxy from "../proxy"
import {
  LEGAL_CONTACT_EMAIL,
  PRIVACY_DOCUMENT,
  TERMS_DOCUMENT,
  type LegalDocument,
} from "./legal-pages"

function fullText(doc: LegalDocument): string {
  return [
    doc.title,
    doc.description,
    doc.entity,
    doc.intro,
    ...doc.sections.flatMap((section) => [
      section.heading,
      ...(section.paragraphs ?? []),
      ...(section.bullets ?? []),
    ]),
  ].join("\n")
}

describe("omo.dev legal pages (/terms and /privacy)", () => {
  test("terms and privacy documents cover Sisyphus Labs, Early Access, and contact details", () => {
    for (const doc of [TERMS_DOCUMENT, PRIVACY_DOCUMENT]) {
      expect(doc.entity).toBe("Sisyphus Labs, Inc.")
      expect(doc.sections.length).toBeGreaterThanOrEqual(8)
      const text = fullText(doc)
      expect(text).toContain("Early Access")
      expect(text).toContain(LEGAL_CONTACT_EMAIL)
    }
    expect(TERMS_DOCUMENT.slug).toBe("terms")
    expect(PRIVACY_DOCUMENT.slug).toBe("privacy")
  })

  test("privacy policy stays concise US/general with no EU/GDPR or Korea-specific clauses", () => {
    const privacyText = fullText(PRIVACY_DOCUMENT)
    expect(privacyText).not.toMatch(
      /\b(GDPR|EU\/EEA|EEA|EDPB|PIPA|KISA|PIPC|kopico|Korea|Korean|European Union|Swiss)\b/i,
    )
    expect(privacyText).not.toMatch(/수탁자|개인정보/)
  })

  test.each([
    "/terms",
    "/privacy",
    ...locales.flatMap((locale) => [`/${locale}/terms`, `/${locale}/privacy`]),
  ])("proxy routes %s without redirecting away from the legal page", (path) => {
    const response = proxy(new NextRequest(new URL(path, "https://omo.dev")))
    expect(response.status).not.toBe(404)
    expect(response.status).not.toBe(500)
    const location = response.headers.get("location")
    if (location !== null) {
      expect(location).toMatch(/\/(terms|privacy)$/)
    }
  })
})
