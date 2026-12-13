import type { Metadata } from "next"
import type { JSX } from "react"
import { setRequestLocale } from "next-intl/server"

import { LegalDocumentView } from "@/components/legal/legal-document"
import { TERMS_DOCUMENT } from "@/lib/legal-pages"

export const metadata: Metadata = {
  title: TERMS_DOCUMENT.title,
  description: TERMS_DOCUMENT.description,
}

export default async function TermsPage({
  params,
}: {
  params: Promise<{ locale: string }>
}): Promise<JSX.Element> {
  const { locale } = await params
  setRequestLocale(locale)
  return <LegalDocumentView document={TERMS_DOCUMENT} />
}
