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

  it("supports 'reset' decay strategy (full failureThreshold budget restored on expiry)", () => {
    let clock = 4_000_000;
    const cb = new ModelCircuitBreaker(() => clock);
    const policy: CircuitBreakerPolicy = {
      failureThreshold: 3,
      cooldownMs: 5_000,
      decayStrategy: "reset",
    };
    const modelKey = "anthropic/claude-opus-4-5";

    cb.recordFailure(modelKey, "err", policy);
    cb.recordFailure(modelKey, "err", policy);
    cb.recordFailure(modelKey, "err", policy);

    clock += 5_000;
    const avail = cb.checkAvailability(modelKey, policy);
    assert.equal(avail.available, true);
    assert.equal(avail.reenteredFromCooldown, true);
    assert.equal(avail.consecutiveFailures, 0);

    assert.equal(cb.recordFailure(modelKey, "err", policy).tripped, false);
    assert.equal(cb.recordFailure(modelKey, "err", policy).tripped, false);
    assert.equal(cb.recordFailure(modelKey, "err", policy).tripped, true);
  });
});
