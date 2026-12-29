import { threadCall, valueCall } from "../call-spec"
import * as input from "../inputs/threads-control"
import * as read from "../inputs/threads-read"
import type * as result from "../results/threads"

// The threads namespace (first-party design 6.1, 6.2). A key is a registry row's `sdk`.
export const THREAD_CALLS = {
  "threads.list": threadCall<result.ThreadListResult>()(read.ThreadsList),
  "threads.resolve": threadCall<result.ThreadResolveResult>()(read.ThreadsResolve),
  "threads.read": threadCall<result.ThreadReadResult | result.ThreadReceiptResult>()(read.ThreadsRead),
  "threads.entries": threadCall<result.ThreadEntriesResult>()(read.ThreadsEntries),
  "threads.messages": threadCall<result.ThreadMessagesResult>()(read.ThreadsMessages),
  "threads.get": threadCall<result.ThreadGetResult>()(read.ThreadsGet),
  "threads.wait": threadCall<result.ThreadWaitResult>()(read.ThreadsWait),
  "threads.locate": threadCall<result.ThreadLocateResult>()(read.ThreadsLocate),
  "threads.harnesses": threadCall<result.ThreadHarnessesResult>()(read.ThreadsHarnesses),
  "threads.devices": threadCall<result.ThreadDevicesResult>()(read.ThreadsDevices),
  "threads.send": threadCall<result.ThreadSendAnswer>()(input.ThreadsSend),
  "threads.create": threadCall<result.ThreadCreateResult>()(input.ThreadsCreate),
  "threads.resume": threadCall<result.ThreadResumeResult>()(input.ThreadsResume),
  "threads.interrupt": threadCall<result.ThreadInterruptResult>()(input.ThreadsInterrupt),
  "threads.restart": threadCall<result.ThreadRestartResult>()(input.ThreadsRestart),
  "threads.retract": threadCall<result.ThreadRetractResult>()(input.ThreadsRetract),
  "threads.close": threadCall<result.ThreadCloseResult>()(input.ThreadsClose),
  "threads.unload": threadCall<result.ThreadUnloadResult>()(input.ThreadsUnload),
  "threads.release": valueCall<result.ThreadReleaseResult>()(input.ThreadsRelease),
  "threads.adopt": threadCall<result.ThreadAdoptResult>()(input.ThreadsAdopt),
  "threads.setModel": threadCall<result.ThreadSetModelResult>()(input.ThreadsSetModel),
  "threads.setReasoning": threadCall<result.ThreadSetReasoningResult>()(input.ThreadsSetReasoning),
  "threads.rename": threadCall<result.ThreadRenameResult>()(input.ThreadsRename),
  "threads.archive": threadCall<result.ThreadArchiveResult>()(input.ThreadsArchive),
  "threads.handoff": threadCall<result.ThreadHandoffResult>()(input.ThreadsHandoff),
  "threads.extensions.register": valueCall<{ readonly version: number }>()(input.ThreadsExtensionsRegister),
  "threads.extensions.call": valueCall<unknown>()(input.ThreadsExtensionsCall),
} as const
