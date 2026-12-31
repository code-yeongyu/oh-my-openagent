import { BUILT_ENGINE, buildEngine } from "./real-engine.ts"

export default function setup() {
  process.env[BUILT_ENGINE] = buildEngine()
}
