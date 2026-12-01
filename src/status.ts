import { resolveGroupCandidates } from "./capabilities.js";
import type {
  ExtensionContextLike,
  ExtensionUIContextLike,
  ModelGroupsConfig,
  ModelLike,
  ModelRegistryLike,
} from "./types.js";

export const STATUS_BAR_KEY = "pi-model-groups";
export const NOTIFY_SOURCE_BADGE = "◈ model-groups";

export interface StatusRenderInput {
  config: ModelGroupsConfig;
  activeModel?: ModelLike;
  lastRoutedByGroup: ReadonlyMap<string, string>;
  openCircuitCount: number;
}

function getSafeUI(
  ctx: ExtensionContextLike | undefined,
): ExtensionUIContextLike | undefined {
  if (!ctx) return undefined;
  try {
    if (ctx.hasUI === false) return undefined;
    return ctx.ui;
  } catch {
    return undefined;
  }
}

function getSafeModelRegistry(
  ctx: ExtensionContextLike | undefined,
): ModelRegistryLike | undefined {
  if (!ctx) return undefined;
  try {
    return ctx.modelRegistry;
  } catch {
    return undefined;
  }
}

export function formatStatusText(
  input: StatusRenderInput,
  ctx?: ExtensionContextLike,
): string | undefined {
  const { config, activeModel, lastRoutedByGroup, openCircuitCount } = input;
  if (!config.showStatusBar || !activeModel || activeModel.provider !== config.provider) {
    return undefined;
  }

  const groupId = activeModel.id;
  const group = config.groups[groupId];
  const routed = lastRoutedByGroup.get(groupId);
  let targetLabel = "unknown";
  if (routed) {
    targetLabel = routed;
  } else if (group) {
    const registry = getSafeModelRegistry(ctx);
    const resolvedCount = registry
      ? resolveGroupCandidates(group, config, registry).candidates.length
      : group.models.length;
    targetLabel = `ready (${resolvedCount})`;
  }

  const baseText = `◈ ${config.provider}/${groupId} → ${targetLabel}`;
  const circuitText = `open: ${openCircuitCount}`;

  const theme = getSafeUI(ctx)?.theme;
  if (theme) {
    const styledBase = theme.fg("accent", baseText);
    const styledCircuit =
      openCircuitCount > 0
        ? theme.fg("warning", circuitText)
        : theme.fg("dim", circuitText);
    return `${styledBase} · ${styledCircuit}`;
  }

  return `${baseText} · ${circuitText}`;
}

export function updateStatusBar(
  ctx: ExtensionContextLike | undefined,
  input: StatusRenderInput,
): void {
  const ui = getSafeUI(ctx);
  if (!ui) return;
  try {
    const text = formatStatusText(input, ctx);
    ui.setStatus(STATUS_BAR_KEY, text);
  } catch {
    // Ignore stale ExtensionContext errors after session replacement or reload
  }
}

export function notifyInfo(
  ctx: ExtensionContextLike | undefined,
  message: string,
): void {
  const ui = getSafeUI(ctx);
  if (!ui) return;
  try {
    ui.notify(`${NOTIFY_SOURCE_BADGE} · ${message}`, "info");
  } catch {
    // Ignore stale ExtensionContext errors after session replacement or reload
  }
}

export function notifyWarn(
  ctx: ExtensionContextLike | undefined,
  message: string,
): void {
  const ui = getSafeUI(ctx);
  if (!ui) return;
  try {
    ui.notify(`${NOTIFY_SOURCE_BADGE} · ${message}`, "warning");
  } catch {
    // Ignore stale ExtensionContext errors after session replacement or reload
  }
}

export function notifyError(
  ctx: ExtensionContextLike | undefined,
  message: string,
): void {
  const ui = getSafeUI(ctx);
  if (!ui) return;
  try {
    ui.notify(`${NOTIFY_SOURCE_BADGE} · ${message}`, "error");
  } catch {
    // Ignore stale ExtensionContext errors after session replacement or reload
  }
}
