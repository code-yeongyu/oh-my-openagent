// The thread refusal and guidance templates ship in the thread client sidecar, and production loads them before a call
// (#15812); tests render them synchronously, so each test process installs the one table here. The root bunfig.toml
// preload (test-setup.ts) imports this file for repo-root runs; packages/omo-senpi/bunfig.toml lists it for package runs.
import { installRefusalTexts } from "../src/components/thread/refusal-texts"
import { REFUSAL_TEXTS } from "../src/components/thread/refusal-texts-table"

installRefusalTexts(REFUSAL_TEXTS)
