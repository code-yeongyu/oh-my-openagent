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
  test("terms render the final December 19, 2026 text through its last section", () => {
    const text = visibleText(renderLegalHtml(TERMS_DOCUMENT.markdown))
    expect(text).toContain("Sisyphus Labs, Inc. · Effective December 19, 2026")
    expect(text).toContain("2261 Market Street, STE 81175, San Francisco, CA 94114, United States")
    expect(text).toContain("14. Copyright and contact")
  })

  test("privacy policy renders the final December 19, 2026 text through its last section", () => {
    const text = visibleText(renderLegalHtml(PRIVACY_DOCUMENT.markdown))
    expect(text).toContain("Sisyphus Labs, Inc. · Effective December 19, 2026")
    expect(text).toContain(
      "Stripe, Inc. handles checkout, payments, subscriptions and the billing portal.",
    )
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

  test.each(["/terms", "/privacy"])("%s stays canonical regardless of language", (path) => {
    const url = new URL(`${path}?source=account`, "https://omo.dev")
    const headers = { "accept-language": "ko", cookie: "NEXT_LOCALE=ko" }
    const response = proxy(new NextRequest(url, { headers }))
    expect(response.status).toBe(200)
    expect(response.headers.get("location")).toBeNull()
    expect(response.headers.get("x-middleware-rewrite")).toBeNull()
    for (const locale of locales) {
      const legacy = new URL(`/${locale}${url.pathname}${url.search}`, url)
      const redirect = proxy(new NextRequest(legacy, { headers }))
      expect(redirect.status).toBe(308)
      expect(redirect.headers.get("location")).toBe(url.href)
    }
  })
})
