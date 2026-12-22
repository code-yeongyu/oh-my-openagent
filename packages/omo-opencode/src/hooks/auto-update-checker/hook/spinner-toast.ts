import type { PluginInput } from "@opencode-ai/plugin"
import {
  delayToNextLoadingSpinnerFrame,
  LOADING_SPINNER_FRAME_MS,
  loadingSpinnerFrame,
} from "@oh-my-opencode/utils/loading-spinner"
import { ignoreToastError } from "./ignore-toast-error"

export async function showSpinnerToast(ctx: PluginInput, version: string, message: string): Promise<void> {
  if (typeof ctx.client?.tui?.showToast !== "function") return

  let elapsedClock = performance.now()
  const deadline = elapsedClock + 5_000

  while (elapsedClock < deadline) {
    const toast = ctx.client.tui
      .showToast({
        body: {
          title: `${loadingSpinnerFrame(Date.now())} OhMyOpenCode ${version}`,
          message,
          variant: "info" as const,
          duration: Math.min(LOADING_SPINNER_FRAME_MS, Math.ceil(deadline - elapsedClock)) + 50,
        },
      })
      .catch(ignoreToastError)

    // Repaint on the shared epoch frame boundary like every other spinner surface (#12901), never past the
    // monotonic five-second window, and never overlapping a toast request still in flight.
    const delay = Math.max(
      0,
      Math.min(delayToNextLoadingSpinnerFrame(Date.now()), Math.ceil(deadline - performance.now())),
    )
    await Promise.all([toast, new Promise<void>((resolve) => setTimeout(resolve, delay))])
    elapsedClock = performance.now()
  }
}
