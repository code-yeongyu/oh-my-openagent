import type { JSX } from "react"

import { Eyebrow } from "@/components/ledger/eyebrow"
import { Frame } from "@/components/ledger/frame"
import { Link } from "@/i18n/routing"
import { LEGAL_CONTACT_EMAIL, type LegalDocument } from "@/lib/legal-pages"

export function LegalDocumentView({ document }: { readonly document: LegalDocument }): JSX.Element {
  const siblingHref = document.slug === "terms" ? "/privacy" : "/terms"
  const siblingLabel = document.slug === "terms" ? "Privacy Policy" : "Terms of Service"

  return (
    <Frame as="section" aria-labelledby="legal-title" innerClassName="py-16 lg:py-24">
      <article lang="en" className="max-w-3xl">
        <Eyebrow rule>{document.eyebrow}</Eyebrow>
        <h1 id="legal-title" className="type-title text-text-hi mt-5">
          {document.title}
        </h1>
        <p className="text-text-mid mt-4 font-mono text-xs tracking-wide uppercase">
          {document.entity} · Effective {document.effectiveDate}
        </p>
        <p className="text-text-mid mt-6 text-base leading-[1.75]">{document.intro}</p>

        <nav aria-label="Document sections" className="border-line mt-8 border-y py-5">
          <ul className="grid gap-2 text-sm sm:grid-cols-2">
            {document.sections.map((section) => (
              <li key={section.id}>
                <a
                  href={`#${section.id}`}
                  className="text-text-mid hover:text-text-hi focus-ring underline-offset-4 hover:underline"
                >
                  {section.heading}
                </a>
              </li>
            ))}
          </ul>
        </nav>

        <div className="mt-10 space-y-10">
          {document.sections.map((section) => (
            <section
              key={section.id}
              id={section.id}
              aria-labelledby={`heading-${section.id}`}
              className="scroll-mt-24"
            >
              <h2
                id={`heading-${section.id}`}
                className="text-text-hi text-xl font-semibold tracking-tight"
              >
                {section.heading}
              </h2>
              {section.paragraphs?.map((paragraph) => (
                <p key={paragraph} className="text-text-mid mt-3 text-base leading-[1.75]">
                  {paragraph}
                </p>
              ))}
              {section.bullets ? (
                <ul className="text-text-mid mt-3 list-disc space-y-2 pl-5 text-base leading-[1.7]">
                  {section.bullets.map((bullet) => (
                    <li key={bullet}>{bullet}</li>
                  ))}
                </ul>
              ) : null}
            </section>
          ))}
        </div>

        <footer className="border-line text-text-mid mt-14 flex flex-wrap items-center justify-between gap-4 border-t pt-6 text-sm">
          <span>
            Contact:{" "}
            <a
              href={`mailto:${LEGAL_CONTACT_EMAIL}`}
              className="text-text-hi focus-ring underline underline-offset-4"
            >
              {LEGAL_CONTACT_EMAIL}
            </a>
          </span>
          <Link href={siblingHref} className="text-text-hi focus-ring underline underline-offset-4">
            Read {siblingLabel}
          </Link>
        </footer>
      </article>
    </Frame>
  )
}
