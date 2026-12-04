// The entry of the SDK root's topics runtime file (plugin/scripts/runtime-files.mjs row "topics", #16192): only what the
// root takes across the boundary, as functions, so the topic core and its device-service client stay out of the root.
export { personTopics } from "../../remote/person-topics"
export { RUNTIME_STAMP } from "../runtime-stamp"
