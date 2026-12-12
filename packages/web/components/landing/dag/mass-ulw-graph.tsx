"use client"

import { useRef, type JSX } from "react"

import { Button } from "@/components/ui/button"

import { useGraphFocus } from "@/components/landing/graph/use-graph-focus"

import { DagGraphView, type DagGraphViewProps } from "./dag-graph-view"
import { DesktopFrame, type DesktopFrameLabels } from "./desktop-frame"
import { FINAL_RUN, runAt } from "./scenario"
import { USER_COMMAND } from "./scenario-data"
import { useDagPlayback, usePrefersReducedMotion } from "./use-dag-playback"

export interface MassUlwGraphProps {
  readonly frame: DesktopFrameLabels
  readonly graph: DagGraphViewProps["labels"]
  readonly regionLabel: string
  readonly replayLabel: string
  /**
   * `panel`: the workflow graph panel alone (hero). `app`: the whole desktop window — title
   * bar, thread sidebar, chat turn, run header, activity feed — with the graph open inside.
   */
  readonly variant: "panel" | "app"
  readonly testId: string
}

/**
 * The desktop app's workflow DAG view on a scripted 10-node / 5-wave run. It rests on the finished
 * run; Replay plays the run once and returns to it. Reduced motion has no Replay. Clicking a node
 * focuses it in the shared graph store so the agents bento reacts.
 */
export function MassUlwGraph({
  frame,
  graph,
  regionLabel,
  replayLabel,
  variant,
  testId,
}: MassUlwGraphProps): JSX.Element {
  const ref = useRef<HTMLDivElement | null>(null)
  const reducedMotion = usePrefersReducedMotion()
  const clock = useDagPlayback(ref)
  const { setFocused } = useGraphFocus()
  const motionOK = clock.replaying && !reducedMotion
  const run = motionOK ? runAt(clock.clockMs) : FINAL_RUN
  const clockMs = motionOK ? clock.clockMs : Number.MAX_SAFE_INTEGER
  // The title bar's height is fixed, so the button takes no room from the graph in any state.
  const replay = reducedMotion ? null : (
    <Button
      variant="ghost"
      size="sm"
      className="relative h-7 shrink-0 px-2 font-mono text-xs after:absolute after:inset-x-0 after:-inset-y-2"
      disabled={clock.replaying}
      onClick={clock.replay}
      data-dag-replay
    >
      {replayLabel}
    </Button>
  )
  const view = (
    <DagGraphView
      key={clock.cycle}
      run={run}
      clockMs={clockMs}
      motionOK={motionOK}
      labels={graph}
      onSelectNode={setFocused}
    />
  )

  if (variant === "app") {
    return (
      <div ref={ref} data-testid={testId} role="region" aria-label={regionLabel}>
        <DesktopFrame
          run={run}
          clockMs={clockMs}
          motionOK={motionOK}
          labels={frame}
          action={replay}
        >
          {view}
        </DesktopFrame>
      </div>
    )
  }

  return (
    <div
      ref={ref}
      data-testid={testId}
      role="region"
      aria-label={regionLabel}
      className="border-line bg-ink-1 rounded-work overflow-hidden border"
    >
      <div className="bg-ink-2 border-line flex h-9 items-center gap-2 border-b px-3">
        <span aria-hidden="true" className="flex gap-1.5">
          <span className="bg-text-faint size-2 rounded-full" />
          <span className="bg-text-faint size-2 rounded-full" />
          <span className="bg-text-faint size-2 rounded-full" />
        </span>
        <span className="text-text-lo text-meta ml-2 min-w-0 flex-1 truncate font-mono">
          {frame.windowTitle}
        </span>
        {replay}
      </div>
      <div className="border-line border-b px-4 py-3">
        <p className="text-text-hi font-mono text-sm leading-relaxed">{`$ ${USER_COMMAND}`}</p>
        <p className="text-text-lo mt-2 text-xs">
          {frame.workflow} · {run.name}
        </p>
      </div>
      <div className="relative h-[20rem] min-h-0 md:h-[24rem]">{view}</div>
    </div>
  )
}
