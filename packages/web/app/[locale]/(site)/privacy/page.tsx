import type { Metadata } from "next"
import type { JSX } from "react"
import { setRequestLocale } from "next-intl/server"

import { LegalDocumentView } from "@/components/legal/legal-document"
import { PRIVACY_DOCUMENT } from "@/lib/legal-pages"

export const metadata: Metadata = {
  title: PRIVACY_DOCUMENT.title,
  description: PRIVACY_DOCUMENT.description,
}

export default async function PrivacyPage({
  params,
}: {
  params: Promise<{ locale: string }>
}): Promise<JSX.Element> {
  const { locale } = await params
  setRequestLocale(locale)
  return <LegalDocumentView document={PRIVACY_DOCUMENT} />
}
