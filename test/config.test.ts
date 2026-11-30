import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  ConfigWatcher,
  loadConfigSync,
  parseAndValidateConfig,
} from "../src/config.js";
import type { ConfigLoadResult } from "../src/types.js";

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pi-model-groups-cfg-"));
}

describe("config loader & validation", () => {
  it("falls back safely to built-in defaults when config file is missing", () => {
    const dir = makeTempDir();
    try {
      const missingPath = path.join(dir, "model-groups.json");
      const res = loadConfigSync(missingPath);
      assert.equal(res.source, "default");
      assert.equal(res.reason, "missing");
      assert.equal(res.config.provider, "group");
      assert.equal(res.config.defaults.fallback.maxRetries, 0);
      assert.equal(res.config.defaults.fallback.fallbackDelayMs, 100);
      assert.ok(res.config.groups.coding);
      assert.ok(res.config.groups.reasoning);
      assert.ok(res.config.groups["fast-long"]);
      assert.ok(res.warnings.length > 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back safely to built-in defaults on invalid JSON without throwing", () => {
    const res = parseAndValidateConfig("{ broken json,,,", "/tmp/model-groups.json");
    assert.equal(res.source, "default");
    assert.equal(res.reason, "invalid_json");
    assert.equal(res.config.provider, "group");
    assert.ok(res.warnings[0]?.includes("Failed to parse JSON"));
  });

  it("parses valid structured config and preserves custom settings", () => {
    const raw = JSON.stringify({
      provider: "routing",
      watchDebounceMs: 150,
      defaults: {
        thinkingLevel: "high",
        circuitBreaker: {
          failureThreshold: 2,
          cooldownMs: 15000,
          decayStrategy: "threshold-edge",
        },
        fallback: {
          firstOutputTimeoutMs: 12000,
          ignorePatterns: ["\\b400\\b", "custom_bad_param"],
          ignoreBehavior: {
            countCircuit: false,
            fallback: true,
          },
        },
      },
      groups: {
        code: {
          name: "Code Group",
          thinkingLevel: "medium",
          models: ["anthropic/claude-sonnet-4-5", "openai/gpt-5.2-codex"],
          capabilities: {
            contextWindow: 150000,
            maxTokens: 16384,
            reasoning: true,
            input: ["text", "image"],
          },
        },
      },
    });

    const res = parseAndValidateConfig(raw, "/tmp/model-groups.json");
    assert.equal(res.source, "file");
    assert.equal(res.reason, "loaded");
    assert.equal(res.warnings.length, 0);
    assert.equal(res.config.provider, "routing");
    assert.equal(res.config.watchDebounceMs, 150);
    assert.equal(res.config.defaults.circuitBreaker.failureThreshold, 2);
    assert.equal(res.config.defaults.circuitBreaker.decayStrategy, "threshold-edge");
    assert.equal(res.config.defaults.fallback.ignoreBehavior.fallback, true);
    assert.deepEqual(res.config.groups.code?.models, [
      {
        kind: "provider-model",
        raw: "anthropic/claude-sonnet-4-5",
        provider: "anthropic",
        id: "claude-sonnet-4-5",
      },
      {
        kind: "provider-model",
        raw: "openai/gpt-5.2-codex",
        provider: "openai",
        id: "gpt-5.2-codex",
      },
    ]);
  });

  it("parses bare model IDs and regex selectors (slash literal, regex: prefix, and object forms)", () => {
    const raw = JSON.stringify({
      provider: "group",
      groups: {
        flexible: {
          models: [
            "claude-sonnet-4-5",
            "/^gpt-5\\..*/gi",
            "regex:^gemini-2\\.5-(pro|flash)$",
            { id: "o3-mini" },
            { id: "claude-opus-4-5", provider: "anthropic" },
            { pattern: "^deepseek-r1", flags: "ig", provider: "deepseek" },
          ],
        },
      },
    });

    const res = parseAndValidateConfig(raw, "/tmp/model-groups.json");
    assert.equal(res.source, "file");
    assert.equal(res.warnings.length, 0);
    assert.deepEqual(res.config.groups.flexible?.models, [
      { kind: "model-id", raw: "claude-sonnet-4-5", id: "claude-sonnet-4-5" },
      // stateful 'g' flag is stripped to prevent lastIndex bugs
      { kind: "regex", raw: "/^gpt-5\\..*/gi", pattern: "^gpt-5\\..*", flags: "i" },
      {
        kind: "regex",
        raw: "regex:^gemini-2\\.5-(pro|flash)$",
        pattern: "^gemini-2\\.5-(pro|flash)$",
        flags: "i",
      },
      { kind: "model-id", raw: "o3-mini", id: "o3-mini" },
      {
        kind: "provider-model",
        raw: "anthropic/claude-opus-4-5",
        provider: "anthropic",
        id: "claude-opus-4-5",
      },
      {
        kind: "regex",
        raw: "deepseek:/^deepseek-r1/i",
        pattern: "^deepseek-r1",
        flags: "i",
        provider: "deepseek",
      },
    ]);
  });

  it("sanitizes invalid fields, drops bad regex & recursive refs, and emits warnings", () => {
    const raw = JSON.stringify({
      provider: "group",
      watchDebounceMs: -5,
      defaults: {
        thinkingLevel: "ultra-mega",
        circuitBreaker: {
          failureThreshold: 0,
          cooldownMs: 10,
          decayStrategy: "invalid-strategy",
        },
        fallback: {
          ignorePatterns: ["[unclosed-regex", "\\b400\\b"],
        },
      },
      groups: {
        coding: {
          models: [
            "/[invalid-regex/",
            "regex:[also-invalid",
            "group/self-loop",
            { pattern: ".*", provider: "group" },
            "anthropic/claude-sonnet-4-5",
            "anthropic/claude-sonnet-4-5",
          ],
        },
        empty: {
          models: ["/[broken/", "   "],
        },
      },
    });

    const res = parseAndValidateConfig(raw, "/tmp/model-groups.json");
    assert.equal(res.source, "file");
    assert.equal(res.config.watchDebounceMs, 300);
    assert.equal(res.config.defaults.circuitBreaker.failureThreshold, 3);
    assert.equal(res.config.defaults.circuitBreaker.cooldownMs, 60000);
    assert.equal(res.config.defaults.circuitBreaker.decayStrategy, "half");
    assert.deepEqual(res.config.defaults.fallback.ignorePatterns, ["\\b400\\b"]);
    assert.deepEqual(res.config.groups.coding?.models, [
      {
        kind: "provider-model",
        raw: "anthropic/claude-sonnet-4-5",
        provider: "anthropic",
        id: "claude-sonnet-4-5",
      },
    ]);
    assert.equal(res.config.groups.empty, undefined);
    assert.ok(res.warnings.length >= 8);
  });

  it("watches directory changes with debounce, atomic rename, and broken JSON fallback", async () => {
    const dir = makeTempDir();
    const configPath = path.join(dir, "model-groups.json");
    const reloads: ConfigLoadResult[] = [];
    const watcher = new ConfigWatcher(configPath, 60, (result) => {
      reloads.push(result);
    });

    try {
      assert.equal(watcher.start(), true);

      // 1. Create file (initially missing) with rapid writes coalesced by debounce
      const writeCfg = (groupId: string) =>
        JSON.stringify({
          provider: "group",
          watchDebounceMs: 60,
          groups: {
            [groupId]: {
              models: ["anthropic/claude-sonnet-4-5"],
            },
          },
        });

      fs.writeFileSync(configPath, writeCfg("v1"), "utf-8");
      fs.writeFileSync(configPath, writeCfg("v2"), "utf-8");

      await new Promise((r) => setTimeout(r, 200));
      assert.equal(reloads.length, 1);
      assert.ok(reloads[0]?.config.groups.v2);
      assert.equal(reloads[0]?.config.groups.v1, undefined);

      // 2. Atomic rename (editor save pattern)
      const tmpPath = path.join(dir, "model-groups.json.tmp");
      fs.writeFileSync(tmpPath, writeCfg("v3-atomic"), "utf-8");
      fs.renameSync(tmpPath, configPath);

      await new Promise((r) => setTimeout(r, 200));
      assert.equal(reloads.length, 2);
      assert.ok(reloads[1]?.config.groups["v3-atomic"]);

      // 3. Invalid JSON triggers safe fallback to built-in default config
      fs.writeFileSync(configPath, "{ invalid json !!", "utf-8");

      await new Promise((r) => setTimeout(r, 200));
      assert.equal(reloads.length, 3);
      assert.equal(reloads[2]?.source, "default");
      assert.equal(reloads[2]?.reason, "invalid_json");
      assert.ok(reloads[2]?.config.groups.coding);
    } finally {
      watcher.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
