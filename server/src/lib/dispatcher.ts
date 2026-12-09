import type { Db } from "./db.ts";
import { OUTBOX_CHANNEL, OUTBOX_COLUMNS, toStoredEvent, type OutboxRow, type StoredEvent } from "./outbox.ts";

export type EventListener = (event: StoredEvent) => void;

interface Subscription {
  roomId: string;
  cursor: bigint;
  listener: EventListener;
}

export interface DispatcherOptions {
  pollMs: number;
  batchSize?: number;
  onError?: (error: unknown) => void;
}

/**
 * Lee event_outbox y reparte los eventos a los suscriptores de cada sala.
 * LISTEN/NOTIFY despierta al despachador al instante; el sondeo periódico cubre
 * notificaciones perdidas o una conexión LISTEN caída. Cada suscripción lleva su
 * propio cursor, así que la reanudación (Last-Event-ID) y el envío en vivo son el
 * mismo camino.
 */
export class EventDispatcher {
  private readonly subs = new Set<Subscription>();
  private timer: NodeJS.Timeout | undefined;
  private unlisten: (() => Promise<void>) | undefined;
  private running = false;
  private pending = false;
  private stopped = false;

  constructor(
    private readonly db: Db,
    private readonly options: DispatcherOptions
  ) {}

  async start(): Promise<void> {
    this.stopped = false;
    try {
      this.unlisten = await this.db.listen(OUTBOX_CHANNEL, () => this.wake());
    } catch (error) {
      this.options.onError?.(error);
    }
    this.timer = setInterval(() => this.wake(), this.options.pollMs);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    this.subs.clear();
    await this.unlisten?.().catch(() => undefined);
    this.unlisten = undefined;
  }

  get subscriptionCount(): number {
    return this.subs.size;
  }

  /** Entrega los eventos de la sala con id > afterCursor, primero el atraso y después en vivo. */
  subscribe(roomId: string, afterCursor: string | bigint, listener: EventListener): () => void {
    const sub: Subscription = { roomId, cursor: BigInt(afterCursor), listener };
    this.subs.add(sub);
    this.wake();
    return () => {
      this.subs.delete(sub);
    };
  }

  wake(): void {
    if (this.stopped) return;
    if (this.running) {
      this.pending = true;
      return;
    }
    void this.run();
  }

  private async run(): Promise<void> {
    this.running = true;
    try {
      do {
        this.pending = false;
        await this.pollOnce();
      } while (this.pending && !this.stopped);
    } catch (error) {
      if (!this.stopped) this.options.onError?.(error);
    } finally {
      this.running = false;
    }
  }

  private async pollOnce(): Promise<void> {
    const batchSize = this.options.batchSize ?? 500;
    const subs = [...this.subs];
    if (!subs.length) return;
    const rooms = [...new Set(subs.map((sub) => sub.roomId))];
    let after = subs.reduce((min, sub) => (sub.cursor < min ? sub.cursor : min), subs[0]!.cursor);
    while (this.subs.size && !this.stopped) {
      const rows = await this.db.query<OutboxRow>(
        `SELECT ${OUTBOX_COLUMNS} FROM event_outbox
          WHERE room_id = ANY($1::uuid[]) AND id > $2
          ORDER BY id LIMIT $3`,
        [rooms, after.toString(), batchSize]
      );
      for (const row of rows) {
        const id = BigInt(row.id);
        after = id;
        const event = toStoredEvent(row);
        for (const sub of this.subs) {
          if (sub.roomId !== row.room_id || id <= sub.cursor) continue;
          sub.cursor = id;
          try {
            sub.listener(event);
          } catch (error) {
            this.options.onError?.(error);
          }
        }
      }
      if (rows.length < batchSize) return;
    }
  }
}
