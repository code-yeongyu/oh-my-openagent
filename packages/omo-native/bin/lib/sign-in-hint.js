// On their own these words are someone looking for `omo login`; in a longer sentence they are a prompt (#17659).
const SIGN_IN_WORDS = /^sign[ -]?in(?: -|$)/i

export function refuseSignInPrompt(args) {
  if (!SIGN_IN_WORDS.test(args.join(" "))) return false
  process.stderr.write("To sign in to OmO, run omo login.\n")
  process.exitCode = 2
  return true
}
