// The terminal check of the security design (docs/reference/omo-sdk-authority-and-custody.md, 5.2) reads the OS only
// through these ports. No port reads a credential store: the check decides where a secret may go before anything secret
// is read, and a caller reads its store only after an admission.

/** Executable identity as 5.2 step 3 defines it, per platform. Windows has none, so nothing there is admitted. */
export type ExecutableIdentity =
  | {
      readonly kind: "linux_file"
      readonly path: string
      /** The file and every parent directory are owned by root and writable by nobody else. */
      readonly root_owned: boolean
    }
  | {
      readonly kind: "darwin_signature"
      readonly team_id: string
      readonly bundle_id: string
      /** The code signature was verified against the running process. */
      readonly verified: boolean
    }

export type ProcessNode = {
  readonly pid: number
  /** The process's start identity, so a reused pid is never mistaken for it. */
  readonly started_at: string
  /** Null when the executable cannot be read. */
  readonly executable: ExecutableIdentity | null
  /** Real and effective uid are both 0, read from the process's status, never inferred from an unreadable executable. */
  readonly root: boolean
}

export type TerminalKind = "pty" | "virtual_console" | "serial" | "other"

export type ControllingTerminal = {
  readonly tty: string
  readonly kind: TerminalKind
  readonly foreground_pgid: number
  readonly session_id: number
  /** The session leader, or null when it cannot be read. */
  readonly leader: ProcessNode | null
}

/** Steps 1 to 3: which program holds the terminal. Every answer is non-secret OS state. */
export interface TerminalPorts {
  /** Null where this platform has no definition of executable identity (Windows), so nothing is admitted there. */
  readonly identityPlatform: "linux" | "darwin" | null
  readonly env: Readonly<Record<string, string | undefined>>
  readonly uid: number
  readonly caller: { readonly pid: number; readonly pgid: number }
  /** Null when the process has no controlling terminal. */
  controllingTerminal(): Promise<ControllingTerminal | null>
  /** Whether standard input and standard output are both the controlling terminal. */
  stdioOnTerminal(): Promise<boolean>
  /** The caller and its ancestors up to pid 1, nearest first; "unreadable" when the chain itself cannot be read. */
  walk(): Promise<readonly ProcessNode[] | "unreadable">
  /** Every visible process holding the master side of `terminal`; "unreadable" when they cannot be enumerated. */
  holders(terminal: ControllingTerminal): Promise<readonly ProcessNode[] | "unreadable">
  /**
   * The MainPID the system manager (pid 1, as root) reports for this user's `user@<uid>.service`, or null when it cannot
   * be asked or answers none. Never derived from a process name, command line or cgroup path.
   */
  userManagerPid(): Promise<number | null>
}

/** The terminal itself, for step 4 (the confirmation code) and step 5 (the one display). */
export interface TerminalIo {
  /** Discard input typed before this point, so nothing typed ahead of the code counts. */
  flushInput(): Promise<void>
  write(text: string): void
  /** One line typed with echo off; null when the terminal closed or the person cancelled. Ends on `signal`. */
  readSecretLine(signal: AbortSignal): Promise<string | null>
}

export interface Clock {
  /** Resolves after `ms`, or never once `signal` aborts. */
  after(ms: number, signal: AbortSignal): Promise<void>
}

export interface Random {
  digits(count: number): string
}

export type ConfirmPorts = { readonly io: TerminalIo; readonly clock: Clock; readonly random: Random }
