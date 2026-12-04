import { stripVTControlCharacters } from "node:util";
import stringWidth from "string-width";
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

type NotificationLevel = "info" | "warning" | "error";
type FallbackNotice = { groupId: string; fromModelKey: string; toModelKey: string; reason: string };
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function singleLine(text: string): string {
  return stripVTControlCharacters(text).replace(/[\s\p{Cc}]+/gu, " ").trim();
}

function fitLine(text: string, width: number): string {
  if (width <= 0) return "";
  if (stringWidth(text) <= width) return text;
  let prefix = "";
  let used = 1;
  for (const { segment } of graphemes.segment(text)) {
    used += stringWidth(segment);
    if (used > width) break;
    prefix += segment;
  }
  return `${prefix.trimEnd()}…`;
}

function wrapText(text: string, width: number, maxLines: number): string[] {
  if (!text || width <= 0) return [];
  const lines: string[] = [];
  let current = "";
  let used = 0;
  let truncated = false;

  for (const { segment } of graphemes.segment(text)) {
    const segmentWidth = stringWidth(segment);
    if (used + segmentWidth > width && current) {
      lines.push(current.trimEnd());
      current = "";
      used = 0;
      if (lines.length >= maxLines) {
        truncated = true;
        break;
      }
    }
    if (!current && /^\s+$/u.test(segment)) continue;
    if (segmentWidth > width) {
      truncated = true;
      break;
    }
    current += segment;
    used += segmentWidth;
  }

  if (current && lines.length < maxLines) lines.push(current.trimEnd());
  if (truncated) {
    if (lines.length === 0) return [fitLine("…", width)];
    const last = lines.length - 1;
    lines[last] = fitLine(`${lines[last]}…`, width);
  }
  return lines;
}

function splitErrorReason(reason: string): { status: string; detail: string } {
  const normalized = singleLine(reason);
  const match = normalized.match(/^(?:HTTP\s*)?(\d{3})(?:\b|$)\s*:?\s*(.*)$/i);
  if (!match) return { status: "", detail: normalized };
  return { status: match[1] ?? "", detail: match[2]?.trim() ?? "" };
}

function formatReasonLines(reason: string, width: number): string[] {
  if (!reason || width <= 0) return [];
  const prefix = width >= 7 ? "  └─ " : width >= 3 ? "└ " : width >= 2 ? "└" : "";
  const indent = " ".repeat(stringWidth(prefix));
  const contentWidth = Math.max(1, width - stringWidth(prefix));
  return wrapText(reason, contentWidth, 2).map((line, index) =>
    fitLine(`${index === 0 ? prefix : indent}${line}`, width),
  );
}

export function formatNotification(
  message: string | FallbackNotice,
  level: NotificationLevel,
  columns = process.stdout.columns || 80,
): string {
  // Pi adds horizontal padding and the severity label outside our message.
  const label = { info: "", warning: "Warning: ", error: "Error: " }[level];
  const width = Math.max(0, columns - 2 - label.length);
  if (typeof message === "string") {
    return fitLine(`${NOTIFY_SOURCE_BADGE} · ${singleLine(message)}`, width);
  }

  const groupId = singleLine(message.groupId);
  const from = singleLine(message.fromModelKey);
  const to = singleLine(message.toModelKey);
  const { status, detail } = splitErrorReason(message.reason);
  const errorMark = status ? `  × ${status}` : "  ×";
  const fromWidth = Math.max(0, width - stringWidth("‹ ") - stringWidth(errorMark));
  const lines = [
    fitLine(`[${groupId}] fallback`, width),
    fitLine(`‹ ${fitLine(from, fromWidth)}${errorMark}`, width),
    ...formatReasonLines(detail, width),
    fitLine(`› ${to}`, width),
  ];
  return lines.filter(Boolean).join("\n");
}

function notify(ctx: ExtensionContextLike | undefined, message: string | FallbackNotice, level: NotificationLevel): void {
  const ui = getSafeUI(ctx);
  if (!ui) return;
  try {
    ui.notify(formatNotification(message, level), level);
  } catch {
    // Ignore stale ExtensionContext errors after session replacement or reload
  }
}

export function notifyInfo(ctx: ExtensionContextLike | undefined, message: string | FallbackNotice): void {
  notify(ctx, message, "info");
}

export function notifyWarn(ctx: ExtensionContextLike | undefined, message: string): void {
  notify(ctx, message, "warning");
}

export function notifyError(ctx: ExtensionContextLike | undefined, message: string): void {
  notify(ctx, message, "error");
}
