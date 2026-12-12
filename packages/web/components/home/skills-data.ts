/**
 * Six of the skills that ship in OmO's plugin (packages/shared-skills/skills, packages/omo-senpi/skills). The old landing also
 * listed imagegen and prompt-engineering, which OmO does not ship; they are left out here. The
 * docs list every skill; the home page shows these six, each led by what it gets done.
 */
export const SHIPPED_SKILLS: ReadonlyArray<{ readonly name: string; readonly blurb: string }> = [
  { name: "ulw-research", blurb: "thousands of sources, claim graph, cited report" },
  { name: "frontend", blurb: "design system, layout, motion, visual QA" },
  { name: "debugging", blurb: "hypothesis loop, failing test first" },
  { name: "data-scientist", blurb: "DuckDB, Polars, charts from raw files" },
  { name: "browser", blurb: "a real browser, driven from code" },
  { name: "review-work", blurb: "one reviewer, real QA evidence" },
]
