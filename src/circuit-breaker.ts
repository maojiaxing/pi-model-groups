import type { CircuitBreakerPolicy, DecayStrategy } from "./types.js";

const MAX_COOLDOWN_MS = 30 * 60_000;

export interface ModelCircuitState {
  modelKey: string;
  consecutiveFailures: number;
  openUntil: number | null;
  lastError?: string;
  lastFailureAt?: number;
  lastSuccessAt?: number;
  totalFailures: number;
  totalTrips: number;
  cooldownLevel: number;
  lastCooldownMs: number;
  generation: number;
  halfOpenInFlight: boolean;
  halfOpenPending: boolean;
}

export interface AvailabilityResult {
  available: boolean;
  reenteredFromCooldown: boolean;
  consecutiveFailures: number;
  previousFailures?: number;
  remainingMs: number;
  openUntil: number | null;
  generation: number;
}

export interface RecordFailureResult {
  tripped: boolean;
  consecutiveFailures: number;
  openUntil: number | null;
  cooldownMs: number;
}

export interface OpenCircuitSummary {
  modelKey: string;
  remainingMs: number;
  openUntil: number;
  consecutiveFailures: number;
  lastError?: string;
}

export type CircuitAdmission =
  | {
      available: true;
      reenteredFromCooldown: boolean;
      generation: number;
      success: () => void;
      failure: (errorMessage: string) => RecordFailureResult;
      release: () => void;
    }
  | {
      available: false;
      remainingMs: number;
      halfOpen: boolean;
      inFlight: boolean;
    };

export function computeDecayedFailures(
  consecutiveFailures: number,
  failureThreshold: number,
  strategy: DecayStrategy,
): number {
  const maxActiveFailures = Math.max(0, failureThreshold - 1);
  switch (strategy) {
    case "reset":
      return 0;
    case "threshold-edge":
      return maxActiveFailures;
    case "half":
    default:
      return Math.min(Math.floor(consecutiveFailures / 2), maxActiveFailures);
  }
}

export function computeCooldownMs(baseCooldownMs: number, cooldownLevel: number): number {
  const base = Math.min(MAX_COOLDOWN_MS, Math.max(0, baseCooldownMs));
  const level = Math.max(0, Math.floor(cooldownLevel));
  return Math.min(MAX_COOLDOWN_MS, base * 2 ** Math.min(level, 30));
}

export class ModelCircuitBreaker {
  private readonly states = new Map<string, ModelCircuitState>();
  private readonly inFlight = new Map<string, Map<number, number>>();
  private readonly generationCounters = new Map<string, number>();
  private readonly now: () => number;

  constructor(now: () => number = () => Date.now()) {
    this.now = now;
  }

  private getOrCreate(modelKey: string): ModelCircuitState {
    let state = this.states.get(modelKey);
    if (!state) {
      state = {
        modelKey,
        consecutiveFailures: 0,
        openUntil: null,
        totalFailures: 0,
        totalTrips: 0,
        cooldownLevel: 0,
        lastCooldownMs: 0,
        generation: this.generationCounters.get(modelKey) ?? 0,
        halfOpenInFlight: false,
        halfOpenPending: false,
      };
      this.states.set(modelKey, state);
    }
    return state;
  }

  private currentGeneration(modelKey: string): number {
    return this.states.get(modelKey)?.generation ?? this.generationCounters.get(modelKey) ?? 0;
  }

  private bumpGeneration(modelKey: string, state: ModelCircuitState): void {
    state.generation += 1;
    this.generationCounters.set(modelKey, state.generation);
  }

  private inFlightCount(modelKey: string, generation: number): number {
    return this.inFlight.get(modelKey)?.get(generation) ?? 0;
  }

  private finishAttempt(modelKey: string, generation: number): void {
    const generations = this.inFlight.get(modelKey);
    const count = generations?.get(generation) ?? 0;
    if (count <= 1) generations?.delete(generation);
    else generations?.set(generation, count - 1);
    if (generations?.size === 0) this.inFlight.delete(modelKey);

    const state = this.states.get(modelKey);
    if (state?.generation === generation && state.halfOpenInFlight) {
      state.halfOpenInFlight = false;
    }
  }

  private admit(
    modelKey: string,
    policy: CircuitBreakerPolicy,
    reenteredFromCooldown: boolean,
    generation: number,
  ): CircuitAdmission {
    const generations = this.inFlight.get(modelKey) ?? new Map<number, number>();
    generations.set(generation, (generations.get(generation) ?? 0) + 1);
    this.inFlight.set(modelKey, generations);
    let completed = false;
    const release = () => {
      if (completed) return;
      completed = true;
      this.finishAttempt(modelKey, generation);
    };
    return {
      available: true,
      reenteredFromCooldown,
      generation,
      success: () => {
        if (completed) return;
        completed = true;
        this.finishAttempt(modelKey, generation);
        this.recordSuccessForGeneration(modelKey, generation);
      },
      failure: (errorMessage) => {
        if (completed) {
          return {
            tripped: false,
            consecutiveFailures: this.states.get(modelKey)?.consecutiveFailures ?? 0,
            openUntil: this.states.get(modelKey)?.openUntil ?? null,
            cooldownMs: computeCooldownMs(policy.cooldownMs, 0),
          };
        }
        completed = true;
        this.finishAttempt(modelKey, generation);
        return this.recordFailureForGeneration(modelKey, errorMessage, policy, generation);
      },
      release,
    };
  }

  acquire(modelKey: string, policy: CircuitBreakerPolicy): CircuitAdmission {
    const state = this.states.get(modelKey);
    if (state?.openUntil !== null && state?.openUntil !== undefined) {
      const now = this.now();
      if (now < state.openUntil) {
        return {
          available: false,
          remainingMs: state.openUntil - now,
          halfOpen: false,
          inFlight: false,
        };
      }

      const previousFailures = state.consecutiveFailures;
      state.openUntil = null;
      this.bumpGeneration(modelKey, state);
      state.consecutiveFailures = computeDecayedFailures(
        previousFailures,
        policy.failureThreshold,
        policy.decayStrategy,
      );
      state.halfOpenInFlight = true;
      state.halfOpenPending = true;
      return this.admit(modelKey, policy, true, state.generation);
    }

    if (state?.halfOpenPending) {
      if (state.halfOpenInFlight) {
        return { available: false, remainingMs: 0, halfOpen: true, inFlight: true };
      }
      state.halfOpenInFlight = true;
      return this.admit(modelKey, policy, true, state.generation);
    }

    if (state?.halfOpenInFlight) {
      return { available: false, remainingMs: 0, halfOpen: true, inFlight: true };
    }

    const generation = this.currentGeneration(modelKey);
    if (this.inFlightCount(modelKey, generation) >= Math.max(1, policy.failureThreshold)) {
      return { available: false, remainingMs: 0, halfOpen: false, inFlight: true };
    }
    return this.admit(modelKey, policy, false, generation);
  }

  checkAvailability(modelKey: string, policy: CircuitBreakerPolicy): AvailabilityResult {
    const state = this.states.get(modelKey);
    if (!state) {
      return {
        available: true,
        reenteredFromCooldown: false,
        consecutiveFailures: 0,
        remainingMs: 0,
        openUntil: null,
        generation: 0,
      };
    }

    if (state.openUntil !== null) {
      const currentTime = this.now();
      if (currentTime < state.openUntil) {
        return {
          available: false,
          reenteredFromCooldown: false,
          consecutiveFailures: state.consecutiveFailures,
          remainingMs: state.openUntil - currentTime,
          openUntil: state.openUntil,
          generation: state.generation,
        };
      }
      const previousFailures = state.consecutiveFailures;
      return {
        available: !state.halfOpenInFlight,
        reenteredFromCooldown: true,
        previousFailures,
        consecutiveFailures: computeDecayedFailures(
          previousFailures,
          policy.failureThreshold,
          policy.decayStrategy,
        ),
        remainingMs: 0,
        openUntil: null,
        generation: state.generation + 1,
      };
    }

    return {
      available: !state.halfOpenInFlight,
      reenteredFromCooldown: state.halfOpenPending,
      consecutiveFailures: state.consecutiveFailures,
      remainingMs: 0,
      openUntil: null,
      generation: state.generation,
    };
  }

  recordSuccess(modelKey: string): void {
    const state = this.getOrCreate(modelKey);
    state.consecutiveFailures = 0;
    state.openUntil = null;
    state.halfOpenInFlight = false;
    state.halfOpenPending = false;
    state.cooldownLevel = 0;
    state.lastCooldownMs = 0;
    state.lastSuccessAt = this.now();
  }

  recordSuccessForGeneration(modelKey: string, generation: number): void {
    if (this.currentGeneration(modelKey) === generation) this.recordSuccess(modelKey);
  }

  releaseAttempt(modelKey: string, generation: number): void {
    this.finishAttempt(modelKey, generation);
  }

  recordFailure(
    modelKey: string,
    errorMessage: string,
    policy: CircuitBreakerPolicy,
  ): RecordFailureResult {
    return this.recordFailureForGeneration(modelKey, errorMessage, policy);
  }

  recordFailureForGeneration(
    modelKey: string,
    errorMessage: string,
    policy: CircuitBreakerPolicy,
    generation?: number,
  ): RecordFailureResult {
    const state = this.getOrCreate(modelKey);
    if (generation !== undefined && state.generation !== generation) {
      return {
        tripped: false,
        consecutiveFailures: state.consecutiveFailures,
        openUntil: state.openUntil,
        cooldownMs: computeCooldownMs(policy.cooldownMs, state.cooldownLevel),
      };
    }

    const currentTime = this.now();
    if (state.openUntil !== null && currentTime < state.openUntil) {
      return { tripped: false, consecutiveFailures: state.consecutiveFailures,
        openUntil: state.openUntil, cooldownMs: state.lastCooldownMs };
    }
    if (state.openUntil !== null && currentTime >= state.openUntil) {
      state.openUntil = null;
      state.halfOpenInFlight = false;
      state.halfOpenPending = false;
      state.consecutiveFailures = computeDecayedFailures(
        state.consecutiveFailures,
        policy.failureThreshold,
        policy.decayStrategy,
      );
    }

    state.consecutiveFailures += 1;
    state.totalFailures += 1;
    state.lastFailureAt = currentTime;
    state.lastError = errorMessage;
    state.halfOpenInFlight = false;
    state.halfOpenPending = false;

    if (state.consecutiveFailures >= policy.failureThreshold) {
      const cooldownMs = Math.min(MAX_COOLDOWN_MS, Math.max(
        computeCooldownMs(policy.cooldownMs, state.cooldownLevel),
        state.lastCooldownMs * 2,
      ));
      state.lastCooldownMs = cooldownMs;
      state.cooldownLevel += 1;
      state.openUntil = currentTime + cooldownMs;
      this.bumpGeneration(modelKey, state);
      state.totalTrips += 1;
      return {
        tripped: true,
        consecutiveFailures: state.consecutiveFailures,
        openUntil: state.openUntil,
        cooldownMs,
      };
    }

    return {
      tripped: false,
      consecutiveFailures: state.consecutiveFailures,
      openUntil: state.openUntil,
      cooldownMs: computeCooldownMs(policy.cooldownMs, state.cooldownLevel),
    };
  }

  getOpenModels(atTime: number = this.now()): OpenCircuitSummary[] {
    const open: OpenCircuitSummary[] = [];
    for (const state of this.states.values()) {
      if (state.openUntil !== null && atTime < state.openUntil) {
        open.push({
          modelKey: state.modelKey,
          remainingMs: state.openUntil - atTime,
          openUntil: state.openUntil,
          consecutiveFailures: state.consecutiveFailures,
          lastError: state.lastError,
        });
      }
    }
    return open;
  }

  getOpenCount(atTime: number = this.now()): number {
    let count = 0;
    for (const state of this.states.values()) {
      if (state.openUntil !== null && atTime < state.openUntil) count += 1;
    }
    return count;
  }

  getNextExpiryMs(atTime: number = this.now()): number | null {
    let minRemaining: number | null = null;
    for (const state of this.states.values()) {
      if (state.openUntil !== null && atTime < state.openUntil) {
        const remaining = state.openUntil - atTime;
        if (minRemaining === null || remaining < minRemaining) minRemaining = remaining;
      }
    }
    return minRemaining;
  }

  getState(modelKey: string): Readonly<ModelCircuitState> | undefined {
    const state = this.states.get(modelKey);
    return state ? { ...state } : undefined;
  }

  reset(modelKey?: string): void {
    if (modelKey) {
      this.generationCounters.set(modelKey, this.currentGeneration(modelKey) + 1);
      this.states.delete(modelKey);
      this.inFlight.delete(modelKey);
    } else {
      const keys = new Set([
        ...this.states.keys(),
        ...this.inFlight.keys(),
        ...this.generationCounters.keys(),
      ]);
      for (const key of keys) this.generationCounters.set(key, this.currentGeneration(key) + 1);
      this.states.clear();
      this.inFlight.clear();
    }
  }
}
