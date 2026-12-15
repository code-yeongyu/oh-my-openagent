import type { Metadata } from "next"
import type { JSX } from "react"

import { LegalDocumentView } from "@/components/legal/legal-document"
import { PRIVACY_DOCUMENT } from "@/lib/legal-pages"

export const metadata: Metadata = {
  title: PRIVACY_DOCUMENT.title,
  description: PRIVACY_DOCUMENT.description,
  alternates: { canonical: "/privacy" },
}

export default function PrivacyPage(): JSX.Element {
  return <LegalDocumentView document={PRIVACY_DOCUMENT} />
}
