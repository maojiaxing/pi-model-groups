import type {
  AssistantMessageEventLike,
  AssistantMessageEventStreamLike,
  AssistantMessageLike,
  CreateEventStreamFn,
  StreamSimpleFn,
} from "./types.js";

/**
 * Local spec-compliant implementation of Pi's AssistantMessageEventStream.
 * Used when @earendil-works/pi-ai is not synchronously loaded (e.g. unit tests).
 */
export class LocalAssistantMessageEventStream
  implements AssistantMessageEventStreamLike
{
  private readonly queue: AssistantMessageEventLike[] = [];
  private readonly waiting: Array<
    (value: IteratorResult<AssistantMessageEventLike>) => void
  > = [];
  private done = false;
  private finalResult: AssistantMessageLike | undefined;
  private readonly resultPromise: Promise<AssistantMessageLike>;
  private resolveResult!: (result: AssistantMessageLike) => void;

  constructor() {
    this.resultPromise = new Promise<AssistantMessageLike>((resolve) => {
      this.resolveResult = resolve;
    });
  }

  push(event: AssistantMessageEventLike): void {
    if (this.done) return;

    if (event.type === "done" && "message" in event && event.message) {
      this.finalResult = event.message as AssistantMessageLike;
      this.resolveResult(this.finalResult);
      this.done = true;
    } else if (event.type === "error" && "error" in event && event.error) {
      this.finalResult = event.error as AssistantMessageLike;
      this.resolveResult(this.finalResult);
      this.done = true;
    }

    const waiter = this.waiting.shift();
    if (waiter) {
      waiter({ value: event, done: false });
    } else {
      this.queue.push(event);
    }

    if (this.done) {
      this.flushWaitersDone();
    }
  }

  end(result?: AssistantMessageLike): void {
    if (result !== undefined && this.finalResult === undefined) {
      this.finalResult = result;
      this.resolveResult(result);
    }
    this.done = true;
    this.flushWaitersDone();
  }

  result(): Promise<AssistantMessageLike> {
    return this.resultPromise;
  }

  private flushWaitersDone(): void {
    while (this.waiting.length > 0) {
      const waiter = this.waiting.shift();
      waiter?.({ value: undefined as any, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<AssistantMessageEventLike> {
    return {
      next: (): Promise<IteratorResult<AssistantMessageEventLike>> => {
        if (this.queue.length > 0) {
          const event = this.queue.shift()!;
          return Promise.resolve({ value: event, done: false });
        }
        if (this.done) {
          return Promise.resolve({ value: undefined as any, done: true });
        }
        return new Promise((resolve) => {
          this.waiting.push(resolve);
        });
      },
    };
  }
}

export function createLocalEventStream(): AssistantMessageEventStreamLike {
  return new LocalAssistantMessageEventStream();
}

export interface PiAiRuntime {
  streamSimple: StreamSimpleFn;
  createAssistantMessageEventStream: CreateEventStreamFn;
}

let cachedRuntime: PiAiRuntime | null = null;
let loadingPromise: Promise<PiAiRuntime | null> | null = null;

async function tryImportPiAi(specifier: string): Promise<PiAiRuntime | null> {
  try {
    const mod = (await import(specifier)) as Record<string, unknown>;
    if (typeof mod.streamSimple === "function") {
      const createFn =
        typeof mod.createAssistantMessageEventStream === "function"
          ? (mod.createAssistantMessageEventStream as CreateEventStreamFn)
          : createLocalEventStream;
      return {
        streamSimple: mod.streamSimple as StreamSimpleFn,
        createAssistantMessageEventStream: createFn,
      };
    }
  } catch {
    // Package not present in this environment
  }
  return null;
}

/**
 * Loads @earendil-works/pi-ai (with fallback to @mariozechner/pi-ai for compatibility).
 * Safe to invoke eagerly at extension startup so runtime hooks stay synchronous.
 */
export function loadPiAiRuntime(): Promise<PiAiRuntime | null> {
  if (cachedRuntime) {
    return Promise.resolve(cachedRuntime);
  }
  if (!loadingPromise) {
    loadingPromise = (async () => {
      const primary = await tryImportPiAi("@earendil-works/pi-ai");
      if (primary) {
        cachedRuntime = primary;
        return primary;
      }
      const legacy = await tryImportPiAi("@mariozechner/pi-ai");
      if (legacy) {
        cachedRuntime = legacy;
        return legacy;
      }
      return null;
    })();
  }
  return loadingPromise;
}

export function getCachedPiAiRuntime(): PiAiRuntime | null {
  return cachedRuntime;
}
