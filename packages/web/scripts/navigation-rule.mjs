// Next's relative location rule is not yet native in Bun 1.5.
const property = (node) =>
  node.type === "MemberExpression"
    ? node.computed
      ? node.property.value
      : node.property.name
    : undefined
function variable(source, node) {
  for (let scope = source.getScope(node); scope; scope = scope.upper) {
    const binding = scope.set.get(node.name)
    if (binding) return binding
  }
}
function prefix(source, node, seen = new Set()) {
  if (!node || seen.has(node)) return null
  seen.add(node)
  if (node.type === "Literal" && typeof node.value === "string") return node.value
  if (node.type === "TemplateLiteral") return node.quasis[0].value.raw
  if (node.type === "BinaryExpression" && node.operator === "+")
    return prefix(source, node.left, seen)
  if (node.type !== "Identifier") return null
  const binding = variable(source, node)
  const write = binding?.references.findLast(
    (ref) => ref.isWrite() && ref.writeExpr && ref.identifier.range[0] < node.range[0],
  )
  return prefix(source, write?.writeExpr ?? binding?.defs.at(-1)?.node.init, seen)
}
function create(context) {
  function check(node, receiver, value) {
    const root = property(receiver) === "location" ? receiver.object : receiver
    const names = root === receiver ? ["location"] : ["window", "document", "self", "globalThis"]
    if (
      root.type !== "Identifier" ||
      !names.includes(root.name) ||
      variable(context.sourceCode, root)?.defs.length
    )
      return
    const start = prefix(context.sourceCode, value)
    if (start !== null && !/^(?:[a-z][\d+.a-z-]*:|\/\/)/i.test(start))
      context.report({ node, message: "Use redirect() or router.push() for internal navigation." })
  }
  return {
    CallExpression(node) {
      if (property(node.callee) === "assign") check(node, node.callee.object, node.arguments[0])
    },
    AssignmentExpression(node) {
      if (property(node.left) === "href" && node.operator === "=")
        check(node, node.left.object, node.right)
    },
  }
}
const plugin = {
  meta: { name: "web" },
  rules: {
    "no-location-assign-relative-destination": { meta: { type: "problem", schema: [] }, create },
  },
}
export default plugin
