export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export type ThinkingLevelMap = Partial<Record<ThinkingLevel, string | null>>;

export type DecayStrategy = "half" | "threshold-edge" | "reset";

export type ModelInputModality = "text" | "image";

export interface IgnoreBehavior {
  /** Whether errors matching ignorePatterns increment circuit breaker failure count. Default: false. */
  countCircuit: boolean;
  /** Whether errors matching ignorePatterns trigger fallback to the next candidate. Default: false. */
  fallback: boolean;
}

export interface CircuitBreakerPolicy {
  failureThreshold: number;
  cooldownMs: number;
  decayStrategy: DecayStrategy;
}

export interface FallbackPolicy {
  maxRetries: number;
  fallbackDelayMs: number;
  firstOutputTimeoutMs: number;
  ignorePatterns: string[];
  ignoreBehavior: IgnoreBehavior;
}

export interface CapabilityOverrides {
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: boolean;
  input?: ModelInputModality[];
}

export type ModelSelector =
  | {
      kind: "provider-model";
      raw: string;
      provider: string;
      id: string;
    }
  | {
      kind: "model-id";
      raw: string;
      id: string;
    }
  | {
      kind: "regex";
      raw: string;
      pattern: string;
      flags: string;
      provider?: string;
    };

export type ModelSelectorEntry = string | ModelSelector;

export interface GroupConfig {
  id: string;
  name: string;
  models: ModelSelectorEntry[];
  thinkingLevel?: ThinkingLevel;
  capabilities?: CapabilityOverrides;
  circuitBreaker?: Partial<CircuitBreakerPolicy>;
  fallback?: {
    maxRetries?: number;
    fallbackDelayMs?: number;
    firstOutputTimeoutMs?: number;
    ignorePatterns?: string[];
    ignoreBehavior?: Partial<IgnoreBehavior>;
  };
}

export interface ConfigDefaults {
  thinkingLevel?: ThinkingLevel;
  circuitBreaker: CircuitBreakerPolicy;
  fallback: FallbackPolicy;
}

export interface ModelGroupsConfig {
  provider: string;
  watchDebounceMs: number;
  showStatusBar: boolean;
  defaults: ConfigDefaults;
  groups: Record<string, GroupConfig>;
}

export type ConfigLoadSource = "file" | "default";

export type ConfigLoadReason =
  | "loaded"
  | "missing"
  | "read_error"
  | "invalid_json"
  | "invalid_root"
  | "empty_groups";

export interface ConfigLoadResult {
  config: ModelGroupsConfig;
  source: ConfigLoadSource;
  reason: ConfigLoadReason;
  configPath: string;
  warnings: string[];
}

export interface ParsedModelRef {
  key: string;
  provider: string;
  id: string;
}

// ============================================================================
// Pi Runtime Compatible Adapter Types (@earendil-works/pi-ai & pi-coding-agent)
// ============================================================================

export interface ModelCostLike {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface ModelLike {
  id: string;
  name: string;
  api: string;
  provider: string;
  baseUrl?: string;
  reasoning: boolean;
  thinkingLevelMap?: ThinkingLevelMap;
  input: ModelInputModality[];
  cost: ModelCostLike;
  contextWindow: number;
  maxTokens: number;
  headers?: Record<string, string>;
}

export interface ProviderModelConfigLike {
  id: string;
  name: string;
  api?: string;
  reasoning: boolean;
  thinkingLevelMap?: ThinkingLevelMap;
  input: ModelInputModality[];
  cost: ModelCostLike;
  contextWindow: number;
  maxTokens: number;
  headers?: Record<string, string>;
}

export interface UsageLike {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    total: number;
  };
}

export interface AssistantMessageLike {
  role: "assistant";
  content: Array<Record<string, unknown>>;
  api: string;
  provider: string;
  model: string;
  usage: UsageLike;
  stopReason: "stop" | "length" | "toolUse" | "error" | "aborted" | string;
  errorMessage?: string;
  timestamp: number;
}

export type AssistantMessageEventLike =
  | { type: "start"; partial: AssistantMessageLike }
  | { type: "text_start"; contentIndex: number; partial: AssistantMessageLike }
  | { type: "text_delta"; contentIndex: number; delta: string; partial: AssistantMessageLike }
  | { type: "text_end"; contentIndex: number; content: string; partial: AssistantMessageLike }
  | { type: "thinking_start"; contentIndex: number; partial: AssistantMessageLike }
  | { type: "thinking_delta"; contentIndex: number; delta: string; partial: AssistantMessageLike }
  | { type: "thinking_end"; contentIndex: number; content: string; partial: AssistantMessageLike }
  | { type: "toolcall_start"; contentIndex: number; partial: AssistantMessageLike; toolName?: string }
  | { type: "toolcall_delta"; contentIndex: number; delta: string; partial: AssistantMessageLike }
  | { type: "toolcall_end"; contentIndex: number; toolCall: Record<string, unknown>; partial: AssistantMessageLike }
  | { type: "done"; reason: string; message: AssistantMessageLike }
  | { type: "error"; reason: string; error: AssistantMessageLike }
  | { type: string; [key: string]: unknown };

export interface AssistantMessageEventStreamLike
  extends AsyncIterable<AssistantMessageEventLike> {
  push(event: AssistantMessageEventLike): void;
  end(result?: AssistantMessageLike): void;
  result(): Promise<AssistantMessageLike>;
}

export interface SimpleStreamOptionsLike {
  apiKey?: string;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  reasoning?: string;
  temperature?: number;
  maxTokens?: number;
  maxRetries?: number;
  maxRetryDelayMs?: number;
  sessionId?: string;
  [key: string]: unknown;
}

export type StreamSimpleFn = (
  model: ModelLike,
  context: unknown,
  options?: SimpleStreamOptionsLike,
) => AssistantMessageEventStreamLike;

export type CreateEventStreamFn = () => AssistantMessageEventStreamLike;

export type ResolvedRequestAuthLike =
  | { ok: true; apiKey?: string; headers?: Record<string, string> }
  | { ok: false; error: string };

export interface ModelRegistryLike {
  find(provider: string, modelId: string): ModelLike | undefined;
  getAll(): ModelLike[];
  getAvailable?: () => ModelLike[];
  streamSimple?: StreamSimpleFn;
  getApiKeyAndHeaders?: (model: ModelLike) => Promise<ResolvedRequestAuthLike>;
  getApiKey?: (model: ModelLike) => Promise<string | undefined>;
}

export interface ThemeLike {
  fg(color: string, text: string): string;
}

export interface ExtensionUIContextLike {
  notify(message: string, type?: "info" | "warning" | "error"): void;
  setStatus(key: string, text: string | undefined): void;
  theme?: ThemeLike;
}

export interface SessionManagerLike {
  getSessionId: () => string;
}

export interface ExtensionContextLike {
  hasUI?: boolean;
  ui?: ExtensionUIContextLike;
  model?: ModelLike;
  thinkingLevel?: ThinkingLevel;
  sessionManager?: SessionManagerLike;
  modelRegistry: ModelRegistryLike;
}

export interface ProviderConfigLike {
  baseUrl?: string;
  apiKey?: string;
  api?: string;
  headers?: Record<string, string>;
  models?: ProviderModelConfigLike[];
  streamSimple?: StreamSimpleFn;
}

export interface ExtensionAPILike {
  on(event: string, handler: (event: any, ctx: ExtensionContextLike) => unknown): void;
  registerProvider(name: string, config: ProviderConfigLike): void;
  unregisterProvider?: (name: string) => void;
  setThinkingLevel?: (level: ThinkingLevel) => void;
  getThinkingLevel?: () => ThinkingLevel;
}
