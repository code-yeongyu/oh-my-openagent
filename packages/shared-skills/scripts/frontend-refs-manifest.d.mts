export type MaterializeSource = { upstream: string; source: string }
export type MaterializeMap = Record<string, MaterializeSource>

export const sharedSkillsRoot: string
export const frontendSkillRoot: string
export const upstreamsRoot: string
export const designOriginals: readonly string[]
export const brandStems: readonly string[]
export const tasteSkillFiles: Record<string, string>

export function thirdPartyMaterializeMap(): MaterializeMap
export function thirdPartyRelativePaths(): string[]
export function designpowersThirdPartyRelativePaths(): string[]
export function keptDesignRelativePaths(): string[]
