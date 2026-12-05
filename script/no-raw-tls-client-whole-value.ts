import ts from "@typescript/typescript6"

export const WHOLE_VALUE_ID = "runtime global as a value: Bun"
export const BY_NAME_ID = "runtime global by name: Bun"

const TRANSPARENT = (node: ts.Node): boolean =>
  ts.isParenthesizedExpression(node) ||
  ts.isAsExpression(node) ||
  ts.isNonNullExpression(node) ||
  ts.isSatisfiesExpression(node) ||
  ts.isTypeAssertionExpression(node)

function isNameOrTypePosition(node: ts.Node, parent: ts.Node): boolean {
  if (ts.isShorthandPropertyAssignment(parent)) return false
  if ("name" in parent && parent.name === node) return true
  return (
    ts.isTypeQueryNode(parent) ||
    ts.isQualifiedName(parent) ||
    ts.isTypeReferenceNode(parent) ||
    ts.isImportSpecifier(parent) ||
    ts.isExportSpecifier(parent)
  )
}

// A use that reads a member, tests the type, or binds a tracked local alias keeps the runtime global inside the scan's
// view; every other position hands the whole object on, where a parameter receiving it would look like a plain value.
function isTrackedUse(node: ts.Node): boolean {
  let child = node,
    parent = node.parent
  while (parent && TRANSPARENT(parent)) {
    child = parent
    parent = parent.parent
  }
  if (!parent) return true
  if ((ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) && parent.expression === child)
    return true
  if (ts.isTypeOfExpression(parent)) return true
  if (yieldsOnlyABoolean(parent, child)) return true
  if ((ts.isVariableDeclaration(parent) || ts.isParameter(parent)) && parent.initializer === child) return true
  if (!ts.isBinaryExpression(parent) || parent.operatorToken.kind !== ts.SyntaxKind.EqualsToken) return false
  if (parent.left === child) return true
  return parent.right === child && (ts.isIdentifier(parent.left) || ts.isObjectLiteralExpression(parent.left))
}

const COMPARISONS = new Set([
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
  ts.SyntaxKind.InstanceOfKeyword,
  ts.SyntaxKind.InKeyword,
])

// A negation, a comparison or a branch condition turns the operand into a boolean, which cannot carry the object;
// '||', '&&' and '??' yield the operand itself and stay hits.
function yieldsOnlyABoolean(parent: ts.Node, child: ts.Node): boolean {
  if (ts.isPrefixUnaryExpression(parent)) return parent.operator === ts.SyntaxKind.ExclamationToken
  if (ts.isBinaryExpression(parent)) return COMPARISONS.has(parent.operatorToken.kind)
  if (ts.isConditionalExpression(parent)) return parent.condition === child
  return (
    (ts.isIfStatement(parent) || ts.isWhileStatement(parent) || ts.isDoStatement(parent)) && parent.expression === child
  )
}

// The global object handed to a call beside the runtime's name can yield the runtime global without the name ever
// appearing as a member (a property descriptor, a reflective helper); a call the scan already resolves is followed.
function reachesRuntimeByName(
  node: ts.Node,
  isRuntimeGlobal: (expression: ts.Expression) => boolean,
  isGlobalObject: (expression: ts.Expression) => boolean,
): node is ts.CallExpression | ts.NewExpression {
  if (!(ts.isCallExpression(node) || ts.isNewExpression(node)) || !node.arguments) return false
  const args = node.arguments
  return (
    args.some((arg) => ts.isStringLiteralLike(arg) && arg.text === "Bun") &&
    args.some((arg) => isGlobalObject(arg)) &&
    !isRuntimeGlobal(node)
  )
}

export function runtimeGlobalWholeValues(
  nodes: readonly ts.Node[],
  isRuntimeGlobal: (expression: ts.Expression) => boolean,
  isGlobalObject: (expression: ts.Expression) => boolean,
): { readonly byName: ts.Expression[]; readonly wholeValues: ts.Expression[] } {
  const byName = nodes.filter((node) => reachesRuntimeByName(node, isRuntimeGlobal, isGlobalObject))
  return {
    byName,
    wholeValues: nodes.filter(
      (node): node is ts.Expression =>
        (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
        node.parent !== undefined &&
        !isNameOrTypePosition(node, node.parent) &&
        isRuntimeGlobal(node) &&
        !isTrackedUse(node),
    ),
  }
}
