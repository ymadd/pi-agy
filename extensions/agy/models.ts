/**
 * Google-provided Antigravity (`agy acp`) models exposed to Pi under the `agy` provider.
 *
 * Leveled models map Pi's thinking level to `<acpPrefix>-<level>` (clamped to the model's supported levels).
 * Fixed models (Orchestrators) map directly to a single ACP model id.
 */
import { agyLevel, type AgyLevel } from "./prompt.ts";

export interface AgyModelSpec {
  id: string;
  name: string;
  acpPrefix?: string;
  acpModelId?: string;
  levels?: readonly AgyLevel[];
  contextWindow: number;
  maxTokens: number;
}

const ALL_LEVELS: readonly AgyLevel[] = ["low", "medium", "high", "xhigh"];
const STANDARD_LEVELS: readonly AgyLevel[] = ["low", "medium", "high"];
const LEVEL_RANK: Record<AgyLevel, number> = { low: 0, medium: 1, high: 2, xhigh: 3 };

export const AGY_GOOGLE_MODELS: readonly AgyModelSpec[] = [
  {
    id: "neon",
    name: "Gemini 4 Neon (agy)",
    acpPrefix: "gemini-4-neon",
    levels: ALL_LEVELS,
    contextWindow: 1_048_576,
    maxTokens: 65_536,
  },
  {
    id: "carbon",
    name: "Gemini 4 Carbon (agy)",
    acpPrefix: "gemini-4-carbon",
    levels: STANDARD_LEVELS,
    contextWindow: 1_048_576,
    maxTokens: 65_536,
  },
  {
    id: "hydrogen",
    name: "Gemini 4 Hydrogen (agy)",
    acpPrefix: "gemini-4-hydrogen",
    levels: ALL_LEVELS,
    contextWindow: 1_048_576,
    maxTokens: 65_536,
  },
  {
    id: "orchestrator-neon",
    name: "Orchestrator Neon (agy)",
    acpModelId: "gemini-pro-orchestrator-neon",
    contextWindow: 1_048_576,
    maxTokens: 65_536,
  },
  {
    id: "orchestrator-carbon",
    name: "Orchestrator Carbon (agy)",
    acpModelId: "gemini-pro-orchestrator",
    contextWindow: 1_048_576,
    maxTokens: 65_536,
  },
  {
    id: "orchestrator-argon",
    name: "Orchestrator Argon (agy)",
    acpModelId: "gemini-pro-orchestrator-argon",
    contextWindow: 1_048_576,
    maxTokens: 65_536,
  },
];

function clampLevel(level: AgyLevel, supported: readonly AgyLevel[]): AgyLevel {
  if (supported.includes(level)) return level;
  const target = LEVEL_RANK[level];
  let best = supported[0];
  for (const s of supported) {
    if (LEVEL_RANK[s] <= target) best = s;
  }
  return best;
}

export function resolveAgyModelId(
  piModelId: string,
  reasoning: string | undefined,
  opts: { defaultLevel: AgyLevel; modelPrefix?: string },
): string {
  const spec = AGY_GOOGLE_MODELS.find((m) => m.id === piModelId);
  if (!spec) return piModelId;
  if (spec.acpModelId) return spec.acpModelId;
  const prefix = spec.id === "neon" && opts.modelPrefix ? opts.modelPrefix : spec.acpPrefix!;
  const desired = agyLevel(reasoning, opts.defaultLevel);
  const level = spec.levels?.length ? clampLevel(desired, spec.levels) : desired;
  return `${prefix}-${level}`;
}

export function buildProviderModels() {
  return AGY_GOOGLE_MODELS.map((m) => {
    const base = {
      id: m.id,
      name: m.name,
      reasoning: !!m.levels?.length,
      input: ["text", "image"] as ("text" | "image")[],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: m.contextWindow,
      maxTokens: m.maxTokens,
    };
    if (!m.levels?.length) return base;
    return {
      ...base,
      thinkingLevelMap: {
        off: null,
        minimal: null,
        low: m.levels.includes("low") ? ("low" as const) : null,
        medium: m.levels.includes("medium") ? ("medium" as const) : null,
        high: m.levels.includes("high") ? ("high" as const) : null,
        xhigh: m.levels.includes("xhigh") ? ("xhigh" as const) : null,
        max: null,
      },
    };
  });
}

export const AGY_JSON_PROVIDER = "agy-api";
export const AGY_JSON_API = "agy-json";

/** Leveled models only, text input only (images cannot be passed to `agy -p`). */
export function buildJsonProviderModels() {
  return buildProviderModels()
    .filter((m) => "thinkingLevelMap" in m)
    .map((m) => ({ ...m, name: m.name.replace("(agy)", "(agy json)"), input: ["text"] as ("text" | "image")[] }));
}
