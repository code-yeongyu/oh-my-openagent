import { scenarioRuns } from "../fakes/setup"

// #16192: the application-topic rows, run against device-service-core's conformance owner (fakes/device-service.ts).
export const runs = scenarioRuns(["deviceService.topics.send", "deviceService.topics.subscribe"])
