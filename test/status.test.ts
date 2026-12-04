import assert from "node:assert/strict";
import { it } from "node:test";
import stringWidth from "string-width";
import { formatNotification } from "../src/status.js";

const fallback = { groupId: "g", fromModelKey: "p/a", toModelKey: "p/b", reason: "HTTP 503: Overloaded" };

it("formats fallback as a multiline route with source, error, and target markers", () => {
  const expected = "[g] fallback\n‹ p/a  × 503\n  └─ Overloaded\n› p/b";
  const columns = Math.max(...expected.split("\n").map((line) => stringWidth(line))) + 2;
  assert.equal(formatNotification(fallback, "info", columns), expected);
});

it("wraps fallback details to two lines and fits narrow terminal widths", () => {
  const notice = {
    ...fallback,
    fromModelKey: "original-model",
    toModelKey: "backup-model",
    reason: `503 ${"upstream-error ".repeat(20)}`,
  };
  const output = formatNotification(notice, "info", 32);
  const lines = output.split("\n");
  assert.equal(lines.length, 5);
  assert.ok(lines[2]?.startsWith("  └─ "));
  assert.ok(lines[3]?.endsWith("…"));

  for (let columns = 1; columns < 100; columns++) {
    const width = Math.max(columns - 2, 0);
    assert.ok(
      formatNotification(notice, "info", columns)
        .split("\n")
        .every((line) => stringWidth(line) <= width),
    );
  }
});

it("keeps generic notices single-line and avoids splitting graphemes", () => {
  const cluster = "👩‍💻";
  const prefix = "◈ model-groups · 超时 ";
  for (const [level, label] of [["info", ""], ["warning", "Warning: "], ["error", "Error: "]] as const) {
    const message = `\x1b[31m超时\x1b[0m\r\n\t${cluster}xyz`;
    const columns = stringWidth(prefix + cluster + "…") + label.length + 2;
    assert.equal(formatNotification(message, level, columns), prefix + cluster + "…");
    assert.equal(formatNotification(message, level, columns - 1), prefix.trimEnd() + "…");
  }
});
