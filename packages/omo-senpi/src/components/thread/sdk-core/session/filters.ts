import type { CoreListRequest } from "../reads"
import type { ThreadToolResult } from "../../contracts"
/** The remote module listing's filters (device, project, name, archived) over the thread listing's rows (#14951). */
export function filterListing(result: ThreadToolResult, request: CoreListRequest): ThreadToolResult {
  if (
    (request.device === undefined &&
      request.project === undefined &&
      request.name === undefined &&
      request.archived === undefined) ||
    result.kind !== "ok" ||
    !("threads" in result)
  )
    return result
  const device = request.device?.toLowerCase()
  const name = request.name?.toLowerCase()
  const keep = (row: (typeof result.threads)[number]) =>
    (device === undefined ||
      (device === "here"
        ? row.device === undefined
        : row.device?.toLowerCase() === device || row.machine?.toLowerCase() === device)) &&
    (request.project === undefined || row.cwd === request.project) &&
    (name === undefined || (row.unnamed !== true && row.name.toLowerCase() === name)) &&
    (request.archived === undefined || (row.state === "archived") === request.archived)
  return { ...result, threads: result.threads.filter(keep) }
}
