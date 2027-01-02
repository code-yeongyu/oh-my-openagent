// Source for the two example programs in fake-mac. Keep the observed times
// independent of the log write time and of how long the process stayed alive.
export const displayGuard = `
if (args[0] === "displays") {
  const path = process.env.MACQA_BORDERS
  if (!process.env.OMO_COMPUTER_PRESENCE_HELPER.endsWith("/qa-presence")) process.exit(2)
  const events = path.slice(0, -8)
  const { target, user } = JSON.parse(fs.readFileSync(events + ".screens"))
  const fault = s.fault
  if (args[1] === "person") {
    console.log("ASK\\t8\\tPress Escape once now on the physical keyboard.")
    if (fault === "no key") {
      console.log("ROW\\tdisplays\\timage\\tNOT RUN\\tno physical key in time")
      process.exit(0)
    }
  }
  const before = { front: "21", key: "21", target, user, spaces: { left: "2", top: "4" }, at: 100 }
  const during = { ...before, front: "11", key: "11", at: 400 }
  const after = { ...before, at: fault === "late" ? 1001 : 600 }
  if (fault === "moved" && target === 101) after.target = user
  if (fault === "front") during.front = "21"
  if (fault === "focus") after.key = "11"
  if (fault === "space") after.spaces = { left: "4", top: "2" }
  const layers = [
    { at: 150, borders: { 101: true, 102: fault !== "missing" } },
    { at: 550, borders: { 101: fault === "left", 102: false } },
  ]
  if (fault !== "unread") fs.writeFileSync(path, layers.map((one) => JSON.stringify(one)).join("\\n") + "\\n")
  for (const id of [11, 11, fault === "stray" ? 12 : 11]) fs.appendFileSync(events, "key " + id + " 0 250 7 1\\n")
  const record = { before, during, after, escape: 500, over: true, escaped: true, returned: true, pid: 7 }
  console.log("ROW\\tdisplays\\timage\\tPASS\\t" + JSON.stringify(record))
  process.exit(0)
}
`

export const series = `
if (args[2].startsWith("series-")) {
  const state = JSON.parse(fs.readFileSync(root + "/state.json"))
  const [, kind, ...prefix] = args[2].split("-")
  const apps = kind === "open"
  const events = apps ? root + "/Applications/" + prefix.join("-") + "/events" : fs.readFileSync(root + "/events-path", "utf8").trim().split("\\n").at(-1)
  const emit = (what, ms, pid = process.pid, id = 11) =>
    fs.appendFileSync(events, [what, id, Date.now() + 10000, ms, pid].join(" ") + "\\n")
  const signal = root + "/post"
  fs.rmSync(signal, { force: true })
  console.log("WORK\\t" + process.pid)
  const event = { keys: "key", text: "key", click: "click", scroll: "scroll", open: "launch" }[kind]
  if (state.fault === "silent") process.exit(0)
  if (apps) { emit("launch", 800, 99); emit("window", 900, 99) }
  else emit(event, 900)
  emit(event, 950)
  for (let i = 0; i < 500 && !fs.existsSync(signal); i++) await Bun.sleep(5)
  const last = state.fault === "late" ? 1500.01 : 1500
  if (apps) emit("window", 1100)
  emit(apps ? "active" : kind === "click" ? "clickUp" : event, last, process.pid, 21)
  if (!apps) emit(event, 990, process.pid, 12)
  if (!apps) emit("key", 5000, 1)
  console.log(JSON.stringify({ calls: 2, escaped: state.fault !== "unconfirmed", held: false }))
  process.exit(0)
}
`
