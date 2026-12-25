import { mkdirSync, readdirSync, readFileSync, statSync, watch } from "node:fs"
import { basename, join } from "node:path"
import { canonicalAgentDir } from "../kernel/paths.ts"

// Terminal twin of the desktop/visualize artifact: <pagesDir>/<id>.json is the
// spec, <pagesDir>/<id>.html is the full page (see TUI-WIDGET-PLAN.md).
// File appearance in the pages dir is the update signal; this module is the
// pure, TUI-runtime-free core (list / watch / text rendering) under the JSX.

export interface PageChartSpec {
  type: "bar" | "line"
  labels: string[]
  values: number[]
}

export interface PageTableSpec {
  head: string[]
  rows: string[][]
}

export interface PageSpec {
  id: string
  title: string
  kind: "chart" | "table" | "page"
  chart?: PageChartSpec
  table?: PageTableSpec
  htmlPath: string
  imagePath?: string
}

export interface ChartTextOptions {
  maxWidth?: number
  width?: number
  barWidth?: number
  maxBarWidth?: number
}

export interface TableTextOptions {
  maxColumnWidth?: number
  maxColWidth?: number
  columnWidth?: number
  maxWidth?: number
  width?: number
}

export interface WatchPageArtifactsOptions {
  debounceMs?: number
  debounce?: number
}

export interface PageWatchHandle {
  close(): void
}

export type PageChangeHandler = (specs: PageSpec[]) => void

const DEFAULT_BAR_WIDTH = 20
const DEFAULT_MAX_COLUMN_WIDTH = 32
const DEFAULT_DEBOUNCE_MS = 75

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined
}

function toCell(value: unknown): string {
  if (value === null || value === undefined) return ""
  if (typeof value === "string") return value
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  return String(value)
}

function formatValue(value: number): string {
  if (!Number.isFinite(value)) return "0"
  if (Number.isInteger(value)) return String(value)
  return String(Math.round(value * 100) / 100)
}

function resolveWidthOption(options: ChartTextOptions | number | undefined, fallback: number): number {
  const raw =
    typeof options === "number"
      ? options
      : (options?.maxWidth ?? options?.width ?? options?.barWidth ?? options?.maxBarWidth)
  if (raw === undefined || !Number.isFinite(raw) || raw <= 0) return fallback
  return Math.max(1, Math.floor(raw))
}

function resolveColumnWidthOption(options: TableTextOptions | number | undefined, fallback: number): number {
  const raw =
    typeof options === "number"
      ? options
      : (options?.maxColumnWidth ?? options?.maxColWidth ?? options?.columnWidth ?? options?.maxWidth ?? options?.width)
  if (raw === undefined || !Number.isFinite(raw) || raw <= 0) return fallback
  return Math.max(1, Math.floor(raw))
}

function normalizeChart(raw: unknown): PageChartSpec | undefined {
  if (!isRecord(raw)) return undefined
  let labels: string[] = []
  if (Array.isArray(raw.labels)) labels = raw.labels.map(toCell)

  const rawValues = raw.values ?? raw.data ?? raw.points
  const values: number[] = []
  if (Array.isArray(rawValues)) {
    rawValues.forEach((entry, index) => {
      if (isRecord(entry)) {
        if (labels[index] === undefined || labels[index] === "") {
          labels[index] = toCell(entry.label ?? entry.name ?? entry.x ?? String(index + 1))
        }
        const numeric = Number(entry.value ?? entry.y ?? entry.v ?? 0)
        values.push(Number.isFinite(numeric) ? numeric : 0)
      } else {
        const numeric = Number(entry ?? 0)
        values.push(Number.isFinite(numeric) ? numeric : 0)
      }
    })
  }
  if (values.length === 0) return undefined
  return { type: raw.type === "line" ? "line" : "bar", labels, values }
}

function normalizeTable(raw: unknown): PageTableSpec | undefined {
  if (!isRecord(raw)) return undefined
  const head = Array.isArray(raw.head) ? raw.head.map(toCell) : []
  const rows = Array.isArray(raw.rows)
    ? raw.rows.map((row) => (Array.isArray(row) ? row.map(toCell) : [toCell(row)]))
    : []
  if (head.length === 0 && rows.length === 0) return undefined
  return { head, rows }
}

export interface ParsePageSpecOptions {
  id?: string
  pagesDir?: string
}

export function parsePageSpec(raw: unknown, fallbackIdOrOptions?: string | ParsePageSpecOptions): PageSpec | null {
  if (!isRecord(raw)) return null
  const options: ParsePageSpecOptions =
    typeof fallbackIdOrOptions === "string" ? { id: fallbackIdOrOptions } : (fallbackIdOrOptions ?? {})
  const fallbackId = options.id ? basename(options.id).replace(/\.json$/i, "") : undefined
  const id = nonEmptyString(raw.id) ?? fallbackId ?? "page"
  const title = nonEmptyString(raw.title) ?? id
  const chart = normalizeChart(raw.chart)
  const table = normalizeTable(raw.table)
  let kind: PageSpec["kind"]
  if (raw.kind === "chart" || raw.kind === "table" || raw.kind === "page") {
    kind = raw.kind
  } else if (chart) {
    kind = "chart"
  } else if (table) {
    kind = "table"
  } else {
    kind = "page"
  }
  const htmlPath =
    nonEmptyString(raw.htmlPath) ??
    (options.pagesDir ? join(options.pagesDir, `${id}.html`) : `${id}.html`)
  const imagePath =
    nonEmptyString(raw.imagePath) ?? nonEmptyString(raw.image) ?? nonEmptyString(raw.pngPath) ?? nonEmptyString(raw.screenshotPath)
  return {
    id,
    title,
    kind,
    ...(chart ? { chart } : {}),
    ...(table ? { table } : {}),
    htmlPath,
    ...(imagePath ? { imagePath } : {}),
  }
}

export function listPageArtifacts(pagesDir: string): PageSpec[] {
  let entries: string[]
  try {
    entries = readdirSync(pagesDir)
  } catch {
    return []
  }
  const candidates: Array<{ name: string; mtimeMs: number }> = []
  for (const name of entries) {
    if (!name.toLowerCase().endsWith(".json")) continue
    try {
      const stat = statSync(join(pagesDir, name))
      if (!stat.isFile()) continue
      candidates.push({ name, mtimeMs: stat.mtimeMs })
    } catch {
      continue
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name))
  const specs: PageSpec[] = []
  for (const candidate of candidates) {
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(join(pagesDir, candidate.name), "utf8")) as unknown
    } catch {
      continue
    }
    const spec = parsePageSpec(parsed, { id: candidate.name, pagesDir })
    if (spec) specs.push(spec)
  }
  return specs
}

export function latestPageArtifact(pagesDir: string): PageSpec | null {
  return listPageArtifacts(pagesDir)[0] ?? null
}

export function watchPageArtifacts(
  pagesDir: string,
  onChange: PageChangeHandler,
  options?: WatchPageArtifactsOptions | number,
): PageWatchHandle {
  const debounceMs =
    typeof options === "number"
      ? options
      : (options?.debounceMs ?? options?.debounce ?? DEFAULT_DEBOUNCE_MS)
  const wait = Math.max(0, Math.floor(Number.isFinite(debounceMs) ? debounceMs : DEFAULT_DEBOUNCE_MS))
  let closed = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let watcher: ReturnType<typeof watch> | undefined

  const schedule = (): void => {
    if (closed) return
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
      if (closed) return
      try {
        onChange(listPageArtifacts(pagesDir))
      } catch {
        // A watcher callback must never crash the host TUI.
      }
    }, wait)
    timer.unref?.()
  }

  try {
    mkdirSync(pagesDir, { recursive: true })
  } catch {
    // Watching a not-yet-created dir is handled below by the no-op handle.
  }
  try {
    watcher = watch(pagesDir, () => schedule())
    watcher.on?.("error", () => {
      // Transient fs errors: keep the handle closable, drop events.
    })
  } catch {
    watcher = undefined
  }

  return {
    close(): void {
      if (closed) return
      closed = true
      if (timer) {
        clearTimeout(timer)
        timer = undefined
      }
      try {
        watcher?.close()
      } catch {
        // Already closed by the OS watcher.
      }
      watcher = undefined
    },
  }
}

type ChartInput =
  | PageSpec
  | PageChartSpec
  | { chart?: PageChartSpec | null; labels?: string[]; values?: number[]; data?: unknown }
  | null
  | undefined

function extractChart(input: ChartInput): PageChartSpec | undefined {
  if (!input || typeof input !== "object") return undefined
  const record = input as Record<string, unknown>
  if (isRecord(record.chart)) return normalizeChart(record.chart)
  if (Array.isArray(record.values) || Array.isArray(record.data) || Array.isArray(record.labels)) {
    return normalizeChart(record)
  }
  return undefined
}

export function chartToTextLines(spec: ChartInput, options?: ChartTextOptions | number): string[] {
  const chart = extractChart(spec)
  if (!chart || chart.values.length === 0) return []
  const maxWidth = resolveWidthOption(options, DEFAULT_BAR_WIDTH)
  const labelFor = (index: number): string => chart.labels[index] ?? String(index + 1)
  const labelWidth = Math.max(0, ...chart.values.map((_, index) => labelFor(index).length))
  const maxValue = Math.max(...chart.values)
  return chart.values.map((value, index) => {
    const label = labelFor(index).padEnd(labelWidth)
    let bar = ""
    if (maxValue > 0 && value > 0) {
      const length = Math.max(1, Math.round((value / maxValue) * maxWidth))
      bar = "█".repeat(length)
    }
    const parts = bar ? `${label} ${bar} ${formatValue(value)}` : `${label} ${formatValue(value)}`
    return parts.trimEnd()
  })
}

type TableInput =
  | PageSpec
  | PageTableSpec
  | { table?: PageTableSpec | null; head?: string[]; rows?: string[][] }
  | null
  | undefined

function extractTable(input: TableInput): PageTableSpec | undefined {
  if (!input || typeof input !== "object") return undefined
  const record = input as Record<string, unknown>
  if (isRecord(record.table)) return normalizeTable(record.table)
  if (Array.isArray(record.head) || Array.isArray(record.rows)) return normalizeTable(record)
  return undefined
}

function truncateCell(cell: string, maxColumnWidth: number): string {
  if (cell.length <= maxColumnWidth) return cell
  if (maxColumnWidth <= 1) return "…"
  return `${cell.slice(0, maxColumnWidth - 1)}…`
}

export function tableToTextLines(spec: TableInput, options?: TableTextOptions | number): string[] {
  const table = extractTable(spec)
  if (!table) return []
  const maxColumnWidth = resolveColumnWidthOption(options, DEFAULT_MAX_COLUMN_WIDTH)
  const columnCount = Math.max(table.head.length, ...table.rows.map((row) => row.length), 0)
  if (columnCount === 0) return []
  const allRows: string[][] = [
    ...(table.head.length > 0 ? [table.head] : []),
    ...table.rows,
  ]
  const truncated = allRows.map((row) =>
    Array.from({ length: columnCount }, (_, index) => truncateCell(row[index] ?? "", maxColumnWidth)),
  )
  const widths = Array.from({ length: columnCount }, (_, index) =>
    Math.max(...truncated.map((row) => (row[index] ?? "").length)),
  )
  return truncated.map((row) =>
    row.map((cell, index) => (index === row.length - 1 ? cell : cell.padEnd(widths[index] ?? 0))).join("  ").trimEnd(),
  )
}

export function specToTextLines(spec: PageSpec | null | undefined): string[] {
  if (!spec) return []
  if (spec.kind === "chart" && spec.chart) return chartToTextLines(spec)
  if (spec.kind === "table" && spec.table) return tableToTextLines(spec)
  if (spec.chart) return chartToTextLines(spec)
  if (spec.table) return tableToTextLines(spec)
  return []
}

export function pagesDirForAgentDir(agentDir: string): string {
  return join(agentDir, "pages")
}

export function defaultPagesDir(): string {
  return pagesDirForAgentDir(canonicalAgentDir())
}
