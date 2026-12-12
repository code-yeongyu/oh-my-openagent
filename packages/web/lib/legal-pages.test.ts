import { describe, expect, test } from "bun:test"
import { NextRequest } from "next/server"

import { locales } from "../i18n/config"
import proxy from "../proxy"
import { PRIVACY_DOCUMENT, TERMS_DOCUMENT, renderLegalHtml } from "./legal-pages"

function visibleText(html: string): string {
  return html
    .replace(/<[^>]+>/g, "")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
}

describe("omo.dev legal pages (/terms and /privacy)", () => {
  test("terms render the final December 12, 2026 text through its last section", () => {
    const text = visibleText(renderLegalHtml(TERMS_DOCUMENT.markdown))
    expect(text).toContain("Sisyphus Labs, Inc. · Effective December 12, 2026")
    expect(text).toContain(
      "22.3 At your first sign-in after the effective date of changed Terms, you must accept the updated Terms before you can keep using the Services.",
    )
    expect(text).toContain("24. Contact")
  })

  test("privacy policy renders the final December 12, 2026 text through its last section", () => {
    const text = visibleText(renderLegalHtml(PRIVACY_DOCUMENT.markdown))
    expect(text).toContain("Sisyphus Labs, Inc. · Effective December 12, 2026")
    expect(text).toContain("Problem reports are kept for 90 days.")
    expect(text).toContain("9. Contact")
  })

  test("both documents are English only", () => {
    for (const doc of [TERMS_DOCUMENT, PRIVACY_DOCUMENT]) {
      expect(doc.markdown).not.toMatch(/[\u3131-\u318e\uac00-\ud7a3]/)
    }
  })

  test("the page title is the document's own first heading", () => {
    for (const doc of [TERMS_DOCUMENT, PRIVACY_DOCUMENT]) {
      expect(doc.markdown.startsWith(`# ${doc.title}\n`)).toBe(true)
    }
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
