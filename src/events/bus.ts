import { randomUUID } from "node:crypto";

/** A persisted+published lifecycle event. Mirrors the `events` table row. */
export interface EventRecord {
  id: string;
  type: string;
  ts: string;
  email_id: string | null;
  source: string;
  subject: string | null;
  data: Record<string, unknown>;
}

export type EventHandler = (event: EventRecord) => void | Promise<void>;

interface Subscription {
  types: Set<string> | null; // null = all
  handler: EventHandler;
}

/**
 * In-process pub/sub. `emit` awaits handlers sequentially to preserve
 * ordering; a throwing/rejecting handler is isolated and never breaks
 * the emitting hook or later handlers.
 */
export class EventBus {
  #subs = new Map<symbol, Subscription>();

  /** Subscribe to one or more event types, or "*" for everything. Returns an unsubscribe fn. */
  on(types: string | string[], handler: EventHandler): () => void {
    const set = Array.isArray(types) ? new Set(types) : types === "*" ? null : new Set([types]);
    const key = Symbol();
    this.#subs.set(key, { types: set, handler });
    return () => this.#subs.delete(key);
  }

  async emit(event: Omit<EventRecord, "id"> & { id?: string }): Promise<void> {
    const record: EventRecord = { id: event.id ?? `evt_${randomUUID().replace(/-/g, "")}`, ...event } as EventRecord;
    for (const { types, handler } of [...this.#subs.values()]) {
      if (types && !types.has(record.type)) continue;
      try {
        await handler(record);
      } catch {
        // Handler errors are isolated: log-free by contract, never propagate.
      }
    }
  }

  listenerCount(type?: string): number {
    if (!type) return this.#subs.size;
    let n = 0;
    for (const { types } of this.#subs.values()) if (!types || types.has(type)) n++;
    return n;
  }
}
