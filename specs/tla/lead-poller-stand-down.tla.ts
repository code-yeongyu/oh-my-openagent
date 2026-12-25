// #17916. The lead poller reads the team registry at 1 Hz, stands down when its session owns no team, and is kicked awake when
// a tool call created one. One registry read serves every caller that asks while it runs (synchronize), so a tick can
// join a read that started before the team existed. At most two teams. Excludes polling a team's inbox, a session that
// is replaced, and a read that fails.
let teams = 0
let owedKick = false // team_create wrote the team; its tool result has not kicked yet
let kicks = 0
let armed = true
let standby = false
let reading = false
let readTeams = 0
let readKicks = 0
let tick: "none" | "waiting" | "answered" = "none"
let answerTeams = 0
let answerKicks = 0

function startRead() {
  if (reading) return
  reading = true
  readTeams = teams
  readKicks = kicks
}

function startTick() {
  if (tick !== "none") return
  tick = "waiting"
  startRead()
}

export function interval() {
  if (!armed) return
  startTick()
}

// resolveTeamRunId and resolveDefaultTeamRunId read the registry without a tick.
export function toolRead() {
  startRead()
}

export function createTeam() {
  if (teams >= 2 || owedKick) return
  teams++
  owedKick = true
}

export function kick() {
  if (!owedKick) return
  owedKick = false
  kicks++
  if (!standby) return
  standby = false
  armed = true
  startTick()
}

export function finishRead() {
  if (!reading) return
  reading = false
  if (tick !== "waiting") return
  tick = "answered"
  answerTeams = readTeams
  answerKicks = readKicks
}

export function finishTick() {
  if (tick !== "answered") return
  tick = "none"
  standby = answerTeams === 0 && answerKicks === kicks
  armed = !standby
}

export const aCreatedTeamStaysWatched = () => teams === 0 || owedKick || armed || tick !== "none"
export const standingDownStopsTheInterval = () => !(standby && armed)
