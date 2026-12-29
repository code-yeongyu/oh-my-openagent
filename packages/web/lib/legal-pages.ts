import { Marked } from "marked"

import { PRIVACY_MARKDOWN, TERMS_MARKDOWN } from "./legal-texts"

export interface LegalDocument {
  readonly slug: "terms" | "privacy"
  readonly title: string
  readonly description: string
  /** The whole published text, its own title heading included. */
  readonly markdown: string
}

export const TERMS_DOCUMENT: LegalDocument = {
  slug: "terms",
  title: "Terms of Service",
  description:
    "Terms of Service for omo.dev, OmO CLI, OmO Desktop, OmO accounts, and Early Access services by Sisyphus Labs, Inc.",
  markdown: TERMS_MARKDOWN,
}

export const PRIVACY_DOCUMENT: LegalDocument = {
  slug: "privacy",
  title: "Privacy Policy",
  description:
    "Privacy Policy for omo.dev, OmO CLI, OmO Desktop, OmO accounts, and Early Access services by Sisyphus Labs, Inc.",
  markdown: PRIVACY_MARKDOWN,
}

const marked = new Marked({ gfm: true, breaks: false, async: false })

export function renderLegalHtml(markdown: string): string {
  return marked.parse(markdown) as string
}
