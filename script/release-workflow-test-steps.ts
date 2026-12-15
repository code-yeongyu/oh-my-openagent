/** Isolates one machine-consumed workflow section for release integration tests. */
export function sliceWorkflowSection(workflow: string, startMarker: string, endMarker: string): string {
  const start = workflow.indexOf(startMarker)
  const end = workflow.indexOf(endMarker, start)
  if (start < 0 || end < 0 || end <= start) {
    throw new Error(`missing workflow section between ${startMarker} and ${endMarker}`)
  }
  return workflow.slice(start, end)
}

/** Returns the shell body GitHub Actions executes for a named multiline step. */
export function runBlock(workflow: string, startMarker: string, endMarker: string): string {
  const section = sliceWorkflowSection(workflow, startMarker, endMarker)
  const run = section.indexOf("        run: |\n")
  if (run < 0) throw new Error(`missing run block in ${startMarker}`)
  return section
    .slice(run + "        run: |\n".length)
    .split("\n")
    .map((line) => (line.startsWith("          ") ? line.slice(10) : line))
    .join("\n")
}

export type DesktopEngineLeg = {
  readonly host: string
  readonly runner: string
  readonly rust_target: string
  readonly clang_arch?: string
  readonly binary: string
}

/**
 * The desktop-engine matrix legs GitHub Actions expands, for the hosted path (empty `operator_darwin_artifacts`)
 * or the operator path (#13921). Since #16569 the matrix is a static include list (the darwin engines come from the
 * darwin chain or operator-darwin); an older `fromJSON(format('[{0}{1}]', <hosted-only darwin legs>, <legs every
 * path runs>))` expression is still evaluated the way Actions does.
 */
export function desktopEngineLegs(workflow: string, operatorDarwinArtifacts = ""): DesktopEngineLeg[] {
  const parsed = Bun.YAML.parse(workflow) as {
    jobs?: { "desktop-engine"?: { strategy?: { matrix?: { include?: unknown } } } }
  }
  const include = parsed.jobs?.["desktop-engine"]?.strategy?.matrix?.include
  if (Array.isArray(include)) return include as DesktopEngineLeg[]
  const match = String(include ?? "").match(
    /^\$\{\{ fromJSON\(format\('\[\{0\}\{1\}\]', inputs\.operator_darwin_artifacts == '' && '(.*?)' \|\| '', '(.*?)'\)\) \}\}$/,
  )
  if (!match)
    throw new Error("desktop-engine matrix is neither a static include list nor the fromJSON(format(...)) expression")
  const darwin = operatorDarwinArtifacts === "" ? (match[1] ?? "") : ""
  return JSON.parse(`[${darwin}${match[2] ?? ""}]`) as DesktopEngineLeg[]
}

/**
 * The darwin engine legs desktop-engine-darwin builds in one loop (#16569): `for pair in <host>:<rust target> ...`,
 * each staged from `target/<rust target>/release/senpi-desktop-engine`.
 */
export function darwinChainEngineLegs(workflow: string): DesktopEngineLeg[] {
  const parsed = Bun.YAML.parse(workflow) as {
    jobs?: { "desktop-engine-darwin"?: { "runs-on"?: string; steps?: { name?: string; run?: string }[] } }
  }
  const job = parsed.jobs?.["desktop-engine-darwin"]
  const run = job?.steps?.find((step) => step.name === "Build Darwin desktop engines and engine trust helpers")?.run
  const pairs = run?.match(/^for pair in ([^;]+); do$/m)?.[1]
  if (!pairs || !run?.includes('"target/${target}/release/senpi-desktop-engine"'))
    throw new Error("desktop-engine-darwin does not build and stage the darwin engines in the expected loop")
  return pairs.split(/\s+/).map((pair) => {
    const [host = "", rust_target = ""] = pair.split(":")
    return { host, runner: job?.["runs-on"] ?? "", rust_target, binary: "senpi-desktop-engine" }
  })
}

/** Every desktop engine leg a release builds: the darwin chain's, then the desktop-engine matrix's. */
export function releaseEngineLegs(workflow: string): DesktopEngineLeg[] {
  return [...darwinChainEngineLegs(workflow), ...desktopEngineLegs(workflow)]
}
