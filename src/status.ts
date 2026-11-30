import { resolveGroupCandidates } from "./capabilities.js";
import type { ExtensionContextLike, ModelGroupsConfig, ModelLike } from "./types.js";

export const STATUS_BAR_KEY = "pi-model-groups";
export const NOTIFY_SOURCE_BADGE = "◈ model-groups";

export interface StatusRenderInput {
  config: ModelGroupsConfig;
  activeModel?: ModelLike;
  lastRoutedByGroup: ReadonlyMap<string, string>;
  openCircuitCount: number;
}

function hasUI(ctx: ExtensionContextLike | undefined): ctx is ExtensionContextLike & {
  ui: NonNullable<ExtensionContextLike["ui"]>;
} {
  return Boolean(ctx && ctx.hasUI !== false && ctx.ui);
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
    const resolvedCount = ctx?.modelRegistry
      ? resolveGroupCandidates(group, config, ctx.modelRegistry).candidates.length
      : group.models.length;
    targetLabel = `ready (${resolvedCount})`;
  }

  const baseText = `◈ ${config.provider}/${groupId} → ${targetLabel}`;
  const circuitText = `open: ${openCircuitCount}`;

  const theme = ctx?.ui?.theme;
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
  if (!hasUI(ctx)) return;
  const text = formatStatusText(input, ctx);
  ctx.ui.setStatus(STATUS_BAR_KEY, text);
}

export function notifyInfo(
  ctx: ExtensionContextLike | undefined,
  message: string,
): void {
  if (!hasUI(ctx)) return;
  ctx.ui.notify(`${NOTIFY_SOURCE_BADGE} · ${message}`, "info");
}

export function notifyWarn(
  ctx: ExtensionContextLike | undefined,
  message: string,
): void {
  if (!hasUI(ctx)) return;
  ctx.ui.notify(`${NOTIFY_SOURCE_BADGE} · ${message}`, "warning");
}

export function notifyError(
  ctx: ExtensionContextLike | undefined,
  message: string,
): void {
  if (!hasUI(ctx)) return;
  ctx.ui.notify(`${NOTIFY_SOURCE_BADGE} · ${message}`, "error");
}
