import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  CapabilityOverrides,
  CircuitBreakerPolicy,
  ConfigLoadResult,
  DecayStrategy,
  FallbackPolicy,
  GroupConfig,
  IgnoreBehavior,
  ModelGroupsConfig,
  ModelInputModality,
  ModelSelector,
  ModelSelectorEntry,
  ParsedModelRef,
  ThinkingLevel,
} from "./types.js";

export const VIRTUAL_PROVIDER_API = "pi-model-groups-router";
export const VIRTUAL_PROVIDER_BASE_URL = "https://pi-model-groups.local";
export const VIRTUAL_PROVIDER_API_KEY = "pi-model-groups-virtual-key";

const VALID_THINKING_LEVELS = new Set<ThinkingLevel>([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

const VALID_DECAY_STRATEGIES = new Set<DecayStrategy>([
  "half",
  "threshold-edge",
  "reset",
]);

const VALID_INPUT_MODALITIES = new Set<ModelInputModality>(["text", "image"]);

export const DEFAULT_IGNORE_PATTERNS: readonly string[] = [
  "\\b400\\b",
  "invalid_request_error",
  "context_length_exceeded",
  "bad request",
  "invalid argument",
];

export function getDefaultConfigPath(): string {
  const override = process.env.PI_MODEL_GROUPS_CONFIG?.trim();
  if (override) {
    return path.resolve(override);
  }
  return path.join(os.homedir(), ".pi", "agent", "model-groups.json");
}

export function createDefaultConfig(): ModelGroupsConfig {
  return {
    provider: "group",
    watchDebounceMs: 300,
    showStatusBar: false,
    defaults: {
      thinkingLevel: "medium",
      circuitBreaker: {
        failureThreshold: 3,
        cooldownMs: 60_000,
        decayStrategy: "half",
      },
      fallback: {
        maxRetries: 0,
        fallbackDelayMs: 100,
        firstOutputTimeoutMs: 30_000,
        ignorePatterns: [...DEFAULT_IGNORE_PATTERNS],
        ignoreBehavior: {
          countCircuit: false,
          fallback: false,
        },
      },
    },
    groups: {
      coding: {
        id: "coding",
        name: "Coding (Cross-Protocol)",
        thinkingLevel: "medium",
        models: [
          "anthropic/claude-sonnet-4-5",
          "openai/gpt-5.2-codex",
          "google/gemini-2.5-pro",
        ],
      },
      reasoning: {
        id: "reasoning",
        name: "Deep Reasoning",
        thinkingLevel: "high",
        models: [
          "anthropic/claude-opus-4-5",
          "openai/o3",
          "google/gemini-2.5-pro",
        ],
        capabilities: {
          reasoning: true,
        },
      },
      "fast-long": {
        id: "fast-long",
        name: "Fast & Long Context",
        thinkingLevel: "off",
        models: [
          "google/gemini-2.5-flash",
          "openai/gpt-4.1-mini",
          "anthropic/claude-haiku-4-5",
        ],
      },
    },
  };
}

export function parseModelRef(raw: string): ParsedModelRef | null {
  const trimmed = raw.trim();
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx <= 0 || slashIdx === trimmed.length - 1) {
    return null;
  }
  const provider = trimmed.slice(0, slashIdx).trim();
  const id = trimmed.slice(slashIdx + 1).trim();
  if (!provider || !id) {
    return null;
  }
  return {
    key: `${provider}/${id}`,
    provider,
    id,
  };
}

function sanitizeRegexFlags(rawFlags: string): string {
  // Strip stateful g/y flags so repeated .test() calls never skip models via lastIndex
  const allowed = new Set(["i", "m", "s", "u", "v"]);
  return Array.from(new Set(rawFlags.split("").filter((ch) => allowed.has(ch)))).join("");
}

function parseSlashRegexLiteral(
  raw: string,
): { pattern: string; flags: string } | null {
  if (!raw.startsWith("/") || raw.length < 2) {
    return null;
  }
  // Find the last unescaped '/'
  let endSlash = -1;
  for (let i = raw.length - 1; i > 0; i--) {
    if (raw[i] === "/") {
      let backslashes = 0;
      for (let j = i - 1; j >= 0 && raw[j] === "\\"; j--) {
        backslashes++;
      }
      if (backslashes % 2 === 0) {
        endSlash = i;
        break;
      }
    }
  }
  if (endSlash <= 0) {
    return null;
  }
  const pattern = raw.slice(1, endSlash);
  const flags = raw.slice(endSlash + 1);
  if (!pattern || !/^[a-zA-Z]*$/.test(flags)) {
    return null;
  }
  return { pattern, flags };
}

function validateRegexPattern(
  pattern: string,
  flags: string,
): { ok: true; flags: string } | { ok: false; error: string } {
  const safeFlags = sanitizeRegexFlags(flags);
  try {
    new RegExp(pattern, safeFlags);
    return { ok: true, flags: safeFlags };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function getSelectorDedupeKey(selector: ModelSelector): string {
  switch (selector.kind) {
    case "provider-model":
      return `pm:${selector.provider}/${selector.id}`;
    case "model-id":
      return `id:${selector.id}`;
    case "regex":
      return `re:${selector.provider ?? "*"}:/${selector.pattern}/${selector.flags}`;
  }
}

export function parseModelSelector(
  entry: unknown,
  virtualProvider: string,
  fieldPath: string,
  warnings: string[],
): ModelSelector | null {
  // Already-normalized ModelSelector object
  if (
    isPlainObject(entry) &&
    (entry.kind === "provider-model" ||
      entry.kind === "model-id" ||
      entry.kind === "regex")
  ) {
    if (entry.kind === "provider-model") {
      if (typeof entry.provider === "string" && typeof entry.id === "string") {
        if (entry.provider === virtualProvider) {
          warnings.push(
            `Recursive reference "${entry.provider}/${entry.id}" in ${fieldPath} points to virtual provider "${virtualProvider}", skipping.`,
          );
          return null;
        }
        return {
          kind: "provider-model",
          raw: typeof entry.raw === "string" ? entry.raw : `${entry.provider}/${entry.id}`,
          provider: entry.provider,
          id: entry.id,
        };
      }
    } else if (entry.kind === "model-id" && typeof entry.id === "string" && entry.id.trim()) {
      return {
        kind: "model-id",
        raw: typeof entry.raw === "string" ? entry.raw : entry.id.trim(),
        id: entry.id.trim(),
      };
    } else if (entry.kind === "regex" && typeof entry.pattern === "string") {
      const checked = validateRegexPattern(
        entry.pattern,
        typeof entry.flags === "string" ? entry.flags : "",
      );
      if (!checked.ok) {
        warnings.push(`Invalid regex in ${fieldPath}: ${checked.error}, skipping.`);
        return null;
      }
      const providerFilter =
        typeof entry.provider === "string" && entry.provider.trim()
          ? entry.provider.trim()
          : undefined;
      if (providerFilter === virtualProvider) {
        warnings.push(
          `Recursive regex provider "${providerFilter}" in ${fieldPath} points to virtual provider "${virtualProvider}", skipping.`,
        );
        return null;
      }
      return {
        kind: "regex",
        raw:
          typeof entry.raw === "string"
            ? entry.raw
            : `/${entry.pattern}/${checked.flags}`,
        pattern: entry.pattern,
        flags: checked.flags,
        ...(providerFilter ? { provider: providerFilter } : {}),
      };
    }
  }

  // String selector:
  // 1) "/pattern/flags" -> regex
  // 2) "regex:pattern"  -> regex (case-insensitive)
  // 3) "provider/id"    -> exact provider/model
  // 4) "model-id"       -> exact model id (any provider)
  if (typeof entry === "string") {
    const trimmed = entry.trim();
    if (!trimmed) {
      warnings.push(`Empty model selector in ${fieldPath}, skipping.`);
      return null;
    }

    if (trimmed.startsWith("/")) {
      const literal = parseSlashRegexLiteral(trimmed);
      if (!literal) {
        warnings.push(
          `Invalid regex literal "${trimmed}" in ${fieldPath} (expected "/pattern/flags"), skipping.`,
        );
        return null;
      }
      const checked = validateRegexPattern(literal.pattern, literal.flags);
      if (!checked.ok) {
        warnings.push(
          `Invalid regex "${trimmed}" in ${fieldPath}: ${checked.error}, skipping.`,
        );
        return null;
      }
      return {
        kind: "regex",
        raw: trimmed,
        pattern: literal.pattern,
        flags: checked.flags,
      };
    }

    if (trimmed.startsWith("regex:")) {
      const pattern = trimmed.slice("regex:".length).trim();
      if (!pattern) {
        warnings.push(`Empty regex pattern "${trimmed}" in ${fieldPath}, skipping.`);
        return null;
      }
      const checked = validateRegexPattern(pattern, "i");
      if (!checked.ok) {
        warnings.push(
          `Invalid regex "${trimmed}" in ${fieldPath}: ${checked.error}, skipping.`,
        );
        return null;
      }
      return {
        kind: "regex",
        raw: trimmed,
        pattern,
        flags: checked.flags,
      };
    }

    if (trimmed.includes("/")) {
      const ref = parseModelRef(trimmed);
      if (!ref) {
        warnings.push(
          `Invalid model reference "${trimmed}" in ${fieldPath}, skipping.`,
        );
        return null;
      }
      if (ref.provider === virtualProvider) {
        warnings.push(
          `Recursive reference "${ref.key}" in ${fieldPath} points to virtual provider "${virtualProvider}", skipping.`,
        );
        return null;
      }
      return {
        kind: "provider-model",
        raw: ref.key,
        provider: ref.provider,
        id: ref.id,
      };
    }

    return {
      kind: "model-id",
      raw: trimmed,
      id: trimmed,
    };
  }

  // Object selector:
  // - { model: "..." } (delegates to string parser)
  // - { id: "...", provider?: "..." }
  // - { pattern: "..." | regex: "...", flags?: "...", provider?: "..." }
  if (isPlainObject(entry)) {
    const rawProvider =
      typeof entry.provider === "string" && entry.provider.trim().length > 0
        ? entry.provider.trim()
        : undefined;

    if (rawProvider === virtualProvider) {
      warnings.push(
        `Recursive provider "${rawProvider}" in ${fieldPath} points to virtual provider "${virtualProvider}", skipping.`,
      );
      return null;
    }

    const rawPattern =
      typeof entry.pattern === "string"
        ? entry.pattern
        : typeof entry.regex === "string"
          ? entry.regex
          : undefined;

    if (rawPattern !== undefined) {
      if (!rawPattern.trim()) {
        warnings.push(`Empty regex pattern in ${fieldPath}, skipping.`);
        return null;
      }
      const rawFlags = typeof entry.flags === "string" ? entry.flags : "i";
      const checked = validateRegexPattern(rawPattern, rawFlags);
      if (!checked.ok) {
        warnings.push(
          `Invalid regex pattern "${rawPattern}" in ${fieldPath}: ${checked.error}, skipping.`,
        );
        return null;
      }
      const label = rawProvider
        ? `${rawProvider}:/${rawPattern}/${checked.flags}`
        : `/${rawPattern}/${checked.flags}`;
      return {
        kind: "regex",
        raw: label,
        pattern: rawPattern,
        flags: checked.flags,
        ...(rawProvider ? { provider: rawProvider } : {}),
      };
    }

    if (typeof entry.id === "string" && entry.id.trim().length > 0) {
      const id = entry.id.trim();
      if (rawProvider) {
        return {
          kind: "provider-model",
          raw: `${rawProvider}/${id}`,
          provider: rawProvider,
          id,
        };
      }
      return {
        kind: "model-id",
        raw: id,
        id,
      };
    }

    if (typeof entry.model === "string") {
      return parseModelSelector(entry.model, virtualProvider, fieldPath, warnings);
    }
  }

  warnings.push(`Invalid model selector in ${fieldPath}, skipping.`);
  return null;
}

export function normalizeModelSelector(
  entry: ModelSelectorEntry,
  virtualProvider: string,
): ModelSelector | null {
  return parseModelSelector(entry, virtualProvider, "models", []);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateThinkingLevel(
  value: unknown,
  fieldPath: string,
  warnings: string[],
): ThinkingLevel | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string" && VALID_THINKING_LEVELS.has(value as ThinkingLevel)) {
    return value as ThinkingLevel;
  }
  warnings.push(`Invalid ${fieldPath} "${String(value)}", ignoring.`);
  return undefined;
}

function validatePatterns(
  value: unknown,
  fieldPath: string,
  warnings: string[],
): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    warnings.push(`Invalid ${fieldPath}: expected array of regex strings, using default.`);
    return undefined;
  }
  const valid: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const entry = value[i];
    if (typeof entry !== "string" || entry.trim().length === 0) {
      warnings.push(`Invalid ${fieldPath}[${i}]: expected non-empty string, skipping.`);
      continue;
    }
    try {
      new RegExp(entry, "i");
      valid.push(entry);
    } catch {
      warnings.push(`Invalid regex in ${fieldPath}[${i}] ("${entry}"), skipping.`);
    }
  }
  return valid;
}

function validateIgnoreBehavior(
  value: unknown,
  fieldPath: string,
  warnings: string[],
): Partial<IgnoreBehavior> | undefined {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) {
    warnings.push(`Invalid ${fieldPath}: expected object, ignoring.`);
    return undefined;
  }
  const result: Partial<IgnoreBehavior> = {};
  if (value.countCircuit !== undefined) {
    if (typeof value.countCircuit === "boolean") {
      result.countCircuit = value.countCircuit;
    } else {
      warnings.push(`Invalid ${fieldPath}.countCircuit: expected boolean, ignoring.`);
    }
  }
  if (value.fallback !== undefined) {
    if (typeof value.fallback === "boolean") {
      result.fallback = value.fallback;
    } else {
      warnings.push(`Invalid ${fieldPath}.fallback: expected boolean, ignoring.`);
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function validateCircuitBreakerPartial(
  value: unknown,
  fieldPath: string,
  warnings: string[],
): Partial<CircuitBreakerPolicy> | undefined {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) {
    warnings.push(`Invalid ${fieldPath}: expected object, using defaults.`);
    return undefined;
  }
  const out: Partial<CircuitBreakerPolicy> = {};
  if (value.failureThreshold !== undefined) {
    if (
      typeof value.failureThreshold === "number" &&
      Number.isInteger(value.failureThreshold) &&
      value.failureThreshold >= 1
    ) {
      out.failureThreshold = value.failureThreshold;
    } else {
      warnings.push(
        `Invalid ${fieldPath}.failureThreshold: expected integer >= 1, using default.`,
      );
    }
  }
  if (value.cooldownMs !== undefined) {
    if (
      typeof value.cooldownMs === "number" &&
      Number.isFinite(value.cooldownMs) &&
      value.cooldownMs >= 100
    ) {
      out.cooldownMs = Math.floor(value.cooldownMs);
    } else {
      warnings.push(
        `Invalid ${fieldPath}.cooldownMs: expected number >= 100, using default.`,
      );
    }
  }
  if (value.decayStrategy !== undefined) {
    if (
      typeof value.decayStrategy === "string" &&
      VALID_DECAY_STRATEGIES.has(value.decayStrategy as DecayStrategy)
    ) {
      out.decayStrategy = value.decayStrategy as DecayStrategy;
    } else {
      warnings.push(
        `Invalid ${fieldPath}.decayStrategy "${String(value.decayStrategy)}", using default.`,
      );
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function validateFallbackPartial(
  value: unknown,
  fieldPath: string,
  warnings: string[],
): GroupConfig["fallback"] | undefined {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) {
    warnings.push(`Invalid ${fieldPath}: expected object, using defaults.`);
    return undefined;
  }
  const out: NonNullable<GroupConfig["fallback"]> = {};
  if (value.maxRetries !== undefined) {
    if (
      typeof value.maxRetries === "number" &&
      Number.isInteger(value.maxRetries) &&
      value.maxRetries >= 0
    ) {
      out.maxRetries = value.maxRetries;
    } else {
      warnings.push(
        `Invalid ${fieldPath}.maxRetries: expected integer >= 0, using default.`,
      );
    }
  }
  if (value.fallbackDelayMs !== undefined) {
    if (
      typeof value.fallbackDelayMs === "number" &&
      Number.isFinite(value.fallbackDelayMs) &&
      value.fallbackDelayMs >= 0
    ) {
      out.fallbackDelayMs = Math.floor(value.fallbackDelayMs);
    } else {
      warnings.push(
        `Invalid ${fieldPath}.fallbackDelayMs: expected number >= 0, using default.`,
      );
    }
  }
  if (value.firstOutputTimeoutMs !== undefined) {
    if (
      typeof value.firstOutputTimeoutMs === "number" &&
      Number.isFinite(value.firstOutputTimeoutMs) &&
      value.firstOutputTimeoutMs >= 0
    ) {
      out.firstOutputTimeoutMs = Math.floor(value.firstOutputTimeoutMs);
    } else {
      warnings.push(
        `Invalid ${fieldPath}.firstOutputTimeoutMs: expected number >= 0, using default.`,
      );
    }
  }
  const patterns = validatePatterns(
    value.ignorePatterns,
    `${fieldPath}.ignorePatterns`,
    warnings,
  );
  if (patterns !== undefined) {
    out.ignorePatterns = patterns;
  }
  const ignoreBehavior = validateIgnoreBehavior(
    value.ignoreBehavior,
    `${fieldPath}.ignoreBehavior`,
    warnings,
  );
  if (ignoreBehavior !== undefined) {
    out.ignoreBehavior = ignoreBehavior;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function validateCapabilities(
  value: unknown,
  fieldPath: string,
  warnings: string[],
): CapabilityOverrides | undefined {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) {
    warnings.push(`Invalid ${fieldPath}: expected object, ignoring.`);
    return undefined;
  }
  const out: CapabilityOverrides = {};
  if (value.contextWindow !== undefined) {
    if (
      typeof value.contextWindow === "number" &&
      Number.isFinite(value.contextWindow) &&
      value.contextWindow > 0
    ) {
      out.contextWindow = Math.floor(value.contextWindow);
    } else {
      warnings.push(`Invalid ${fieldPath}.contextWindow: expected positive number, ignoring.`);
    }
  }
  if (value.maxTokens !== undefined) {
    if (
      typeof value.maxTokens === "number" &&
      Number.isFinite(value.maxTokens) &&
      value.maxTokens > 0
    ) {
      out.maxTokens = Math.floor(value.maxTokens);
    } else {
      warnings.push(`Invalid ${fieldPath}.maxTokens: expected positive number, ignoring.`);
    }
  }
  if (value.reasoning !== undefined) {
    if (typeof value.reasoning === "boolean") {
      out.reasoning = value.reasoning;
    } else {
      warnings.push(`Invalid ${fieldPath}.reasoning: expected boolean, ignoring.`);
    }
  }
  if (value.input !== undefined) {
    if (Array.isArray(value.input)) {
      const valid = Array.from(
        new Set(
          value.input.filter(
            (item): item is ModelInputModality =>
              typeof item === "string" &&
              VALID_INPUT_MODALITIES.has(item as ModelInputModality),
          ),
        ),
      );
      if (valid.length > 0) {
        out.input = valid;
      } else {
        warnings.push(`Invalid ${fieldPath}.input: no valid modalities ("text"|"image"), ignoring.`);
      }
    } else {
      warnings.push(`Invalid ${fieldPath}.input: expected array, ignoring.`);
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function parseAndValidateConfig(
  rawText: string,
  configPath: string,
): ConfigLoadResult {
  const defaults = createDefaultConfig();
  const warnings: string[] = [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      config: defaults,
      source: "default",
      reason: "invalid_json",
      configPath,
      warnings: [`Failed to parse JSON in ${configPath}: ${msg}. Falling back to default config.`],
    };
  }

  if (!isPlainObject(parsed)) {
    return {
      config: defaults,
      source: "default",
      reason: "invalid_root",
      configPath,
      warnings: [`Root of ${configPath} must be a JSON object. Falling back to default config.`],
    };
  }

  // Provider name
  let provider = defaults.provider;
  if (parsed.provider !== undefined) {
    if (
      typeof parsed.provider === "string" &&
      /^[a-zA-Z0-9._-]+$/.test(parsed.provider.trim())
    ) {
      provider = parsed.provider.trim();
    } else {
      warnings.push(
        `Invalid provider "${String(parsed.provider)}", using default "${defaults.provider}".`,
      );
    }
  }

  // Watch debounce
  let watchDebounceMs = defaults.watchDebounceMs;
  if (parsed.watchDebounceMs !== undefined) {
    if (
      typeof parsed.watchDebounceMs === "number" &&
      Number.isFinite(parsed.watchDebounceMs) &&
      parsed.watchDebounceMs >= 20 &&
      parsed.watchDebounceMs <= 30_000
    ) {
      watchDebounceMs = Math.floor(parsed.watchDebounceMs);
    } else {
      warnings.push(
        `Invalid watchDebounceMs "${String(parsed.watchDebounceMs)}", using default ${defaults.watchDebounceMs}ms.`,
      );
    }
  }

  // Footer status bar visibility (default: false / hidden)
  let showStatusBar = defaults.showStatusBar;
  if (parsed.showStatusBar !== undefined) {
    if (typeof parsed.showStatusBar === "boolean") {
      showStatusBar = parsed.showStatusBar;
    } else {
      warnings.push(
        `Invalid showStatusBar "${String(parsed.showStatusBar)}": expected boolean, using default ${defaults.showStatusBar}.`,
      );
    }
  }

  // Defaults block (also allow top-level circuitBreaker/fallback shorthand)
  const rawDefaults = isPlainObject(parsed.defaults) ? parsed.defaults : {};
  const defaultThinking =
    validateThinkingLevel(rawDefaults.thinkingLevel, "defaults.thinkingLevel", warnings) ??
    defaults.defaults.thinkingLevel;

  const cbPartial =
    validateCircuitBreakerPartial(
      rawDefaults.circuitBreaker ?? parsed.circuitBreaker,
      "defaults.circuitBreaker",
      warnings,
    ) ?? {};

  const fbPartial =
    validateFallbackPartial(
      rawDefaults.fallback ?? parsed.fallback,
      "defaults.fallback",
      warnings,
    ) ?? {};

  const resolvedDefaults = {
    thinkingLevel: defaultThinking,
    circuitBreaker: {
      ...defaults.defaults.circuitBreaker,
      ...cbPartial,
    },
    fallback: {
      maxRetries: fbPartial.maxRetries ?? defaults.defaults.fallback.maxRetries,
      fallbackDelayMs:
        fbPartial.fallbackDelayMs ?? defaults.defaults.fallback.fallbackDelayMs,
      firstOutputTimeoutMs:
        fbPartial.firstOutputTimeoutMs ?? defaults.defaults.fallback.firstOutputTimeoutMs,
      ignorePatterns:
        fbPartial.ignorePatterns ?? [...defaults.defaults.fallback.ignorePatterns],
      ignoreBehavior: {
        ...defaults.defaults.fallback.ignoreBehavior,
        ...(fbPartial.ignoreBehavior ?? {}),
      },
    },
  };

  // Groups block
  if (!isPlainObject(parsed.groups)) {
    warnings.push(
      `Missing or invalid "groups" object in ${configPath}. Falling back to default groups.`,
    );
    return {
      config: {
        provider,
        watchDebounceMs,
        showStatusBar,
        defaults: resolvedDefaults,
        groups: defaults.groups,
      },
      source: "default",
      reason: "empty_groups",
      configPath,
      warnings,
    };
  }

  const groups: Record<string, GroupConfig> = {};
  for (const [groupKey, rawGroup] of Object.entries(parsed.groups)) {
    const id = groupKey.trim();
    if (!id || id.includes("/")) {
      warnings.push(`Invalid group id "${groupKey}", skipping.`);
      continue;
    }
    if (!isPlainObject(rawGroup)) {
      warnings.push(`Invalid group "${id}": expected object, skipping.`);
      continue;
    }
    if (!Array.isArray(rawGroup.models)) {
      warnings.push(`Invalid group "${id}": missing "models" array, skipping.`);
      continue;
    }

    const models: ModelSelector[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < rawGroup.models.length; i++) {
      const selector = parseModelSelector(
        rawGroup.models[i],
        provider,
        `groups.${id}.models[${i}]`,
        warnings,
      );
      if (!selector) {
        continue;
      }
      const dedupeKey = getSelectorDedupeKey(selector);
      if (!seen.has(dedupeKey)) {
        seen.add(dedupeKey);
        models.push(selector);
      }
    }

    if (models.length === 0) {
      warnings.push(`Group "${id}" has no valid candidate models, skipping.`);
      continue;
    }

    const name =
      typeof rawGroup.name === "string" && rawGroup.name.trim().length > 0
        ? rawGroup.name.trim()
        : id;

    const thinkingLevel = validateThinkingLevel(
      rawGroup.thinkingLevel,
      `groups.${id}.thinkingLevel`,
      warnings,
    );
    const capabilities = validateCapabilities(
      rawGroup.capabilities,
      `groups.${id}.capabilities`,
      warnings,
    );
    const circuitBreaker = validateCircuitBreakerPartial(
      rawGroup.circuitBreaker,
      `groups.${id}.circuitBreaker`,
      warnings,
    );
    const fallback = validateFallbackPartial(
      rawGroup.fallback,
      `groups.${id}.fallback`,
      warnings,
    );

    groups[id] = {
      id,
      name,
      models,
      ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
      ...(capabilities !== undefined ? { capabilities } : {}),
      ...(circuitBreaker !== undefined ? { circuitBreaker } : {}),
      ...(fallback !== undefined ? { fallback } : {}),
    };
  }

  if (Object.keys(groups).length === 0) {
    warnings.push(
      `No valid groups defined in ${configPath}. Falling back to default groups.`,
    );
    return {
      config: {
        provider,
        watchDebounceMs,
        showStatusBar,
        defaults: resolvedDefaults,
        groups: defaults.groups,
      },
      source: "default",
      reason: "empty_groups",
      configPath,
      warnings,
    };
  }

  return {
    config: {
      provider,
      watchDebounceMs,
      showStatusBar,
      defaults: resolvedDefaults,
      groups,
    },
    source: "file",
    reason: "loaded",
    configPath,
    warnings,
  };
}

export function loadConfigSync(configPath = getDefaultConfigPath()): ConfigLoadResult {
  if (!fs.existsSync(configPath)) {
    return {
      config: createDefaultConfig(),
      source: "default",
      reason: "missing",
      configPath,
      warnings: [
        `Config file not found at ${configPath}. Using built-in default groups.`,
      ],
    };
  }

  try {
    const rawText = fs.readFileSync(configPath, "utf-8");
    return parseAndValidateConfig(rawText, configPath);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      config: createDefaultConfig(),
      source: "default",
      reason: "read_error",
      configPath,
      warnings: [
        `Failed to read ${configPath}: ${msg}. Falling back to default config.`,
      ],
    };
  }
}

export function resolveGroupCircuitBreakerPolicy(
  config: ModelGroupsConfig,
  group: GroupConfig,
): CircuitBreakerPolicy {
  return {
    ...config.defaults.circuitBreaker,
    ...(group.circuitBreaker ?? {}),
  };
}

export function resolveGroupFallbackPolicy(
  config: ModelGroupsConfig,
  group: GroupConfig,
): FallbackPolicy {
  return {
    maxRetries: group.fallback?.maxRetries ?? config.defaults.fallback.maxRetries,
    fallbackDelayMs:
      group.fallback?.fallbackDelayMs ?? config.defaults.fallback.fallbackDelayMs,
    firstOutputTimeoutMs:
      group.fallback?.firstOutputTimeoutMs ?? config.defaults.fallback.firstOutputTimeoutMs,
    ignorePatterns:
      group.fallback?.ignorePatterns ?? config.defaults.fallback.ignorePatterns,
    ignoreBehavior: {
      ...config.defaults.fallback.ignoreBehavior,
      ...(group.fallback?.ignoreBehavior ?? {}),
    },
  };
}

export function resolveGroupThinkingLevel(
  config: ModelGroupsConfig,
  group: GroupConfig,
): ThinkingLevel | undefined {
  return group.thinkingLevel ?? config.defaults.thinkingLevel;
}

export class ConfigWatcher {
  private readonly configPath: string;
  private readonly targetBasename: string;
  private readonly onReload: (result: ConfigLoadResult) => void;
  private debounceMs: number;
  private watcher: fs.FSWatcher | null = null;
  private debounceTimer: NodeJS.Timeout | null = null;
  private lastRawSnapshot: string | null = null;
  private closed = false;

  constructor(
    configPath: string,
    debounceMs: number,
    onReload: (result: ConfigLoadResult) => void,
  ) {
    this.configPath = path.resolve(configPath);
    this.targetBasename = path.basename(this.configPath);
    this.debounceMs = debounceMs;
    this.onReload = onReload;
    this.lastRawSnapshot = this.readSnapshot();
  }

  start(): boolean {
    if (this.closed || this.watcher) return Boolean(this.watcher);

    const watchDir = path.dirname(this.configPath);
    if (!fs.existsSync(watchDir)) {
      return false;
    }

    try {
      this.watcher = fs.watch(watchDir, (_eventType, filename) => {
        if (this.closed) return;
        if (filename && filename.toString() !== this.targetBasename) {
          return;
        }
        this.scheduleReload();
      });
      this.watcher.on("error", () => {
        // Never crash session on transient fs.watch errors
      });
      return true;
    } catch {
      this.watcher = null;
      return false;
    }
  }

  updateDebounceMs(debounceMs: number): void {
    this.debounceMs = debounceMs;
  }

  private readSnapshot(): string {
    try {
      return `FILE:${fs.readFileSync(this.configPath, "utf-8")}`;
    } catch (err: any) {
      if (err && err.code === "ENOENT") {
        return "MISSING";
      }
      return `ERR:${err?.code ?? "UNKNOWN"}`;
    }
  }

  private scheduleReload(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      if (this.closed) return;
      const snapshot = this.readSnapshot();
      if (snapshot === this.lastRawSnapshot) {
        return;
      }
      this.lastRawSnapshot = snapshot;
      const result = loadConfigSync(this.configPath);
      this.debounceMs = result.config.watchDebounceMs;
      this.onReload(result);
    }, this.debounceMs);
    this.debounceTimer.unref?.();
  }

  close(): void {
    this.closed = true;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.watcher) {
      this.watcher.close();
      this.watcher = null;
    }
  }
}
