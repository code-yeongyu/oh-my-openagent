import { createOmoSenpiComponents } from "./component-list"
import { composeOmoSenpiExtension } from "./compose"
import { loadSenpiOmoConfig } from "../components/config-resolution"
import type { OmoSenpiComponent } from "./types"

const lazyTaskComponent: OmoSenpiComponent = {
  name: "task",
  async register(pi, ctx) {
    const taskModule = await import("#omo-task-runtime")
    // The task bundle carries its own copy of the config schemas, which cost about 14 ms to build on the first load.
    // This bundle has built them by now (config-startup), so the task component reads the config through its loader.
    await taskModule.createTaskComponent({ loadConfig: loadSenpiOmoConfig }).register(pi, ctx)
  },
}

export const omoSenpiComponents = createOmoSenpiComponents(lazyTaskComponent)

export default composeOmoSenpiExtension(omoSenpiComponents)
export { composeOmoSenpiExtension }
export type { ComponentContext, ComponentLogger, OmoSenpiComponent, SenpiExtensionAPI } from "./types"
