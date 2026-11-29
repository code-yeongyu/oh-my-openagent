export type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json }
export type JsonMap = { readonly [key: string]: Json }

const parse: (text: string) => Json = JSON.parse

export function parseJson(text: string): Json | undefined {
  try {
    return parse(text)
  } catch (error) {
    if (error instanceof SyntaxError) return undefined
    throw error
  }
}

function isList(value: Json | undefined): value is readonly Json[] {
  return Array.isArray(value)
}

export function asMap(value: Json | undefined): JsonMap | undefined {
  if (typeof value !== "object" || value === null || isList(value)) return undefined
  return value
}

export function asList(value: Json | undefined): readonly Json[] | undefined {
  return isList(value) ? value : undefined
}

export function asText(value: Json | undefined): string | undefined {
  return typeof value === "string" ? value : undefined
}

export function asNumber(value: Json | undefined): number | undefined {
  return typeof value === "number" ? value : undefined
}

export function asInt(value: Json | undefined): number | undefined {
  return typeof value === "number" && Number.isInteger(value) ? value : undefined
}

export function mapsOf(value: Json | undefined): readonly JsonMap[] {
  const maps: JsonMap[] = []
  for (const item of asList(value) ?? []) {
    const map = asMap(item)
    if (map !== undefined) maps.push(map)
  }
  return maps
}

export function unwrapJsonText(value: Json | undefined): Json | undefined {
  return typeof value === "string" ? parseJson(value) : value
}
