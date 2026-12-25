/** @jsxImportSource @opentui/solid */
import type { PageSpec } from "./artifact-store.ts"
import { specToTextLines } from "./artifact-store.ts"

// Thin Solid wrappers over the pure text helpers in artifact-store.ts.
// Slot/host props are ignored here: the entry passes the latest spec in
// explicitly, so these components stay renderable in isolation.

export interface SidebarPageProps {
  spec?: PageSpec | null
  /** Hide the widget for this session (parent owns the closed state). */
  onClose?: () => void
  /** Active keyword glow from the latest user message, if any. */
  glow?: { label: string; color: string } | null
}

/** Pure box title: page title plus glow badge when a keyword is active. */
export function sidebarTitleFor(spec: PageSpec | null | undefined, glow?: { label: string } | null): string {
  const base = spec?.title ?? "OMO page"
  return glow ? `${base} [${glow.label}]` : base
}

export function SidebarPage(props: SidebarPageProps) {
  const spec = props.spec ?? null
  if (!spec) {
    return (
      <box title="OMO page" flexDirection="column">
        <text>No page yet</text>
        {props.onClose ? <text onMouseDown={props.onClose}>[x] close</text> : null}
      </box>
    )
  }
  const lines = specToTextLines(spec)
  return (
    <box title={sidebarTitleFor(spec, props.glow ?? null)} flexDirection="column">
      {lines.map((line) => (
        <text>{line}</text>
      ))}
      <text>OMO: open page for full view</text>
      {props.onClose ? <text onMouseDown={props.onClose}>[x] close</text> : null}
    </box>
  )
}

export interface AppBottomStatusProps {
  title?: string | null
  spec?: PageSpec | null
  glow?: { label: string; color: string } | null
}

export function AppBottomStatus(props: AppBottomStatusProps) {
  const title = props.title ?? props.spec?.title ?? null
  const base = title ? `OMO page: ${title}` : "OMO pages: none"
  if (!props.glow) return <text>{base}</text>
  return <text fg={props.glow.color}>{`${base} [${props.glow.label}]`}</text>
}

export interface PageRouteProps {
  spec?: PageSpec | null
  imagePath?: string | null
  /** Close the page view (panel/route) — rendered as a clickable [x] line. */
  onClose?: () => void
}

export function PageRoute(props: PageRouteProps) {
  const spec = props.spec ?? null
  const imagePath = props.imagePath ?? spec?.imagePath ?? null
  const title = spec?.title ?? "OMO page"
  if (imagePath) {
    return (
      <box title={title} flexDirection="column">
        {props.onClose ? <text onMouseDown={props.onClose}>[x] close</text> : null}
        <image source={imagePath} />
        <text>OMO page</text>
      </box>
    )
  }
  if (!spec) {
    return (
      <box title="OMO page" flexDirection="column">
        <text>No page yet</text>
        {props.onClose ? <text onMouseDown={props.onClose}>[x] close</text> : null}
      </box>
    )
  }
  const lines = specToTextLines(spec)
  return (
    <box title={title} flexDirection="column">
      {lines.map((line) => (
        <text>{line}</text>
      ))}
      {spec.htmlPath ? <text>{spec.htmlPath}</text> : null}
      <text>Text view: open the HTML file in a browser for the full page</text>
      {props.onClose ? <text onMouseDown={props.onClose}>[x] close</text> : null}
    </box>
  )
}
