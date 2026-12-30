import type { OmoSdk } from "./options"

const PORTS = { credentialStore: { read: async () => null } }
const PERSON = { kind: "person", uid: 0 }

/** Options that carry ports and a principal a public entry must not take, in shapes an own-property check misses. */
export const smuggledOptions = (base: Readonly<Record<string, unknown>>): readonly [string, object][] => [
  ["inherited from the prototype", Object.assign(Object.create({ ports: PORTS, principal: PERSON }), base)],
  [
    "answered by a proxy's get trap",
    new Proxy(
      { ...base },
      { get: (target, key) => (key === "principal" ? PERSON : key === "ports" ? PORTS : Reflect.get(target, key)) },
    ),
  ],
]

/** The principal a root acts as, read from the refusal of a call no matrix line names (it names its principal). */
export async function rootPrincipalKind(root: OmoSdk): Promise<string> {
  const answer = await root.install.sdkRoot()
  const principal = answer.kind === "error" ? answer.error.details?.["principal"] : undefined
  if (typeof principal !== "string") throw new Error(`install.sdkRoot named no principal: ${JSON.stringify(answer)}`)
  return principal
}
