// Eval-kernel `computer` global. Each helper is one ordinary `tool.computer({action:"call", chain})` call and
// resolves to `{ value, report, auditIds }`; there is no code cell behind it.
;(() => {
  const HELPERS = __HELPERS__

  const unwrap = (result) => {
    const details = result.details ?? {}
    if (result.hasError) {
      const error = new Error(details.message ?? result.text ?? "computer call failed")
      error.code = details.code
      error.data = details.data ?? null
      error.report = details.report ?? null
      throw error
    }
    return details
  }

  const call = async (chain) => unwrap(await globalThis.tool.computer({ action: "call", chain }))

  const attach = (root, chainOf) => {
    for (const name of HELPERS) {
      const path = name.split(".")
      let node = root
      for (const part of path.slice(0, -1)) node = node[part] ??= {}
      node[path[path.length - 1]] = (params = {}) => call(chainOf(name, params))
    }
    return root
  }

  const windowHandle = (query) => {
    const handle = attach({}, (method, params) => [
      { method: "windows", args: [query] },
      { method, args: [params] },
    ])
    for (const [short, helper] of Object.entries(handle.window ?? {})) handle[short] ??= helper
    return handle
  }

  const computer = attach(
    Object.assign(Object.create(null), { window: (query = {}) => windowHandle(query) }),
    (method, params) => [{ method, args: [params] }],
  )
  computer.close = async () => unwrap(await globalThis.tool.computer({ action: "close" }))
  globalThis.computer = computer
})()
