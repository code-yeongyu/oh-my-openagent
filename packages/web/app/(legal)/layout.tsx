import type { JSX, ReactNode } from "react"
import { setRequestLocale } from "next-intl/server"
import { DocumentShell } from "@/app/_components/document-shell"
import { LocalizedPageShell } from "@/app/_components/localized-page-shell"
import { siteViewport } from "@/app/_components/site-metadata"

export const revalidate = 3600
export const viewport = siteViewport
export const metadata = { metadataBase: new URL("https://omo.dev") }

export default function LegalLayout({ children }: { readonly children: ReactNode }): JSX.Element {
  setRequestLocale("en")
  return (
    <DocumentShell lang="en">
      <LocalizedPageShell locale="en">{children}</LocalizedPageShell>
    </DocumentShell>
  )
}
