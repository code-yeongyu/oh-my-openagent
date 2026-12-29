"use client"

import { useEffect, useRef, useState, useSyncExternalStore, type RefObject } from "react"

import { LOOP_MS } from "./scenario-data"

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
  /** Scenario time within the current loop, in ms; quantised to 100ms. */
  readonly clockMs: number
  /** Increments each time the run replays, so the graph can remount and re-cascade. */
  readonly cycle: number
  readonly playing: boolean
}

/**
 * One rAF clock for the scripted run. It advances only while the panel is at least 40%
 * visible and the document is shown; time is quantised to 100ms so React renders ~10x/s at
 * most, not once per frame. Reduced motion never starts the clock — the caller shows the
 * final frame instead.
 */
export function useDagPlayback(ref: RefObject<HTMLElement | null>, enabled: boolean): DagClock {
  const [visible, setVisible] = useState(false)
  const [shown, setShown] = useState(true)
  const [focused, setFocused] = useState(false)
  const [clock, setClock] = useState<Omit<DagClock, "playing">>({ clockMs: 0, cycle: 0 })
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

  // A replay remounts all nodes. Preserve the current view and keyboard focus while exploring.
  useEffect(() => {
    const element = ref.current
    if (!element) return
    const pause = (): void => setFocused(true)
    const resume = (event: FocusEvent): void => {
      if (!(event.relatedTarget instanceof Node && element.contains(event.relatedTarget))) {
        setFocused(false)
      }
    }
    element.addEventListener("focusin", pause)
    element.addEventListener("focusout", resume)
    return () => {
      element.removeEventListener("focusin", pause)
      element.removeEventListener("focusout", resume)
    }
  }, [ref])

  const playing = enabled && visible && shown && !focused
  useEffect(() => {
    if (!playing) return
    let frame = 0
    let last = performance.now()
    const tick = (now: number) => {
      elapsedRef.current += now - last
      last = now
      const total = elapsedRef.current
      const cycle = Math.floor(total / LOOP_MS)
      const clockMs = Math.floor((total % LOOP_MS) / 100) * 100
      setClock((previous) =>
        previous.clockMs === clockMs && previous.cycle === cycle ? previous : { clockMs, cycle },
      )
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [playing])

  return { clockMs: clock.clockMs, cycle: clock.cycle, playing }
}
