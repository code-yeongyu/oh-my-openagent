import { judgeT3, parseT3Evidence } from './t3-session-judge.ts'

const root = new URL('../../../..', import.meta.url).pathname.replace(/\/$/, '')
const negative = Bun.argv.slice(2).find((arg) => arg.startsWith('--negative='))?.split('=')[1]
const proc = Bun.spawn(["cargo", "test", "--offline", "--locked", "-j2", "-p", "omo-computer-session", "t3_content_free_evidence_bridge", "--", "--nocapture"], {
  cwd: root,
  stdout: 'pipe',
  stderr: 'pipe',
})
const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
const status = await proc.exited
if (status !== 0) throw new Error(`Rust bridge failed (${status})\n${stderr}`)
const line = stdout.split('\n').find((value) => value.startsWith('T3_EVIDENCE='))
if (negative === 'missing-marker') throw new Error('Rust bridge emitted no T3_EVIDENCE line')
if (!line) throw new Error('Rust bridge emitted no T3_EVIDENCE line')
const evidence = JSON.parse(line.slice('T3_EVIDENCE='.length)) as Record<string, unknown>
const events = Array.isArray(evidence.events) ? [...evidence.events] as Record<string, unknown>[] : []
if (negative === 'missing-end') evidence.events = events.filter((event) => event.kind !== 'lease_end')
if (negative === 'missing-marker') throw new Error('negative control missing-marker: Rust evidence marker was intentionally withheld')
if (negative === 'malformed') evidence.extra = 'rejected'
if (negative === 'duplicate-end') {
  const end = events.find((event) => event.kind === 'lease_end')
  if (end) evidence.events = [...events, { ...end }]
}
const parsed = parseT3Evidence(evidence)
const verdict = judgeT3(evidence)
if (negative) {
  if (verdict.ok) throw new Error(`negative control ${negative} unexpectedly passed`)
  console.log(`NEGATIVE_CONTROL=${negative} rejected: ${verdict.problems.join('; ')}`)
} else {
  if (!parsed || !verdict.ok) throw new Error(`bridge judge failed: ${verdict.ok ? 'schema' : verdict.problems.join('; ')}`)
  console.log('T3_BRIDGE_PASS')
}
