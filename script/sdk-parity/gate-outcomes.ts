import type { GateInput } from "./gate"
import type { Row } from "./schema"
import { parseDeclarations, type DeclaredChange, type ExemptionProvider } from "./declared-change"
import { type PresentationRow, presentationProblems } from "./presentation"
import { equalUnderVersionMask } from "./version-mask"
import { checkUnresolvedSurfaces } from "./gate-unresolved"
import { callPart } from "./scenarios"
export function checkOutcomes(
  input: GateInput,
  providers: Readonly<Record<string, ExemptionProvider>>,
  failures: string[],
  initialization: boolean,
  baseRows: Map<string, Row>,
  unresolved: Set<string>,
  added: PresentationRow[],
  newVerbs: Set<string>,
) {
  const flagged = new Set<string>()
  const presentation: string[] = []
  const presentationRows: string[] = []
  const versionMasked: string[] = []
  const declaredChanges: DeclaredChange[] = []
  // Every declaration must be judged by its kind at the one consulting place; one whose difference another branch
  // absorbed (the version mask, presentation) fails here rather than pass the gate unjudged.
  const judged = new Set<string>()
  const exempted: string[] = []
  const parsed = parseDeclarations(input.body)
  failures.push(...parsed.problems)
  const declared = new Map(parsed.declarations.map((declaration) => [declaration.scenario, declaration]))
  const scenarioById = new Map(input.scenarios.map((scenario) => [scenario.id, scenario]))
  for (const declaration of parsed.declarations) {
    const scenario = scenarioById.get(declaration.scenario)
    if (scenario === undefined)
      failures.push(`SDK-Parity-Changed: ${declaration.scenario} names no scenario the gate runs on both trees`)
    // A tool_added declaration names a row this pull request adds (resolved by its own evidence); its kind checks the rest.
    else if (
      !unresolved.has(scenario.capability) &&
      !(declaration.kind === "tool_added" && !baseRows.has(scenario.capability))
    )
      failures.push(
        `SDK-Parity-Changed: ${declaration.scenario}: its capability ${scenario.capability} is resolved; only a scenario of an unresolved capability can be declared`,
      )
  }
  // The trees both run the head's table, so the merge base's own calls are kept here: every scenario of an unresolved
  // capability stays in the head's table with the same call, or the call that differed would never run again.
  for (const scenario of input.baseScenarios ?? []) {
    if (!unresolved.has(scenario.capability)) continue
    const atHead = scenarioById.get(scenario.id)
    if (atHead === undefined)
      failures.push(
        `${scenario.capability}: scenario ${scenario.id} is in the merge base's table and not in the head's; a scenario of an unresolved capability may not be removed or renamed`,
      )
    else if (JSON.stringify(callPart(scenario)) !== JSON.stringify(callPart(atHead)))
      failures.push(
        `${scenario.capability}: scenario ${scenario.id} changes its call; keep the merge base's call and add a new scenario beside it`,
      )
  }
  const providerContext = {
    declarations: declared,
    outcomes: { base: input.base.outcomes, head: input.head.outcomes },
    rows: { base: input.base.rows, head: input.head.rows },
    unresolved: { base: input.base.unresolved, head: input.head.unresolved },
    tools: { base: input.base.tools, head: input.head.tools },
    ahead: input.ahead ?? new Map<string, unknown>(),
  }
  checkUnresolvedSurfaces(input, baseRows, unresolved, flagged, failures, initialization)
  for (const scenario of input.scenarios) {
    const [before, after] = [input.base.outcomes[scenario.id], input.head.outcomes[scenario.id]]
    if (after === undefined) {
      failures.push(
        `${scenario.capability}: scenario ${scenario.id} has no outcome at the head; the runner did not run it`,
      )
      continue
    }
    // Both trees run the head's table, so a scenario the head adds is answered by the merge base's code too and compared
    // like any other; a missing base outcome means the runner did not run it.
    if (before === undefined) {
      failures.push(
        `${scenario.capability}: scenario ${scenario.id} has no outcome at the merge base; the runner did not run it`,
      )
      continue
    }
    if (JSON.stringify(before) === JSON.stringify(after)) {
      if (declared.has(scenario.id)) {
        judged.add(scenario.id)
        failures.push(
          `SDK-Parity-Changed: ${scenario.id}: its outcome is equal on the merge base and the head; there is nothing to declare`,
        )
      }
      continue
    }
    const baseVersions = input.versions.base
    if (
      baseVersions !== undefined &&
      equalUnderVersionMask(before, after, { base: baseVersions, head: input.versions.head })
    ) {
      versionMasked.push(`${scenario.id}#version-mask`)
      continue
    }
    if (input.threadProjection?.failures.length === 0 && input.threadProjection.guidance?.[scenario.id]) {
      if (declared.has(scenario.id))
        failures.push(scenario.id + ": an already proven vocabulary change cannot also be declared Changed")
      continue
    }
    if (unresolved.has(scenario.capability) || !baseRows.has(scenario.capability) || initialization) {
      const matched = new Set<string>()
      const notPresentation = presentationProblems(scenario, before, after, added, input.goldens, matched, newVerbs)
      if (notPresentation.length === 0) {
        presentation.push(scenario.id)
        presentationRows.push(`${scenario.id}#presentation=${[...matched].toSorted().join("+")}`)
        continue
      }
      judged.add(scenario.id)
      // The one place exemptions are consulted: every provider is asked, in name order, and exactly one may answer.
      const answers = Object.entries(providers)
        .toSorted(([a], [b]) => a.localeCompare(b))
        .map(([name, provider]) => [name, provider(scenario, before, after, providerContext)] as const)
        .filter(([, answer]) => answer !== undefined)
      if (answers.length > 1) {
        failures.push(
          `${scenario.capability}: scenario ${scenario.id} is exempted by more than one provider (${answers.map(([name]) => name).join(", ")}); an exemption must be unambiguous`,
        )
        flagged.add(scenario.capability)
        continue
      }
      const [only] = answers
      if (only !== undefined) {
        const [name, answer] = only
        if (answer !== undefined && "problem" in answer) {
          failures.push(answer.problem)
          flagged.add(scenario.capability)
        } else if (answer !== undefined) {
          // The gate writes the scenario and the provider's name; a provider gives only its detail, which may not carry
          // the separators the mark and the printed id list are read by.
          if (answer.detail !== undefined && /[#,\s]/.test(answer.detail.replaceAll(" ", ""))) {
            failures.push(
              `${scenario.capability}: scenario ${scenario.id}: provider ${name} answered a detail with a reserved character (# , or a line break)`,
            )
            flagged.add(scenario.capability)
          } else {
            exempted.push(`${scenario.id}#exempt=${name}${answer.detail === undefined ? "" : `:${answer.detail}`}`)
            if (answer.change !== undefined) declaredChanges.push(answer.change)
          }
        }
        continue
      }
      const why =
        "usage" in scenario && scenario.usage !== undefined
          ? `; it is not presentation-only: ${notPresentation.join("; ")}`
          : ""
      failures.push(
        `${scenario.capability}: scenario ${scenario.id} answers differently on the merge base and the head; this pull request changes what it does without the SDK call ${scenario.capability}${why}`,
      )
      flagged.add(scenario.capability)
    }
  }
  for (const declaration of parsed.declarations) {
    const scenario = scenarioById.get(declaration.scenario)
    if (scenario !== undefined && unresolved.has(scenario.capability) && !judged.has(declaration.scenario))
      failures.push(
        `SDK-Parity-Changed: ${declaration.scenario}: its difference is admitted elsewhere (the version mask or presentation), so the declaration was never judged; remove it`,
      )
  }

  return { flagged, presentation, presentationRows, versionMasked, declaredChanges, exempted }
}
