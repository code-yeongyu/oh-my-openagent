import { isPlainRecord } from "@oh-my-opencode/utils"
import { tool } from "@opencode-ai/plugin"
import type { ToolDefinition } from "@opencode-ai/plugin"

type ToolArgSchema = ToolDefinition["args"][string]

function stripRootJsonSchemaFields(jsonSchema: Record<string, unknown>): Record<string, unknown> {
  const { $schema: _schema, ...rest } = jsonSchema
  return rest
}

function withJsonSchemaOverride(schema: ToolArgSchema): ToolArgSchema {
  if (schema._zod.toJSONSchema) return schema

  // Zod skips parent traversal for overrides but still resolves parents during finalization.
  // A clone with an explicit definition has no parent. Serialize the original with its metadata.
  const normalized = tool.schema.clone(schema, schema._zod.def)
  normalized._zod.toJSONSchema = () => stripRootJsonSchemaFields(tool.schema.toJSONSchema(schema))
  return normalized
}

export function normalizeToolArgSchemas<TDefinition extends Pick<ToolDefinition, "args">>(
  toolDefinition: TDefinition,
): TDefinition {
  toolDefinition.args = Object.fromEntries(
    Object.entries(toolDefinition.args).map(([name, schema]) => [name, withJsonSchemaOverride(schema)]),
  )

  return toolDefinition
}

const UNSUPPORTED_SCHEMA_KEYWORDS = new Set(["contentEncoding", "contentMediaType"])

function normalizeJsonSchemaRef(value: string): string {
  if (value.startsWith("#") || value.includes(":") || value.startsWith("/")) {
    return value
  }

  return `#/$defs/${value}`
}

export function sanitizeJsonSchema(value: unknown, depth = 0, isPropertyName = false): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeJsonSchema(item, depth + 1, false))
  }

  if (!isPlainRecord(value)) {
    return value
  }

  const sanitized: Record<string, unknown> = {}

  for (const [key, nestedValue] of Object.entries(value)) {
    if (!isPropertyName && UNSUPPORTED_SCHEMA_KEYWORDS.has(key)) {
      continue
    }

    if (depth === 0 && key === "$schema") {
      continue
    }

    if (!isPropertyName && key === "$ref" && typeof nestedValue === "string") {
      sanitized[key] = normalizeJsonSchemaRef(nestedValue)
      continue
    }

    const childIsPropertyName = key === "properties" && !isPropertyName
    sanitized[key] = sanitizeJsonSchema(nestedValue, depth + 1, childIsPropertyName)
  }

  return sanitized
}
