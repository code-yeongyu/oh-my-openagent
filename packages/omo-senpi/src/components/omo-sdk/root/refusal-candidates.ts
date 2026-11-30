import type { OmoPrincipal } from "../contract"
import { PRINCIPAL_MATRIX } from "../contract/principal-matrix"

// Whether a caller may read a resolution refusal candidate's preview (the owner's ruling B2 on T1a review LOW 1): taken
// from the matrix line that governs threads.read, not assumed from the list's line. The projection itself runs in the
// thread core (thread/sdk-core/candidates.ts); the root hands it this answer, since the matrix is the root's.
export const mayReadThreads = (principal: OmoPrincipal["kind"]): boolean =>
  PRINCIPAL_MATRIX.some(
    (line) =>
      line.rows.includes("threads.read") && line.input === undefined && line.cells[principal].outcome === "allow",
  )
