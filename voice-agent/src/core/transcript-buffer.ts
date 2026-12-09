import type { AgoraClient, Segment } from "./agora-client.ts";

/**
 * Junta los enunciados finales y los manda en lotes (cada `intervalMs` o al llegar a
 * `maxBatch`). Si Ágora no responde, reintenta sin perder orden; la clave de cada
 * segmento hace que un reenvío no duplique la transcripción.
 */
export class TranscriptBuffer {
  private readonly client: Pick<AgoraClient, "transcript">;
  private readonly maxBatch: number;
  private readonly maxQueued: number;
  private queue: Segment[] = [];
  private timer: ReturnType<typeof setInterval> | undefined;
  private flushing: Promise<void> | null = null;
  dropped = 0;
  sent = 0;

  constructor(client: Pick<AgoraClient, "transcript">, options: { intervalMs?: number; maxBatch?: number; maxQueued?: number } = {}) {
    this.client = client;
    this.maxBatch = options.maxBatch ?? 20;
    this.maxQueued = options.maxQueued ?? 2000;
    if (options.intervalMs !== 0) {
      this.timer = setInterval(() => void this.flush().catch(() => undefined), options.intervalMs ?? 2000);
      this.timer.unref?.();
    }
  }

  add(segment: Segment): void {
    if (!segment.text.trim()) return;
    this.queue.push({ ...segment, key: segment.key ?? `${segment.speakerIdentity}:${segment.startMs ?? Date.now()}` });
    if (this.queue.length > this.maxQueued) {
      this.dropped += this.queue.length - this.maxQueued;
      this.queue = this.queue.slice(-this.maxQueued);
    }
    if (this.queue.length >= this.maxBatch) void this.flush().catch(() => undefined);
  }

  get pending(): number {
    return this.queue.length;
  }

  async flush(): Promise<void> {
    if (this.flushing) return this.flushing;
    this.flushing = (async () => {
      try {
        while (this.queue.length) {
          const batch = this.queue.slice(0, this.maxBatch);
          await this.client.transcript(batch);
          this.queue = this.queue.slice(batch.length);
          this.sent += batch.length;
        }
      } finally {
        this.flushing = null;
      }
    })();
    return this.flushing;
  }

  async close(): Promise<void> {
    clearInterval(this.timer);
    await this.flush().catch(() => undefined);
  }
}
