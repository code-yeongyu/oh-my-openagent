import type { JSX } from "react"

import { Frame } from "@/components/ledger/frame"
import { Link } from "@/i18n/routing"
import { renderLegalHtml, type LegalDocument } from "@/lib/legal-pages"

export function LegalDocumentView({ document }: { readonly document: LegalDocument }): JSX.Element {
  const siblingHref = document.slug === "terms" ? "/privacy" : "/terms"
  const siblingLabel = document.slug === "terms" ? "Privacy Policy" : "Terms of Service"

  return (
    <Frame as="section" innerClassName="py-16 lg:py-24">
      <article
        lang="en"
        className="docs-content max-w-3xl"
        dangerouslySetInnerHTML={{ __html: renderLegalHtml(document.markdown) }}
      />
      <footer className="border-line text-text-mid mt-14 max-w-3xl border-t pt-6 text-sm">
        <Link href={siblingHref} className="text-text-hi focus-ring underline underline-offset-4">
          {siblingLabel}
        </Link>
      </footer>
    </Frame>
  )
}
