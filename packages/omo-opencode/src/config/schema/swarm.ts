import { z } from "zod"

export const SwarmConfigSchema = z.object({
  /** Enable the Capy-Swarm-parity subsystem (default: false) */
  enabled: z.boolean().default(false),
  /** Base directory override for swarm state. Default: <project>/.omo/swarm */
  base_dir: z.string().nullable().optional(),
  /** Default spend cap in USD for new swarms. Unset means a swarm must propose a cap at creation. */
  default_spend_cap_usd: z.number().positive().optional(),
  /** Default concurrent crew memory cap in GB for new swarms. */
  default_crew_memory_gb: z.number().positive().optional(),
  /** Default allowed-models allowlist for new swarms. */
  default_allowed_models: z.array(z.string()).optional(),
  /** Probe a small slice before launching a full wave on large or untested sweeps (default: true) */
  probe_first: z.boolean().default(true),
  /** Open-issue count above which a pilot probe is forced before the extended tier (default: 20) */
  pilot_threshold_issues: z.number().int().min(1).default(20),
  /** Bounded hold for non-urgent worker completions before the Captain is woken (default: 3000) */
  wake_coalesce_ms: z.number().int().min(0).max(60000).default(3000),
  /** Memory charged per crew worktree ("VM") when a launch does not declare one, in GB (default: 8) */
  crew_vm_memory_gb: z.number().positive().default(8),
  /** Max concurrent crew threads regardless of memory (default: 32) */
  max_concurrent_crews: z.number().int().min(1).max(512).default(32),
  /** Max parallel calls inside one codemode batch (default: 16) */
  codemode_max_parallel: z.number().int().min(1).max(128).default(16),
  /** Use the Capy cloud backend instead of the local store. Requires credentials below or env. Default: local. */
  cloud_enabled: z.boolean().default(false),
  /** Capy API base URL for cloud mode, for example https://api.capy.ai */
  cloud_base_url: z.string().optional(),
  /** Capy API key for cloud mode. Prefer env CAPY_API_KEY over storing it in config. */
  cloud_api_key: z.string().optional(),
  /** Capy organization id for cloud mode. Env override: CAPY_ORG_ID */
  cloud_org_id: z.string().optional(),
  /** Capy captain (jam) id for cloud mode. Env override: CAPY_CAPTAIN_ID */
  cloud_captain_id: z.string().optional(),
})

export type SwarmConfig = z.infer<typeof SwarmConfigSchema>
