import { threadToolFailure } from "../../thread/errors"
import type { OmoFailure } from "../contract"
import type { EngineModelListing, EnginePort } from "../engine/port"
import { reportUnexpected, type UnexpectedPort, withUnexpectedLog } from "../unexpected-port"
import { engineRuntimePort } from "./engine-runtime-file"
import type { NamespaceServing } from "./members"
import type { RuntimeFileLoaders } from "./runtime-file"
import { onRoot, threadToolFailureOf } from "./thread-failures"
import { answeredInTime } from "./wait-signal"

// Only fixed text and the two versions leave here: the engine's own message is never an answer.
const fromEngine = (listing: Extract<EngineModelListing, { readonly kind: "error" }>) =>
  listing.error.code === "engine_outdated"
    ? threadToolFailure(
        "unsupported",
        "The installed engine is older than the one this omo build pins, so it cannot list the models a thread can use.",
        "Update omo, which installs the engine it pins, then retry.",
        {
          reason: "engine_outdated",
          installed: listing.error.details?.["installed"] ?? null,
          required: listing.error.details?.["required"] ?? null,
        },
      )
    : threadToolFailure(
        "internal_error",
        "The engine could not list its models.",
        "Retry; if it fails again, update omo.",
        {
          reason: listing.error.code,
        },
      )

/**
 * threads.models (FAP `models`), served beside the threads namespace because it reads no thread: the tool's answer over
 * the engine port's `models.list` with `available`, the set the engine's set_model accepts. Its core takes neither
 * signal nor deadline_ms, so the root honours them on the answer.
 */
export function modelsServing(
  ports: { readonly engine?: EnginePort; readonly onUnexpected?: UnexpectedPort },
  loadEngineRuntime?: RuntimeFileLoaders["loadEngineRuntime"],
): NamespaceServing {
  const given = ports.engine
  const engine: () => Promise<EnginePort | OmoFailure> =
    given === undefined ? engineRuntimePort(loadEngineRuntime, ports.onUnexpected) : async () => given
  return {
    members: {
      "threads.models": (input, options) =>
        answeredInTime(async () =>
          onRoot(
            // Off the root's cold import (P1b decision): the answer's module loads on the first call.
            await (
              await import("../../thread/contracts/models")
            ).modelsAnswer(input, async () => {
              const port = await engine()
              if ("kind" in port) return { kind: "error", error: threadToolFailureOf(port) }
              let listing: EngineModelListing
              try {
                listing = await port.models.list({ available: true })
              } catch (error) {
                // A port that throws failed unexpectedly: its message and stack reach the logger port alone (ruling B8).
                const message = "The engine failed while listing its models."
                const written = reportUnexpected(ports.onUnexpected, error)
                return {
                  kind: "error",
                  error: threadToolFailure(
                    "internal_error",
                    withUnexpectedLog(message, written),
                    "Retry; if it fails again, update omo.",
                  ),
                }
              }
              return listing.kind === "ok" ? listing.value.models : { kind: "error", error: fromEngine(listing) }
            }),
          ),
        )(input, options),
    },
  }
}
