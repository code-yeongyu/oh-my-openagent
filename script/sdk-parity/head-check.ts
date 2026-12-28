// The gate compares the pull request's own head (review 6061267823 H4), never a synthetic merge commit: the digest a
// reviewer copies is bound to that head, so a checkout of any other commit is refused before anything is compared.
export const headRefusal = (checkedOut: string, expected: string | undefined): string | undefined =>
  expected === undefined || checkedOut === expected
    ? undefined
    : `sdk-parity gate: checked out ${checkedOut}, not the pull request head ${expected}; check out the head itself\n`

/**
 * The gate's entry stops at a refused head: the refusal is written and the process exits 1 before anything is compared
 * (security review 6083883051, L3: the entry not exiting after the refusal must turn a test red).
 */
export function stopAtWrongHead(
  checkedOut: string,
  expected: string | undefined,
  io: { readonly write: (text: string) => void; readonly exit: (code: number) => never },
): void {
  const refusal = headRefusal(checkedOut, expected)
  if (refusal === undefined) return
  io.write(refusal)
  io.exit(1)
}
