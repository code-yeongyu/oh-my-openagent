// The watcher's boxes port on InstaBox through the unibox SDK (#15542). Each box keeps a blob-less clone of the public
// repository at /data/w/repo (from its snapshot) and runs one part of one head at a time in a fresh worktree, detached
// with nohup so a watcher restart never interrupts it. No credential ever enters a box.
import type { PartResult } from "./queue.ts"
import type { RunProgress, RunTarget } from "./watcher.ts"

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
  readonly boxes: {
    claim(name: string, options: Record<string, unknown>): Promise<UniboxBox>
    get(name: string): Promise<{ delete(): Promise<unknown> }>
  }
}

export interface InstaboxOptions {
  readonly ub: UniboxClient
  readonly snapshot: string
  readonly runnerScript: string
  readonly leaseSeconds: number
  readonly now: () => number
  // A claim that has to create its box is a paid start (waking a paused box is free).
  readonly onPaidStart: (name: string) => void
}

const root = "/data/pm"
const node24 = "/data/tools/node24"
// A box image may ship bun in /usr/local/bin, which the omo runtime wrapper probes by path, so its "bun absent" tests
// could never pass there; it is moved out. An image with bun only in the box user's ~/.bun/bin gets a copy instead.
// GitHub's runner keeps bun in ~/.bun/bin; the box keeps it in its own tools directory too.
const bunDir = "/data/tools/bun"
const shaPattern = /^[0-9a-f]{40}$/

function runKey(target: RunTarget): string {
  if (!shaPattern.test(target.sha)) throw new Error(`not a commit sha: ${target.sha}`)
  if (!Number.isInteger(target.part) || target.part < 1 || target.part > target.parts)
    throw new Error(`bad part ${target.part}`)
  return `${target.sha}-p${target.part}`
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
  if [ -e /usr/local/bin/$tool ] || [ -L /usr/local/bin/$tool ]; then sudo -n mv /usr/local/bin/$tool ${bunDir}/$tool
  elif [ ! -x ${bunDir}/$tool ] && src="$(command -v $tool)"; then cp -L "$src" ${bunDir}/$tool; fi
done
${bunDir}/bun --version >/dev/null && [ ! -e /usr/local/bin/bun ]`

const startScript = (
  target: RunTarget,
  key: string,
) => `set -e; umask 022; sha=${target.sha}; wt=${root}/w/$sha; out=${root}/out/${key}
cd /data/w/repo
git worktree list --porcelain | sed -n 's#^worktree \\(${root}/w/.*\\)$#\\1#p' | xargs -r -n1 git worktree remove --force
# A part whose run was lost leaves its worktree registered; the prune after the delete unregisters it, so the same
# head can be checked out again here.
rm -rf ${root}/w/* ${root}/out/* /data/tmp/pm.*; git worktree prune
git cat-file -e $sha^{commit} 2>/dev/null || git fetch -q origin $sha
# The snapshot's origin/dev is as old as the snapshot; guards that diff against merge-base HEAD origin/dev need it current.
git fetch -q origin +refs/heads/dev:refs/remotes/origin/dev
git worktree add -q --detach $wt $sha
cd $wt; mkdir -p $out
runner=script/postmerge/linux-suite.sh; [ -f $runner ] || runner=${root}/linux-suite.sh
nohup setsid env PATH=${node24}/bin:${bunDir}:$PATH BUN_INSTALL_CACHE_DIR=/data/cache/bun POSTMERGE_SCRATCH_ROOT=/data/tmp \\
  bash $runner $out ${target.part}/${target.parts} > $out.nohup 2>&1 < /dev/null &
echo "started $(git rev-parse HEAD)"`

const runnerPids = (key: string) => `pgrep -f '[l]inux-suite.sh ${root}/out/${key} '`

const summaryScript = (key: string) => `cd ${root}/out/${key}
echo '## Box'; echo; sed 's/^/    /' logs/box_environment.log; echo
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

const errorKind = (error: unknown): unknown =>
  typeof error === "object" && error !== null && "kind" in error ? error.kind : undefined
const isSuspended = (error: unknown): boolean => errorKind(error) === "wrong_state"
// A box that stays unreachable this long has lost its run; the part is queued again. The box is kept: the next claim
// resumes it, because creating a box spends the account's daily start quota and resuming one does not.
const unreachableLostMs = 10 * 60_000

export function createInstaboxBoxes(options: InstaboxOptions) {
  const claims = new Map<string, { readonly box: UniboxBox; readonly at: number }>()
  const unreachableSince = new Map<string, number>()
  const renewAfterMs = (options.leaseSeconds * 1000) / 3

  async function claim(name: string): Promise<UniboxBox> {
    const held = claims.get(name)
    if (held && options.now() - held.at < renewAfterMs) return held.box
    const existed = await options.ub.boxes.get(name).then(
      () => true,
      (error: unknown) => {
        if (typeof error === "object" && error !== null && "kind" in error && error.kind === "not_found") return false
        throw error
      },
    )
    const box = await options.ub.boxes.claim(name, {
      image: { snapshot: options.snapshot },
      cpu: 8,
      memoryGiB: 16,
      onRelease: "pause",
      leaseSeconds: options.leaseSeconds,
    })
    claims.set(name, { box, at: options.now() })
    if (!existed) options.onPaidStart(name)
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

  async function readSteps(name: string, key: string): Promise<string> {
    return run(name, `cat ${root}/out/${key}/steps 2>/dev/null || true`)
  }

  async function cleanup(name: string, target: RunTarget, key: string) {
    await run(
      name,
      `cd /data/w/repo && git worktree remove --force ${root}/w/${target.sha} 2>/dev/null; git worktree prune; rm -rf ${root}/out/${key} ${root}/out/${key}.nohup /data/tmp/pm.*; true`,
    )
  }

  return {
    async start(name: string, target: RunTarget) {
      const key = runKey(target)
      await run(name, prepareScript, 580)
      await (await claim(name)).files.write(`${root}/linux-suite.sh`, options.runnerScript)
      const started = await run(name, startScript(target, key), 580)
      if (!started.includes(`started ${target.sha}`))
        throw new Error(`${name}: the worktree is not at ${target.sha}: ${started}`)
    },
    async poll(name: string, target: RunTarget): Promise<RunProgress> {
      const key = runKey(target)
      try {
        if (parseSteps(await readSteps(name, key)).done) return { kind: "done" }
        const alive = await exec(name, runnerPids(key), 60)
        unreachableSince.delete(name)
        return alive.exitCode === 0 ? { kind: "running" } : { kind: "lost" }
      } catch (error) {
        if (errorKind(error) !== "unreachable") throw error
        const since = unreachableSince.get(name) ?? options.now()
        unreachableSince.set(name, since)
        if (options.now() - since < unreachableLostMs) throw error
        unreachableSince.delete(name)
        claims.delete(name)
        return { kind: "lost" }
      }
    },
    async collect(name: string, target: RunTarget): Promise<PartResult> {
      const key = runKey(target)
      const steps = parseSteps(await readSteps(name, key))
      const summary = await run(name, summaryScript(key))
      await cleanup(name, target, key)
      return { failedSteps: steps.failed, stepCount: steps.count, summary: summary.slice(0, 120_000) }
    },
    async stop(name: string, target: RunTarget) {
      const key = runKey(target)
      await run(
        name,
        `for pid in $(${runnerPids(key)}); do kill -TERM -- -"$pid" 2>/dev/null || kill -TERM "$pid"; done; true`,
      )
      await cleanup(name, target, key)
    },
    async idle(name: string) {
      const box = await claim(name)
      claims.delete(name)
      await box.release()
    },
  }
}
