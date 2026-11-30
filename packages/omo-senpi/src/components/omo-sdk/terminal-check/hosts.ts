import type { ExecutableIdentity } from "./ports"

// Who may hold an admitted terminal (security design 5.2, step 3 and "By terminal host"). Matched by executable identity,
// never by process name or environment. The admitted list and the product's own pane hosts are filled only from the
// identities recorded in the private security record (the security owner's ruling on #15551); until then the list is
// empty, so every emulator is refused and only the kernel's virtual console is admitted.

export type IdentityRule =
  | { readonly kind: "linux_file"; readonly path: string }
  | { readonly kind: "darwin_signature"; readonly team_id: string; readonly bundle_id: string }

/** Why a holder that is not admitted was refused. Informative only: admission depends on the admitted list alone. */
export type RefusedHostClass = "multiplexer" | "remote_login" | "editor_terminal"

export type TerminalHosts = {
  readonly admitted: readonly IdentityRule[]
  readonly productPanes: readonly IdentityRule[]
  readonly agentHarnesses: readonly IdentityRule[]
  readonly refusedClasses: readonly { readonly rule: IdentityRule; readonly class: RefusedHostClass }[]
}

const linux = (path: string): IdentityRule => ({ kind: "linux_file", path })

const darwin = (team_id: string, bundle_id: string): IdentityRule => ({ kind: "darwin_signature", team_id, bundle_id })

export const TERMINAL_HOSTS: TerminalHosts = {
  // Signed off by the security owner on #15597, from readings of real installs. "apple" is the reserved team of
  // Apple platform code (os/darwin.ts gives it only after an `anchor apple` check on the live process).
  // The Linux entries were signed off by the security owner on #15644, from Debian 13 installs: the sole holder of the
  // pty master in each (GNOME Terminal's is its server). Each was checked for a default same-user input path; Konsole has
  // one (its D-Bus sendText/runCommand) and stays unlisted until the check can see that path is unavailable.
  admitted: [
    darwin("apple", "com.apple.Terminal"),
    darwin("24VZTF6M5V", "com.mitchellh.ghostty"),
    linux("/usr/bin/alacritty"),
    linux("/usr/bin/kitty"),
    linux("/usr/libexec/gnome-terminal-server"),
    linux("/usr/bin/xterm"),
  ],
  productPanes: [],
  agentHarnesses: [],
  refusedClasses: [
    { rule: linux("/usr/bin/tmux"), class: "multiplexer" },
    { rule: linux("/usr/bin/screen"), class: "multiplexer" },
    { rule: linux("/usr/bin/zellij"), class: "multiplexer" },
    { rule: linux("/usr/sbin/sshd"), class: "remote_login" },
    { rule: linux("/usr/lib/openssh/sshd-session"), class: "remote_login" },
    { rule: linux("/usr/bin/mosh-server"), class: "remote_login" },
  ],
}

/** The 5.1 agent session markers, by presence with any value, empty included; never a prefix match. */
const AGENT_MARKERS = ["PI_CODING_AGENT", "AI_AGENT", "CI"] as const

export const agentMarkerSet = (env: Readonly<Record<string, string | undefined>>): boolean =>
  AGENT_MARKERS.some((name) => Object.hasOwn(env, name))

/** Whether `identity` is the one `rule` names; `admitting` also requires the identity to be trustworthy as listed. */
export function matches(rule: IdentityRule, identity: ExecutableIdentity, admitting: boolean): boolean {
  if (rule.kind === "linux_file")
    return identity.kind === "linux_file" && identity.path === rule.path && (!admitting || identity.root_owned)
  return (
    identity.kind === "darwin_signature" &&
    identity.team_id === rule.team_id &&
    identity.bundle_id === rule.bundle_id &&
    (!admitting || identity.verified)
  )
}

export const identityLabel = (identity: ExecutableIdentity): string =>
  identity.kind === "linux_file"
    ? `linux_file:${identity.path}`
    : `darwin_signature:${identity.team_id}/${identity.bundle_id}`
