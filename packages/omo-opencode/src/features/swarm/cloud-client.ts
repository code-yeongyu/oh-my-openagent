import type { SwarmConfig } from "../../config/schema/swarm"

/**
 * Optional Capy cloud backend. The desktop app is a thin client over
 * endpoints shaped /orgs/:orgId/captains/:jamId/goals; cloud mode
 * speaks the same surface with the user's own credentials. Local
 * mode (the default) never touches the network. Credentials resolve
 * from config first, then CAPY_API_KEY / CAPY_ORG_ID / CAPY_CAPTAIN_ID.
 */
export type CloudSettings = {
  readonly enabled: boolean
  readonly baseUrl: string | null
  readonly apiKey: string | null
  readonly orgId: string | null
  readonly captainId: string | null
  readonly configured: boolean
}

export function resolveCloudSettings(config: SwarmConfig | undefined): CloudSettings {
  const baseUrl = config?.cloud_base_url ?? process.env["CAPY_API_BASE_URL"] ?? null
  const apiKey = config?.cloud_api_key ?? process.env["CAPY_API_KEY"] ?? null
  const orgId = config?.cloud_org_id ?? process.env["CAPY_ORG_ID"] ?? null
  const captainId = config?.cloud_captain_id ?? process.env["CAPY_CAPTAIN_ID"] ?? null
  const enabled = config?.cloud_enabled ?? false
  return {
    enabled,
    baseUrl,
    apiKey,
    orgId,
    captainId,
    configured: Boolean(enabled && baseUrl && apiKey && orgId && captainId),
  }
}

export class CapyCloudClient {
  readonly settings: CloudSettings

  constructor(settings: CloudSettings) {
    this.settings = settings
  }

  private goalsUrl(suffix = ""): string {
    const { baseUrl, orgId, captainId } = this.settings
    if (!baseUrl || !orgId || !captainId) {
      throw new Error("cloud mode is not configured: set swarm cloud_base_url/cloud_org_id/cloud_captain_id and CAPY_API_KEY")
    }
    return `${baseUrl.replace(/\/$/, "")}/orgs/${encodeURIComponent(orgId)}/captains/${encodeURIComponent(captainId)}/goals${suffix}`
  }

  private async request(path: string, init?: RequestInit): Promise<unknown> {
    const response = await fetch(path, {
      ...init,
      headers: {
        authorization: `Bearer ${this.settings.apiKey ?? ""}`,
        "content-type": "application/json",
        ...(init?.headers ?? {}),
      },
    })
    if (!response.ok) {
      throw new Error(`capy cloud ${init?.method ?? "GET"} ${path} failed: HTTP ${response.status}`)
    }
    return response.json()
  }

  async createGoal(payload: Readonly<Record<string, unknown>>): Promise<unknown> {
    return this.request(this.goalsUrl(), { method: "POST", body: JSON.stringify(payload) })
  }

  async listGoals(): Promise<unknown> {
    return this.request(this.goalsUrl())
  }

  async getGoal(goalId: string): Promise<unknown> {
    return this.request(this.goalsUrl(`/${encodeURIComponent(goalId)}`))
  }
}
