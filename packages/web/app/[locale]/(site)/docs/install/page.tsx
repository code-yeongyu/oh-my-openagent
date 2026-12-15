import type { Metadata } from "next"
import type { JSX } from "react"
import { getTranslations } from "next-intl/server"

import { DocsShell } from "@/components/docs/docs-shell"
import { wrapTables } from "@/components/docs/wrap-tables"
import { InstallTabs } from "@/components/landing/install-tabs"
import { splitDocPage } from "@/lib/docs-page"
import { loadDocSource } from "@/lib/docs-source"

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>
}): Promise<Metadata> {
  const { locale } = await params
  const t = await getTranslations({ locale, namespace: "docs.install" })
  return { title: t("title"), description: t("description") }
}

export default async function InstallDocsPage(): Promise<JSX.Element> {
  const t = await getTranslations("docs")
  const page = splitDocPage(wrapTables(loadDocSource("guide/install.md")))

  return (
    <DocsShell
      mobileHeader={t("mobileHeader")}
      searchLabel={t("searchLabel")}
      searchPlaceholder={t("searchPlaceholder")}
      sectionsLabel={t("sectionsLabel")}
      sections={page.sections.map(({ id, title }) => ({ id, title }))}
    >
      <article lang="en" className="docs-content" dangerouslySetInnerHTML={{ __html: page.lead }} />
      <InstallTabs className="mt-6" />
      <article
        lang="en"
        className="docs-content mt-6"
        dangerouslySetInnerHTML={{ __html: page.afterWidget }}
      />
      {page.sections.map((section) => (
        <section key={section.id}>
          <article
            lang="en"
            className="docs-content [&_pre]:wrap-anywhere [&_pre]:whitespace-pre-wrap [&_table]:wrap-anywhere [&_th]:whitespace-normal"
            dangerouslySetInnerHTML={{ __html: section.html }}
          />
        </section>
      ))}
    </DocsShell>
  )
}
