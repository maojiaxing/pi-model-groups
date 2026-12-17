import {
  VIRTUAL_PROVIDER_API,
  normalizeModelSelector,
  parseModelRef,
  resolveGroupThinkingLevel,
} from "./config.js";
import type {
  GroupConfig,
  ModelCostLike,
  ModelGroupsConfig,
  ModelInputModality,
  ModelLike,
  ModelRegistryLike,
  ProviderModelConfigLike,
  ThinkingLevelMap,
} from "./types.js";

/** Fixed 5-level virtual group thinking scale in Pi: off / low / medium / high / max. */
export const VIRTUAL_GROUP_THINKING_LEVEL_MAP: ThinkingLevelMap = {
  minimal: null,
  xhigh: null,
  max: "max",
};

const DEFAULT_CONTEXT_WINDOW = 128_000;
const DEFAULT_MAX_TOKENS = 8_192;
const ZERO_COST: ModelCostLike = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
};

export interface ResolvedCandidate {
  modelKey: string;
  model: ModelLike;
  matchedBy: string;
}

export interface UnresolvedSelectorDiagnostic {
  selector: string;
  detail: string;
}

export interface GroupCandidateResolution {
  candidates: ResolvedCandidate[];
  unresolved: UnresolvedSelectorDiagnostic[];
}

export function findRegisteredModel(
  registry: ModelRegistryLike | undefined,
  modelKey: string,
): ModelLike | undefined {
  if (!registry) return undefined;
  const ref = parseModelRef(modelKey);
  if (!ref) return undefined;

  const direct = registry.find(ref.provider, ref.id);
  if (direct) return direct;

  return registry
    .getAll()
    .find((m) => m.provider === ref.provider && m.id === ref.id);
}

/**
 * Resolves a group's ordered model selectors (exact "provider/id", bare "model-id",
 * or regex patterns) against the live modelRegistry, preserving selector priority,
 * deduplicating canonical "provider/id" keys, and excluding virtual provider models.
 *
 * Uses `registry.getAvailable()` when available so unconfigured built-in catalog
 * providers (e.g. vercel-ai-gateway without credentials) are never matched.
 */
export function resolveGroupCandidates(
  group: GroupConfig,
  config: ModelGroupsConfig,
  registry?: ModelRegistryLike,
): GroupCandidateResolution {
  if (!registry) {
    return { candidates: [], unresolved: [] };
  }

  const hasAvailableFilter = typeof registry.getAvailable === "function";
  const sourceModels = hasAvailableFilter
    ? registry.getAvailable!()
    : registry.getAll();
  const allRealModels = sourceModels.filter(
    (m) => m.provider !== config.provider,
  );

  const candidates: ResolvedCandidate[] = [];
  const unresolved: UnresolvedSelectorDiagnostic[] = [];
  const seenKeys = new Set<string>();

  const addCandidate = (model: ModelLike, matchedBy: string) => {
    if (model.provider === config.provider) return;
    const modelKey = `${model.provider}/${model.id}`;
    if (seenKeys.has(modelKey)) return;
    seenKeys.add(modelKey);
    candidates.push({ modelKey, model, matchedBy });
  };

  for (const rawEntry of group.models) {
    const selector = normalizeModelSelector(rawEntry, config.provider);
    if (!selector) continue;

    if (selector.kind === "provider-model") {
      const model = hasAvailableFilter
        ? allRealModels.find(
            (m) => m.provider === selector.provider && m.id === selector.id,
          )
        : (registry.find(selector.provider, selector.id) ??
          allRealModels.find(
            (m) => m.provider === selector.provider && m.id === selector.id,
          ));
      if (model && model.provider !== config.provider) {
        addCandidate(model, selector.raw);
      } else {
        unresolved.push({
          selector: selector.raw,
          detail: hasAvailableFilter
            ? "not available or not configured in modelRegistry"
            : "not registered in modelRegistry",
        });
      }
      continue;
    }

    if (selector.kind === "model-id") {
      const matches = allRealModels.filter((m) => m.id === selector.id);
      if (matches.length === 0) {
        unresolved.push({
          selector: selector.raw,
          detail: `no registered model with id "${selector.id}"`,
        });
      } else {
        for (const model of matches) {
          addCandidate(model, selector.raw);
        }
      }
      continue;
    }

    // selector.kind === "regex"
    let regex: RegExp;
    try {
      regex = new RegExp(selector.pattern, selector.flags);
    } catch {
      unresolved.push({
        selector: selector.raw,
        detail: `invalid regex "${selector.pattern}"`,
      });
      continue;
    }

    const matchesFullKey = !selector.provider && selector.pattern.includes("/");
    const matches = allRealModels.filter((m) => {
      if (selector.provider) {
        return m.provider === selector.provider && regex.test(m.id);
      }
      if (matchesFullKey) {
        return regex.test(`${m.provider}/${m.id}`) || regex.test(m.id);
      }
      return regex.test(m.id);
    });

    if (matches.length === 0) {
      unresolved.push({
        selector: selector.raw,
        detail: `regex ${selector.raw} matched no registered models`,
      });
    } else {
      for (const model of matches) {
        addCandidate(model, selector.raw);
      }
    }
  }

  return { candidates, unresolved };
}

function intersectInputs(models: ModelLike[]): ModelInputModality[] {
  if (models.length === 0) return ["text"];

  const firstInputs = models[0]?.input ?? ["text"];
  let intersection = new Set<ModelInputModality>(firstInputs);

  for (let i = 1; i < models.length; i++) {
    const candidateSet = new Set<ModelInputModality>(models[i]?.input ?? ["text"]);
    intersection = new Set(
      [...intersection].filter((modality) => candidateSet.has(modality)),
    );
  }

  return intersection.size > 0 ? [...intersection] : ["text"];
}

export function aggregateGroupModel(
  group: GroupConfig,
  config: ModelGroupsConfig,
  registry?: ModelRegistryLike,
): ProviderModelConfigLike {
  const { candidates } = resolveGroupCandidates(group, config, registry);
  const resolved = candidates.map((c) => c.model);

  const thinkingLevel = resolveGroupThinkingLevel(config, group);

  let contextWindow = DEFAULT_CONTEXT_WINDOW;
  let maxTokens = DEFAULT_MAX_TOKENS;
  let reasoning = thinkingLevel !== undefined && thinkingLevel !== "off";
  let input: ModelInputModality[] = ["text"];
  let cost: ModelCostLike = { ...ZERO_COST };

  if (resolved.length > 0) {
    const validContexts = resolved
      .map((m) => m.contextWindow)
      .filter((v) => Number.isFinite(v) && v > 0);
    if (validContexts.length > 0) {
      contextWindow = Math.min(...validContexts);
    }

    const validMaxTokens = resolved
      .map((m) => m.maxTokens)
      .filter((v) => Number.isFinite(v) && v > 0);
    if (validMaxTokens.length > 0) {
      maxTokens = Math.min(...validMaxTokens);
    }

    reasoning = resolved.some((m) => Boolean(m.reasoning));
    input = intersectInputs(resolved);

    const primaryCost = resolved[0]?.cost;
    if (primaryCost) {
      cost = {
        input: primaryCost.input ?? 0,
        output: primaryCost.output ?? 0,
        cacheRead: primaryCost.cacheRead ?? 0,
        cacheWrite: primaryCost.cacheWrite ?? 0,
      };
    }
  }

  // Explicit group capability overrides always take precedence
  const overrides = group.capabilities;
  if (overrides) {
    if (overrides.contextWindow !== undefined) {
      contextWindow = overrides.contextWindow;
    }
    if (overrides.maxTokens !== undefined) {
      maxTokens = overrides.maxTokens;
    }
    if (overrides.reasoning !== undefined) {
      reasoning = overrides.reasoning;
    }
    if (overrides.input !== undefined && overrides.input.length > 0) {
      input = [...overrides.input];
    }
  }

  return {
    id: group.id,
    name: group.name,
    api: VIRTUAL_PROVIDER_API,
    reasoning,
    thinkingLevelMap: { ...VIRTUAL_GROUP_THINKING_LEVEL_MAP },
    input,
    cost,
    contextWindow,
    maxTokens,
  };
}

export function buildProviderModels(
  config: ModelGroupsConfig,
  registry?: ModelRegistryLike,
): ProviderModelConfigLike[] {
  return Object.values(config.groups).map((group) =>
    aggregateGroupModel(group, config, registry),
  );
}
