import type { CaptureCaps, Frame, FrameImage } from "@oh-my-opencode/omo-computer-protocol"

import type { StepResult } from "./session.ts"
import type { ComputerStep, EngineStep } from "./steps.ts"

/** The pixels of the last frame a call took. They travel beside its value, never in it. */
export interface Picture extends FrameImage {
  readonly frameId: string
}

/** `step` as the engine gets it: the host's caps decide how large a frame may be, never the caller. */
export function withCaps(
  step: Extract<ComputerStep, { method: "capture" }>,
  caps: CaptureCaps | undefined,
): EngineStep {
  return caps === undefined ? step : { method: step.method, params: { ...step.params, caps } }
}

function isFrame(value: StepResult | undefined): value is Frame {
  return value !== undefined && value !== null && "frameId" in value && !("sourceWidth" in value)
}

/** Takes the pixels out of the frames in `values` and answers those of the last one. */
export function takePictures(values: StepResult[]): Picture | undefined {
  let picture: Picture | undefined
  for (const [index, value] of values.entries()) {
    if (!isFrame(value)) continue
    const { image, ...frame } = value
    values[index] = frame
    picture = image == null ? undefined : { ...image, frameId: frame.frameId }
  }
  return picture
}
