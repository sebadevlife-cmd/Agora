import { AgoraClient, type FetchLike, type TurnResult, type WorkerContext } from "./agora-client.ts";
import { TurnGate } from "./addressing.ts";
import type { DispatchMetadata } from "./metadata.ts";
import { TranscriptBuffer } from "./transcript-buffer.ts";

export interface Utterance {
  speakerIdentity: string;
  speakerName: string;
  text: string;
  /** ms desde que el agente entró a la reunión. */
  startMs: number;
  endMs: number;
}

export interface BrainIO {
  /** Habla en la reunión (TTS). */
  say(text: string): Promise<void>;
  log?(message: string, data?: Record<string, unknown>): void;
}

/**
 * Lógica del agente en la reunión, sin LiveKit: el worker real le pasa enunciados finales
 * del STT y le da una función para hablar; el arnés de prueba hace lo mismo con un guion.
 *
 * - Escriba: se presenta, transcribe todo (por hablante) y no responde.
 * - Especialista: sólo responde si lo nombran o con push-to-talk; la respuesta la arma
 *   Ágora (mismas herramientas, permisos y aprobaciones que en el chat).
 */
export class MeetingBrain {
  readonly meta: DispatchMetadata;
  readonly client: AgoraClient;
  readonly buffer: TranscriptBuffer;
  private readonly io: BrainIO;
  private gate: TurnGate;
  context: WorkerContext | null = null;
  private busy: Promise<void> = Promise.resolve();
  answered = 0;

  constructor(meta: DispatchMetadata, io: BrainIO, options: { fetch?: FetchLike; flushIntervalMs?: number } = {}) {
    this.meta = meta;
    this.io = io;
    this.client = new AgoraClient(meta, options.fetch);
    this.buffer = new TranscriptBuffer(this.client, { intervalMs: options.flushIntervalMs ?? 2000 });
    this.gate = new TurnGate({ agentId: meta.agentId, agentName: meta.agentName, policy: meta.policy });
  }

  get transcribes(): boolean {
    return this.meta.role === "scribe" && (this.context?.settings.transcriptionEnabled ?? true);
  }

  async start(): Promise<WorkerContext> {
    this.context = await this.client.context();
    this.gate = new TurnGate({ agentId: this.meta.agentId, agentName: this.context.agent.name, policy: this.context.settings.agentSpeakPolicy });
    await this.client.status("joined");
    if (this.meta.role === "scribe") {
      await this.io.say(`Hola, soy ${this.context.agent.name}. Voy a tomar nota de la reunión; la transcripción y el resumen quedan en la sala.`);
    } else {
      await this.io.say(`Hola, soy ${this.context.agent.name}. Si me necesitan, nómbrenme.`);
    }
    return this.context;
  }

  onData(topic: string | undefined, payload: Uint8Array | string, fromIdentity: string): void {
    this.gate.onData(topic, payload, fromIdentity);
  }

  /** Enunciado final del STT de un participante. */
  async onUtterance(utterance: Utterance): Promise<TurnResult | null> {
    const segment = { key: `${utterance.speakerIdentity}:${Math.round(utterance.startMs)}`, ...utterance };
    if (this.transcribes) this.buffer.add(segment);
    if (this.meta.role !== "specialist" || !this.gate.shouldRespond(utterance.text, utterance.speakerIdentity)) return null;
    // Un turno a la vez: si hablan dos veces seguidas, se responde en orden.
    let result: TurnResult | null = null;
    const run = this.busy.then(async () => {
      result = await this.answer(segment.key, utterance);
    });
    this.busy = run.catch(() => undefined);
    await run;
    return result;
  }

  private async answer(key: string, utterance: Utterance): Promise<TurnResult> {
    let result = await this.client.turn({ key, speakerIdentity: utterance.speakerIdentity, speakerName: utterance.speakerName, text: utterance.text, atMs: utterance.endMs });
    if (result.status === "pending") {
      await this.io.say(result.text);
      const deadline = Date.now() + 90_000;
      while (result.status === "pending" && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        result = await this.client.turnResult(result.jobId);
      }
    }
    if (result.text) await this.io.say(result.text);
    this.answered += 1;
    this.io.log?.("turno respondido", { status: result.status });
    return result;
  }

  async stop(reason?: string): Promise<void> {
    await this.buffer.close();
    await this.client.status(reason ? "failed" : "left", reason).catch(() => undefined);
  }
}
