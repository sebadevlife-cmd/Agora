/** Cuándo habla un especialista: si lo nombran (política addressed) o con push-to-talk. */

export const PTT_TOPIC = "agora.ptt";

export const fold = (text: string) => text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * ¿Le hablan a este agente? Busca el nombre (o el primer nombre) como palabra suelta,
 * sin tildes ni mayúsculas, y descarta menciones en tercera persona obvias
 * ("invitá a Clara", "como dijo Clara").
 */
export function isAddressed(text: string, agentName: string): boolean {
  const folded = fold(text);
  const names = [...new Set([fold(agentName).trim(), fold(agentName).trim().split(/\s+/)[0]!])].filter((n) => n.length >= 2);
  for (const name of names) {
    const word = new RegExp(`(^|[^\\p{L}\\p{N}])${escape(name)}($|[^\\p{L}\\p{N}])`, "u");
    if (!word.test(folded)) continue;
    const thirdPerson = new RegExp(`\\b(invit\\w*|suma\\w*|como dijo|segun|le dije a|hablando de)\\s+(a\\s+)?${escape(name)}\\b`, "u");
    if (thirdPerson.test(folded)) continue;
    return true;
  }
  return false;
}

export interface PttMessage {
  agentId: string;
  active: boolean;
}

export function parsePtt(payload: Uint8Array | string): PttMessage | null {
  try {
    const value = JSON.parse(typeof payload === "string" ? payload : new TextDecoder().decode(payload)) as Partial<PttMessage>;
    return typeof value.agentId === "string" && typeof value.active === "boolean" ? { agentId: value.agentId, active: value.active } : null;
  } catch {
    return null;
  }
}

/**
 * Decide si responder a un enunciado final. Nunca responde a otros agentes (evita que
 * dos agentes se hablen en bucle) ni a sí mismo.
 */
export class TurnGate {
  private readonly agentId: string;
  private readonly agentName: string;
  private readonly policy: "addressed" | "push_to_talk";
  /** identity -> hasta cuándo vale el push-to-talk que activó esa persona. */
  private readonly ptt = new Map<string, number>();
  private readonly pttWindowMs: number;

  constructor(options: { agentId: string; agentName: string; policy: "addressed" | "push_to_talk"; pttWindowMs?: number }) {
    this.agentId = options.agentId;
    this.agentName = options.agentName;
    this.policy = options.policy;
    this.pttWindowMs = options.pttWindowMs ?? 20_000;
  }

  onData(topic: string | undefined, payload: Uint8Array | string, fromIdentity: string, now = Date.now()): void {
    if (topic !== PTT_TOPIC) return;
    const message = parsePtt(payload);
    if (!message || message.agentId !== this.agentId) return;
    if (message.active) this.ptt.set(fromIdentity, now + this.pttWindowMs);
    else this.ptt.set(fromIdentity, now + 3000); // al soltar, queda el enunciado en curso
  }

  shouldRespond(text: string, speakerIdentity: string, now = Date.now()): boolean {
    if (speakerIdentity.startsWith("agent:")) return false;
    const until = this.ptt.get(speakerIdentity);
    if (until && until >= now) {
      this.ptt.delete(speakerIdentity);
      return true;
    }
    if (this.policy === "push_to_talk") return false;
    return isAddressed(text, this.agentName);
  }
}
