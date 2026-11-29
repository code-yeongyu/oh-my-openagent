// The watcher's boxes port on InstaBox through the unibox SDK (#15542). Each box keeps a blob-less clone of the public
// repository at /data/w/repo (from its snapshot) and runs one head at a time in a fresh worktree, detached with nohup so
// a watcher restart never interrupts it. No credential ever enters a box.
import type { RunProgress, RunReport } from "./watcher.ts"

interface ExecResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

export interface UniboxBox {
  exec(command: string, options: { readonly timeoutSeconds: number }): Promise<ExecResult>
  resume(): Promise<void>
  readonly files: { write(path: string, content: string): Promise<unknown> }
  release(): Promise<void>
}

export interface UniboxClient {
  readonly boxes: { claim(name: string, options: Record<string, unknown>): Promise<UniboxBox> }
}

export interface InstaboxOptions {
  readonly ub: UniboxClient
  readonly snapshot: string
  readonly runnerScript: string
  readonly leaseSeconds: number
  readonly now: () => number
}

const root = "/data/pm"
const node24 = "/data/tools/node24"
// The box image ships bun in /usr/local/bin, which the omo runtime wrapper probes by path, so its "bun absent" tests
// could never pass there. GitHub's runner keeps bun in ~/.bun/bin; the box keeps it in its own tools directory too.
const bunDir = "/data/tools/bun"
const shaPattern = /^[0-9a-f]{40}$/

function checkedSha(sha: string): string {
  if (!shaPattern.test(sha)) throw new Error(`not a commit sha: ${sha}`)
  return sha
}

const prepareScript = `set -e; umask 022; mkdir -p /data/tools ${root}/w ${root}/out /data/cache/bun /data/tmp
if [ ! -x ${node24}/bin/node ]; then
  cd /data/tmp; base=https://nodejs.org/dist/latest-v24.x
  sums="$(curl -fsSL $base/SHASUMS256.txt)"; f="$(printf '%s\\n' "$sums" | awk '/linux-x64.tar.xz$/{print $2}')"
  curl -fsSLO "$base/$f"; printf '%s\\n' "$sums" | grep " $f\\$" | sha256sum -c -
  rm -rf ${node24}; mkdir -p ${node24}; tar -xJf "$f" -C ${node24} --strip-components=1; rm -f "$f"
fi
mkdir -p ${bunDir}
for tool in bun bunx; do
  if [ -e /usr/local/bin/$tool ] || [ -L /usr/local/bin/$tool ]; then sudo -n mv /usr/local/bin/$tool ${bunDir}/$tool; fi
done
${bunDir}/bun --version >/dev/null && [ ! -e /usr/local/bin/bun ]`

const startScript = (sha: string) => `set -e; umask 022; wt=${root}/w/${sha}; out=${root}/out/${sha}
cd /data/w/repo
git worktree list --porcelain | awk '/^worktree \\${root}\\/w\\//{print $2}' | xargs -r -n1 git worktree remove --force
git worktree prune; rm -rf ${root}/w/* ${root}/out/* /data/tmp/pm.*
git cat-file -e ${sha}^{commit} 2>/dev/null || git fetch -q origin ${sha}
git worktree add -q --detach $wt ${sha}
cd $wt; mkdir -p $out
runner=script/postmerge/linux-suite.sh; [ -f $runner ] || runner=${root}/linux-suite.sh
nohup setsid env PATH=${node24}/bin:${bunDir}:$PATH BUN_INSTALL_CACHE_DIR=/data/cache/bun POSTMERGE_SCRATCH_ROOT=/data/tmp \\
  bash $runner $out > $out.nohup 2>&1 < /dev/null &
echo "started $(git rev-parse HEAD)"`

const runnerPids = (sha: string) => `pgrep -f '[l]inux-suite.sh ${root}/out/${sha}$'`

const summaryScript = (sha: string) => `cd ${root}/out/${sha}
echo '## Steps'; echo; sed 's/^/    /' steps; echo
grep -vE ' rc=0 | soft$|^DONE' steps | sed -E 's/ rc=[0-9]+ secs=[0-9]+$//' | while IFS= read -r label; do
  log="logs/$(printf '%s' "$label" | tr -c 'A-Za-z0-9._-' '_').log"
  echo "## $label"; echo
  grep -E '^\\(fail\\)|^error:|^ *(×|✗) ' "$log" | head -40 | sed 's/^/    /'; echo
  echo '    ...'; tail -n 60 "$log" | sed 's/^/    /'; echo
done`

export function parseSteps(steps: string): {
  readonly done: boolean
  readonly failed: readonly string[]
  readonly count: number
} {
  const lines = steps.split("\n").filter((line) => line.length > 0)
  const stepLines = lines.filter((line) => !line.startsWith("DONE "))
  const failed = stepLines
    .map((line) => /^(.*) rc=(\d+) secs=\d+( soft)?$/.exec(line))
    .filter((match) => match !== null && match[2] !== "0" && match[3] === undefined)
    .map((match) => match?.[1] ?? "")
  return { done: lines.some((line) => line.startsWith("DONE ")), failed, count: stepLines.length }
}

const isSuspended = (error: unknown): boolean =>
  typeof error === "object" && error !== null && "kind" in error && error.kind === "wrong_state"

export function createInstaboxBoxes(options: InstaboxOptions) {
  const claims = new Map<string, { readonly box: UniboxBox; readonly at: number }>()
  const renewAfterMs = (options.leaseSeconds * 1000) / 3

  async function claim(name: string): Promise<UniboxBox> {
    const held = claims.get(name)
    if (held && options.now() - held.at < renewAfterMs) return held.box
    const box = await options.ub.boxes.claim(name, {
      image: { snapshot: options.snapshot },
      cpu: 8,
      memoryGiB: 16,
      onRelease: "pause",
      leaseSeconds: options.leaseSeconds,
    })
    claims.set(name, { box, at: options.now() })
    return box
  }

  // Anyone else's sweep or an idle timer may pause a box mid-run; pause keeps its memory, so the run goes on once the
  // box is resumed. A suspended box answers with a wrong_state error: claim it afresh, resume it and try once more.
  async function exec(name: string, command: string, timeoutSeconds: number): Promise<ExecResult> {
    try {
      return await (await claim(name)).exec(command, { timeoutSeconds })
    } catch (error) {
      if (!isSuspended(error)) throw error
      claims.delete(name)
      const box = await claim(name)
      await box.resume()
      return box.exec(command, { timeoutSeconds })
    }
  }

  async function run(name: string, command: string, timeoutSeconds = 120): Promise<string> {
    const result = await exec(name, command, timeoutSeconds)
    if (result.exitCode !== 0) throw new Error(`${name}: exit ${result.exitCode}: ${result.stderr.slice(-400)}`)
    return result.stdout
  }

  async function readSteps(name: string, sha: string): Promise<string> {
    return run(name, `cat ${root}/out/${checkedSha(sha)}/steps 2>/dev/null || true`)
  }

  async function cleanup(name: string, sha: string) {
    await run(
      name,
      `cd /data/w/repo && git worktree remove --force ${root}/w/${checkedSha(sha)} 2>/dev/null; git worktree prune; rm -rf ${root}/out/${sha} ${root}/out/${sha}.nohup /data/tmp/pm.*; true`,
    )
  }

  return {
    async start(name: string, sha: string) {
      await run(name, prepareScript, 580)
      await (await claim(name)).files.write(`${root}/linux-suite.sh`, options.runnerScript)
      const started = await run(name, startScript(checkedSha(sha)), 580)
      if (!started.includes(`started ${sha}`)) throw new Error(`${name}: the worktree is not at ${sha}: ${started}`)
    },
    async poll(name: string, sha: string): Promise<RunProgress> {
      if (parseSteps(await readSteps(name, sha)).done) return { kind: "done" }
      const alive = await exec(name, runnerPids(checkedSha(sha)), 60)
      return alive.exitCode === 0 ? { kind: "running" } : { kind: "lost" }
    },
    async collect(name: string, sha: string): Promise<RunReport> {
      const steps = parseSteps(await readSteps(name, sha))
      const summary = await run(name, summaryScript(checkedSha(sha)))
      await cleanup(name, sha)
      return { failedSteps: steps.failed, stepCount: steps.count, summary: summary.slice(0, 400_000) }
    },
    async stop(name: string, sha: string) {
      await run(
        name,
        `for pid in $(${runnerPids(checkedSha(sha))}); do kill -TERM -- -"$pid" 2>/dev/null || kill -TERM "$pid"; done; true`,
      )
      await cleanup(name, sha)
    },
    async idle(name: string) {
      const held = claims.get(name)
      claims.delete(name)
      if (held) await held.box.release()
    },
  }
}
