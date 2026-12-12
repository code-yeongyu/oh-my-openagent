"use client"

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from "react"

import { RUN_END_MS } from "./scenario-data"

const REDUCED_MOTION = "(prefers-reduced-motion: reduce)"

function subscribeReducedMotion(onChange: () => void): () => void {
  if (typeof window.matchMedia !== "function") return () => {}
  const query = window.matchMedia(REDUCED_MOTION)
  query.addEventListener("change", onChange)
  return () => query.removeEventListener("change", onChange)
}

export function usePrefersReducedMotion(): boolean {
  return useSyncExternalStore(
    subscribeReducedMotion,
    () => typeof window.matchMedia === "function" && window.matchMedia(REDUCED_MOTION).matches,
    () => false,
  )
}

export interface DagClock {
  /** Scenario time of the replay, in ms; quantised to 100ms. */
  readonly clockMs: number
  /** Increments on each replay, so the graph remounts and re-cascades. */
  readonly cycle: number
  /** True from a replay request until the run reaches its last event. */
  readonly replaying: boolean
  readonly playing: boolean
  readonly replay: () => void
}

/**
 * The graph rests on its finished run. `replay()` plays the scripted run once, from pending to the
 * last event, and returns to rest. One rAF clock drives it; it advances only while the panel is at
 * least 40% visible and the document is shown, and time is quantised to 100ms so React renders
 * ~10x/s at most.
 */
export function useDagPlayback(ref: RefObject<HTMLElement | null>): DagClock {
  const [visible, setVisible] = useState(false)
  const [shown, setShown] = useState(true)
  const [replaying, setReplaying] = useState(false)
  const [clock, setClock] = useState({ clockMs: 0, cycle: 0 })
  const elapsedRef = useRef(0)

  useEffect(() => {
    const element = ref.current
    if (element === null || typeof IntersectionObserver === "undefined") return
    const observer = new IntersectionObserver(
      (entries) => setVisible(entries.some((entry) => entry.intersectionRatio >= 0.4)),
      { threshold: [0, 0.4, 1] },
    )
    observer.observe(element)
    return () => observer.disconnect()
  }, [ref])

  useEffect(() => {
    const onVisibility = () => setShown(document.visibilityState !== "hidden")
    onVisibility()
    document.addEventListener("visibilitychange", onVisibility)
    return () => document.removeEventListener("visibilitychange", onVisibility)
  }, [])

  const playing = replaying && visible && shown
  useEffect(() => {
    if (!playing) return
    let frame = 0
    let last = performance.now()
    const tick = (now: number) => {
      elapsedRef.current += now - last
      last = now
      if (elapsedRef.current >= RUN_END_MS) {
        setReplaying(false)
        return
      }
      const clockMs = Math.floor(elapsedRef.current / 100) * 100
      setClock((previous) => (previous.clockMs === clockMs ? previous : { ...previous, clockMs }))
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [playing])

  const replay = useCallback(() => {
    elapsedRef.current = 0
    setClock((previous) => ({ clockMs: 0, cycle: previous.cycle + 1 }))
    setReplaying(true)
  }, [])

  return { clockMs: clock.clockMs, cycle: clock.cycle, replaying, playing, replay }
}
