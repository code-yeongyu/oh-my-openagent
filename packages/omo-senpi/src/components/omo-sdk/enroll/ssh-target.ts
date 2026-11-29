import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { shellWord } from "./remote"
import { type EnrollTarget, TargetError, type TargetExecOptions, type TargetExecResult } from "./target"

export type SshDestination = {
  readonly host: string
  readonly user?: string
  readonly port?: number
  readonly identityFile?: string
  /** The target's host key, `<type> <base64>`; checked instead of the caller's known hosts when given. */
  readonly hostKey?: string
}

// A destination word is passed to ssh after `--`, but a value that starts with "-", or holds whitespace, a control
// character or "@" in the wrong place, never reaches it.
const SAFE_WORD = /^[A-Za-z0-9._:[\]%-]+$/
const SAFE_USER = /^[A-Za-z0-9._-]+$/
const HOST_KEY =
  /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521)|sk-ssh-ed25519@openssh\.com) [A-Za-z0-9+/]+={0,2}$/

export type SshDestinationProblem = "invalid_host" | "invalid_user" | "invalid_port" | "invalid_host_key"

function sshDestinationProblem(ssh: SshDestination): SshDestinationProblem | undefined {
  const { host, user, port, hostKey } = ssh
  if (host.startsWith("-") || !SAFE_WORD.test(host)) return "invalid_host"
  if (user !== undefined && (user.startsWith("-") || !SAFE_USER.test(user))) return "invalid_user"
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) return "invalid_port"
  if (hostKey !== undefined && !HOST_KEY.test(hostKey.trim())) return "invalid_host_key"
  return undefined
}

/** How ssh itself ended, read from its own exit and its own diagnostics, never from the remote program's output. */
const sshFailure = (code: number | null, stderr: string): TargetError | undefined => {
  if (code !== 255) return undefined
  if (
    /Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED|No [A-Z0-9-]+ host key is known/.test(stderr)
  )
    return new TargetError("auth", "host_unverified")
  if (/Permission denied|Too many authentication failures/.test(stderr)) return new TargetError("auth", "auth_failed")
  return new TargetError("unreachable", "ssh_unreachable")
}

const DEFAULT_TIMEOUT_SECONDS = 60

/**
 * An ssh host as an enroll target, over the OpenSSH client with an argument array: key or agent authentication only
 * (BatchMode), the host key checked strictly against the caller's known hosts, or against `hostKey` alone in a
 * one-line known-hosts file, and never an option that disables or auto-accepts a host key.
 */
export function sshTarget(ssh: SshDestination): EnrollTarget {
  const problem = sshDestinationProblem(ssh)
  if (problem !== undefined) throw new TypeError(`sshTarget: ${problem}`)
  const knownLine = () =>
    `${ssh.port === undefined || ssh.port === 22 ? ssh.host : `[${ssh.host}]:${ssh.port}`} ${ssh.hostKey?.trim()}\n`
  const exec = async (command: string, options: TargetExecOptions = {}): Promise<TargetExecResult> => {
    const dir = ssh.hostKey === undefined ? undefined : await mkdtemp(join(tmpdir(), "omo-enroll-known-"))
    try {
      if (dir !== undefined) await writeFile(join(dir, "known_hosts"), knownLine(), { mode: 0o600 })
      const timeout = AbortSignal.timeout((options.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS) * 1000)
      const child = Bun.spawn(
        [
          "ssh",
          "-T",
          "-o",
          "BatchMode=yes",
          "-o",
          "StrictHostKeyChecking=yes",
          "-o",
          "ConnectTimeout=20",
          ...(dir === undefined
            ? []
            : ["-o", `UserKnownHostsFile=${join(dir, "known_hosts")}`, "-o", "GlobalKnownHostsFile=/dev/null"]),
          ...(ssh.port === undefined ? [] : ["-p", String(ssh.port)]),
          ...(ssh.identityFile === undefined ? [] : ["-i", ssh.identityFile, "-o", "IdentitiesOnly=yes"]),
          ...(ssh.user === undefined ? [] : ["-l", ssh.user]),
          "--",
          ssh.host,
          command,
        ],
        { stdin: "pipe", stdout: "pipe", stderr: "pipe", signal: timeout },
      )
      if (options.stdin !== undefined) child.stdin.write(options.stdin)
      child.stdin.end()
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ])
      if (timeout.aborted) return { exitCode: undefined, stdout, timedOut: true }
      const failure = sshFailure(code, stderr)
      if (failure !== undefined) throw failure
      return { exitCode: code, stdout, timedOut: false }
    } finally {
      if (dir !== undefined) await rm(dir, { recursive: true, force: true })
    }
  }
  return {
    name: ssh.host,
    exec,
    spawn: async (command) => {
      await exec(`nohup sh -c ${shellWord(command)} </dev/null >/dev/null 2>&1 &`)
    },
  }
}
