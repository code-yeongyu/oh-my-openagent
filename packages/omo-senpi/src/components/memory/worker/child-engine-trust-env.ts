import { adoptedEngineTrust, buildTrustLaunchEnvironment } from "@code-yeongyu/senpi/engine-trust"

// The engine removes its trust marker from process.env once it adopts a generation. Without it the child imports
// trust again and writes ~/.omo/engine-trust, which the sandbox refuses (#17681). Nothing may be merged after this.
export function withAdoptedEngineTrust(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const marker = adoptedEngineTrust()
  return marker === undefined
    ? env
    : buildTrustLaunchEnvironment(env, { marker, hop: false, platform: process.platform })
}
