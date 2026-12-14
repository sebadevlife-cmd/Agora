/**
 * Arnés sin LiveKit ni audio: hace de servidor LiveKit falso (Twirp + webhooks firmados) y
 * reproduce una reunión con guion contra un Ágora real, usando la misma lógica que el
 * worker (MeetingBrain). Sirve para probar dispatch, transcripción, turnos y minuta.
 *
 *   1. Levantá Ágora con LIVEKIT_URL=http://127.0.0.1:7880 LIVEKIT_API_KEY=devkey LIVEKIT_API_SECRET=secret
 *   2. node src/mock-harness.ts            (AGORA_URL, AGORA_EMAIL, AGORA_ROOM, AGORA_SPECIALIST opcionales)
 */
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { MeetingBrain, type Utterance } from "./core/brain.ts";
import { parseMetadata } from "./core/metadata.ts";
import { signWebhookBody } from "./core/livekit-jwt.ts";

const env = process.env;
const AGORA = (env.AGORA_URL ?? "http://127.0.0.1:4300").replace(/\/$/, "");
const PORT = Number(env.MOCK_LIVEKIT_PORT ?? 7880);
const API_KEY = env.LIVEKIT_API_KEY ?? "devkey";
const API_SECRET = env.LIVEKIT_API_SECRET ?? "secret";
const EMAIL = env.AGORA_EMAIL ?? "seba@estudionorte.test";
const ROOM_SLUG = env.AGORA_ROOM ?? "marketing";
const SPECIALIST = env.AGORA_SPECIALIST ?? "Clara";

const brains: MeetingBrain[] = [];
const say = (name: string) => async (text: string) => console.log(`  [voz] ${name}: ${text}`);

// --- LiveKit falso: sólo lo que Ágora usa --------------------------------------------
const server = createServer((request, response) => {
  let body = "";
  request.on("data", (chunk) => (body += chunk));
  request.on("end", () => {
    const method = request.url?.split("/").pop() ?? "";
    const input = body ? (JSON.parse(body) as Record<string, string>) : {};
    const send = (value: unknown) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(value));
    };
    if (method === "CreateDispatch") {
      const meta = parseMetadata(input.metadata);
      const brain = new MeetingBrain(meta, { say: say(meta.agentName), log: (m) => console.log(`  (${meta.agentName}) ${m}`) }, { flushIntervalMs: 500 });
      brains.push(brain);
      console.log(`- LiveKit: dispatch de ${meta.agentName} (${meta.role}) a ${input.room}`);
      void brain.start().catch((error) => console.error(`  ${meta.agentName} no pudo arrancar:`, error.message));
      return send({ id: `AD_${randomUUID().slice(0, 8)}`, agent_name: input.agent_name, room: input.room });
    }
    if (method === "ListParticipants") return send({ participants: [] });
    return send({});
  });
});

async function api(path: string, init: { method?: string; body?: unknown; cookie?: string } = {}) {
  const response = await fetch(`${AGORA}/api/v1${path}`, {
    method: init.method ?? "GET",
    headers: { ...(init.body ? { "content-type": "application/json" } : {}), ...(init.cookie ? { cookie: init.cookie } : {}) },
    ...(init.body ? { body: JSON.stringify(init.body) } : {})
  });
  const text = await response.text();
  if (response.status >= 400) throw new Error(`${init.method ?? "GET"} ${path} → ${response.status} ${text}`);
  return { data: text ? JSON.parse(text) : null, cookie: response.headers.get("set-cookie")?.split(";")[0] };
}

async function webhook(event: Record<string, unknown>) {
  const body = JSON.stringify({ id: `EV_${randomUUID()}`, createdAt: Math.floor(Date.now() / 1000), ...event });
  const response = await fetch(`${AGORA}/api/v1/meet/livekit/webhook`, {
    method: "POST",
    headers: { "content-type": "application/webhook+json", authorization: signWebhookBody(body, API_KEY, API_SECRET) },
    body
  });
  if (response.status >= 400) throw new Error(`webhook ${event.event} → ${response.status} ${await response.text()}`);
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  await new Promise<void>((resolve) => server.listen(PORT, "127.0.0.1", resolve));
  console.log(`LiveKit falso en http://127.0.0.1:${PORT} · Ágora en ${AGORA}`);

  const { cookie } = await api("/auth/dev-login", { method: "POST", body: { email: EMAIL } });
  const rooms = (await api("/rooms", { cookie })).data.rooms as Array<{ id: string; slug: string; name: string }>;
  const room = rooms.find((r) => r.slug === ROOM_SLUG) ?? rooms[0]!;
  const meet = (await api(`/rooms/${room.id}/meet`, { cookie })).data.meet;
  if (meet.provider !== "livekit") throw new Error("Ágora no está usando LiveKit: configurá LIVEKIT_URL/LIVEKIT_API_KEY/LIVEKIT_API_SECRET apuntando a este arnés.");
  const me = (await api("/auth/me", { cookie })).data as { user: { id: string; name: string } };
  const human = { identity: `human:${me.user.id}`, name: me.user.name };
  console.log(`Sala «${room.name}» → ${meet.roomName}`);

  await webhook({ event: "room_started", room: { sid: `RM_${randomUUID().slice(0, 8)}`, name: meet.roomName } });
  await webhook({ event: "participant_joined", room: { name: meet.roomName }, participant: { identity: human.identity, name: human.name } });

  await api(`/rooms/${room.id}/meet/agents`, { method: "POST", body: { role: "scribe" }, cookie });
  const members = (await api(`/rooms/${room.id}/members`, { cookie })).data.members as Array<{ principal: { type: string; id: string; name: string }; role: string }>;
  const specialist = members.find((m) => m.principal.type === "agent" && m.role === "agent" && m.principal.name.toLowerCase().startsWith(SPECIALIST.toLowerCase()));
  if (specialist) await api(`/rooms/${room.id}/meet/agents`, { method: "POST", body: { agentId: specialist.principal.id, role: "specialist" }, cookie });
  else console.log(`(no hay un agente «${SPECIALIST}» en la sala: sigo sólo con el Escriba)`);
  await wait(800);

  const script: Array<[string, string]> = [
    [human.name, "Bueno, arranquemos. Hoy revisamos la campaña de diciembre."],
    [human.name, "Decidimos mantener el presupuesto en 3000 euros para Meta."],
    [human.name, `${SPECIALIST}, ¿qué titular propondrías para el anuncio principal?`],
    [human.name, "Yo me encargo de pasarle los textos al diseñador para el viernes."],
    [human.name, "¿Hace falta revisar la segmentación por edad?"]
  ];
  let clock = 0;
  for (const [name, text] of script) {
    console.log(`- ${name}: ${text}`);
    const utterance: Utterance = { speakerIdentity: human.identity, speakerName: name, text, startMs: clock, endMs: clock + 4000 };
    clock += 5000;
    await Promise.all(brains.map((brain) => brain.onUtterance(utterance)));
  }
  for (const brain of brains) await brain.buffer.flush();

  await webhook({ event: "room_finished", room: { name: meet.roomName } });
  for (const brain of brains) await brain.stop();
  console.log("- Reunión terminada; esperando la minuta…");
  for (let i = 0; i < 40; i += 1) {
    const { session } = (await api(`/rooms/${room.id}/meet/transcript`, { cookie })).data;
    if (session?.finalizedAt) {
      console.log("Minuta lista:\n", JSON.stringify(session.summary, null, 2));
      break;
    }
    await wait(500);
  }
  server.close();
}

main().catch((error) => {
  console.error(error);
  server.close();
  process.exitCode = 1;
});
