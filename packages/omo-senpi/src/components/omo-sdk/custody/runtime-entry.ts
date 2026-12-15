// The entry of the SDK root's custody runtime file (plugin/scripts/runtime-files.mjs row "custody", slice A1d): the
// credential hand-over with the terminal check it runs, so the root and the other account calls never load either.
export { RUNTIME_STAMP } from "../runtime-stamp"
export { custodyHandOver } from "./hand-over"
