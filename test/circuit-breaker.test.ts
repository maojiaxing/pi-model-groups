import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ModelCircuitBreaker } from "../src/circuit-breaker.js";
import type { CircuitBreakerPolicy } from "../src/types.js";

describe("ModelCircuitBreaker", () => {
  it("trips at failureThreshold, skips during cooldown, and shares state globally by provider/id", () => {
    let clock = 1_000_000;
    const cb = new ModelCircuitBreaker(() => clock);
    const policy: CircuitBreakerPolicy = {
      failureThreshold: 3,
      cooldownMs: 30_000,
      decayStrategy: "half",
    };

    const modelKey = "anthropic/claude-sonnet-4-5";

    assert.equal(cb.checkAvailability(modelKey, policy).available, true);
    assert.equal(cb.getOpenCount(), 0);

    // Failures 1 and 2 stay active
    assert.equal(cb.recordFailure(modelKey, "429", policy).tripped, false);
    assert.equal(cb.recordFailure(modelKey, "429", policy).tripped, false);
    assert.equal(cb.checkAvailability(modelKey, policy).available, true);
    assert.equal(cb.getOpenCount(), 0);

    // Failure 3 trips circuit
    const trip = cb.recordFailure(modelKey, "503", policy);
    assert.equal(trip.tripped, true);
    assert.equal(trip.openUntil, clock + 30_000);
    assert.equal(cb.getOpenCount(), 1);

    // Still in cooldown after 10s
    clock += 10_000;
    const mid = cb.checkAvailability(modelKey, policy);
    assert.equal(mid.available, false);
    assert.equal(mid.remainingMs, 20_000);
    assert.equal(cb.getOpenCount(), 1);
  });

  it("returns directly to active pool on cooldown expiry with 'half' decay strategy (no probe)", () => {
    let clock = 2_000_000;
    const cb = new ModelCircuitBreaker(() => clock);
    const policy: CircuitBreakerPolicy = {
      failureThreshold: 4,
      cooldownMs: 10_000,
      decayStrategy: "half",
    };
    const modelKey = "openai/gpt-5.2-codex";

    for (let i = 0; i < 4; i++) {
      cb.recordFailure(modelKey, "502", policy);
    }
    assert.equal(cb.getOpenCount(), 1);

    // Advance exactly to cooldown expiry
    clock += 10_000;
    assert.equal(cb.getOpenCount(), 0);

    const avail = cb.checkAvailability(modelKey, policy);
    assert.equal(avail.available, true);
    assert.equal(avail.reenteredFromCooldown, true);
    assert.equal(avail.previousFailures, 4);
    assert.equal(avail.consecutiveFailures, 2); // floor(4/2) = 2

    // Next real request fails once: 2 -> 3 (< 4, buffered, does NOT immediately trip)
    const f1 = cb.recordFailure(modelKey, "502", policy);
    assert.equal(f1.tripped, false);
    assert.equal(f1.consecutiveFailures, 3);

    // Fails a second time: 3 -> 4 (re-trips!)
    const f2 = cb.recordFailure(modelKey, "502", policy);
    assert.equal(f2.tripped, true);
    assert.equal(f2.consecutiveFailures, 4);

    // Expire again and succeed: consecutiveFailures resets to 0
    clock += 10_000;
    cb.checkAvailability(modelKey, policy);
    cb.recordSuccess(modelKey);
    assert.equal(cb.getState(modelKey)?.consecutiveFailures, 0);
    assert.equal(cb.getState(modelKey)?.openUntil, null);
  });

  it("supports 'threshold-edge' decay strategy (re-opens on single failure after re-entry)", () => {
    let clock = 3_000_000;
    const cb = new ModelCircuitBreaker(() => clock);
    const policy: CircuitBreakerPolicy = {
      failureThreshold: 3,
      cooldownMs: 5_000,
      decayStrategy: "threshold-edge",
    };
    const modelKey = "google/gemini-2.5-pro";

    cb.recordFailure(modelKey, "err", policy);
    cb.recordFailure(modelKey, "err", policy);
    cb.recordFailure(modelKey, "err", policy);
    assert.equal(cb.getOpenCount(), 1);

    clock += 5_000;
    const avail = cb.checkAvailability(modelKey, policy);
    assert.equal(avail.available, true);
    assert.equal(avail.reenteredFromCooldown, true);
    assert.equal(avail.consecutiveFailures, 2); // threshold - 1

    // Single failure immediately re-trips circuit
    const reTrip = cb.recordFailure(modelKey, "still failing", policy);
    assert.equal(reTrip.tripped, true);
    assert.equal(reTrip.consecutiveFailures, 3);
  });

  it("decays failures with reset and keeps cooldown history across groups", () => {
    let clock = 0;
    const cb = new ModelCircuitBreaker(() => clock);
    const policy: CircuitBreakerPolicy = { failureThreshold: 2, cooldownMs: 60_000, decayStrategy: "reset" };
    assert.equal(cb.recordFailure("a", "503", policy).tripped, false);
    assert.equal(cb.recordFailure("a", "503", policy).cooldownMs, 60_000);
    assert.equal(cb.recordFailure("a", "late failure", policy).tripped, false);
    clock += 60_000;
    const shorter = { ...policy, cooldownMs: 1_000 };
    assert.equal(cb.checkAvailability("a", shorter).consecutiveFailures, 0);
    assert.equal(cb.recordFailure("a", "503", shorter).tripped, false);
    assert.equal(cb.recordFailure("a", "503", shorter).cooldownMs, 120_000);
    assert.equal(cb.recordFailure("b", "503", { ...shorter, failureThreshold: 1 }).cooldownMs, 1_000);
    assert.equal(cb.recordFailure("c", "503", { ...shorter, failureThreshold: 1, cooldownMs: 9_000_000 }).cooldownMs, 1_800_000);
  });

  it("increases cooldown after each trip, caps it at 30 minutes, and resets after success", () => {
    let clock = 5_000_000;
    const cb = new ModelCircuitBreaker(() => clock);
    const policy: CircuitBreakerPolicy = {
      failureThreshold: 1,
      cooldownMs: 10_000,
      decayStrategy: "half",
    };
    const durations: number[] = [];

    for (let trip = 0; trip < 16; trip += 1) {
      const result = cb.recordFailure("provider/model", "unavailable", policy);
      assert.equal(result.tripped, true);
      durations.push(result.cooldownMs);
      clock = result.openUntil!;
    }

    assert.deepEqual(durations.slice(0, 4), [10_000, 20_000, 40_000, 80_000]);
    assert.equal(durations.at(-1), 30 * 60_000);
    assert.ok(durations.every((duration, index) => index === 0 || duration >= durations[index - 1]!));

    cb.recordSuccess("provider/model");
    const afterSuccess = cb.recordFailure("provider/model", "unavailable", policy);
    assert.equal(afterSuccess.cooldownMs, 10_000);
  });

  it("admits one real half-open probe, retries after cancellation, and caps closed concurrency", () => {
    let clock = 6_000_000;
    const cb = new ModelCircuitBreaker(() => clock);
    const policy: CircuitBreakerPolicy = {
      failureThreshold: 2,
      cooldownMs: 1_000,
      decayStrategy: "half",
    };
    cb.recordFailure("provider/model", "unavailable", policy);
    const opened = cb.recordFailure("provider/model", "unavailable", policy);
    assert.equal(opened.tripped, true);

    clock = opened.openUntil!;
    const inspection = cb.checkAvailability("provider/model", policy);
    assert.equal(inspection.available, true);
    assert.equal(cb.getState("provider/model")?.openUntil, opened.openUntil);

    const probe = cb.acquire("provider/model", policy);
    assert.equal(probe.available, true);
    if (!probe.available) return;
    assert.equal(probe.reenteredFromCooldown, true);
    const blockedProbe = cb.acquire("provider/model", policy);
    assert.equal(blockedProbe.available, false);
    probe.release();

    const retryProbe = cb.acquire("provider/model", policy);
    assert.equal(retryProbe.available, true);
    if (!retryProbe.available) return;
    assert.equal(retryProbe.reenteredFromCooldown, true);
    retryProbe.success();

    const first = cb.acquire("provider/model", policy);
    const second = cb.acquire("provider/model", policy);
    const overLimit = cb.acquire("provider/model", policy);
    assert.equal(first.available, true);
    assert.equal(second.available, true);
    assert.equal(overLimit.available, false);
    if (first.available) first.release();
    if (second.available) second.release();
  });

  it("ignores a late success after another admitted request opens the circuit", () => {
    const cb = new ModelCircuitBreaker();
    const policy: CircuitBreakerPolicy = {
      failureThreshold: 2,
      cooldownMs: 1_000,
      decayStrategy: "half",
    };
    const late = cb.acquire("provider/model", policy);
    const failure1 = cb.acquire("provider/model", policy);
    assert.equal(late.available, true);
    assert.equal(failure1.available, true);
    if (!late.available || !failure1.available) return;

    failure1.failure("failure one");
    const failure2 = cb.acquire("provider/model", policy);
    assert.equal(failure2.available, true);
    if (!failure2.available) return;
    const trip = failure2.failure("failure two");
    assert.equal(trip.tripped, true);
    const openUntil = cb.getState("provider/model")?.openUntil;
    late.success();
    assert.equal(cb.getState("provider/model")?.openUntil, openUntil);
    assert.equal(cb.getOpenCount(), 1);
  });
});
