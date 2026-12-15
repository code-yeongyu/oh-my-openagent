import type { Metadata } from "next"
import type { JSX } from "react"

import { LegalDocumentView } from "@/components/legal/legal-document"
import { TERMS_DOCUMENT } from "@/lib/legal-pages"

export const metadata: Metadata = {
  title: TERMS_DOCUMENT.title,
  description: TERMS_DOCUMENT.description,
  alternates: { canonical: "/terms" },
}

export default function TermsPage(): JSX.Element {
  return <LegalDocumentView document={TERMS_DOCUMENT} />
}
