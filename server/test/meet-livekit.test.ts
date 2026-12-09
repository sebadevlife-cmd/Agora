import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { MeetingBrain } from "../../voice-agent/src/core/brain.ts";
import type { FetchLike } from "../../voice-agent/src/core/agora-client.ts";
import { isAddressed, TurnGate } from "../../voice-agent/src/core/addressing.ts";
import { parseMetadata, type DispatchMetadata } from "../../voice-agent/src/core/metadata.ts";
import { resolveVoiceConfig } from "../../voice-agent/src/core/voice-config.ts";
import { runtimeOf } from "../src/modules/jobs/runtime.ts";
import { meetOf } from "../src/modules/meet/context.ts";
import { guestToken, readGuestToken } from "../src/modules/meet/guests.ts";
import { signWebhook } from "../src/modules/meet/livekit.ts";
import { heuristicSummary, parseDue } from "../src/modules/meet/summary.ts";
import { assembleTranscript, vttTime, type SegmentDto } from "../src/modules/meet/transcript.ts";
import { parseInvite } from "../src/modules/meet/trigger.ts";
import * as rooms from "../src/modules/rooms/service.ts";
import { createTestContext, type TestContext } from "./helpers.ts";
import { client, type RuntimeClient } from "./runtime-support.ts";

const LK = { LIVEKIT_URL: "ws://livekit.test", LIVEKIT_API_KEY: "devkey", LIVEKIT_API_SECRET: "secreto-livekit-de-prueba-1234" };
const saved: Record<string, string | undefined> = {};

let t: TestContext;
let seba: RuntimeClient;
let julia: RuntimeClient;
let vale: RuntimeClient;
const roomName = "agora-estudio-norte-forma";
const decode = (token: string) => JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString());

/** LiveKit falso: registra los dispatches y responde la API Twirp. */
const livekit = {
  dispatches: [] as Array<{ room: string; agent_name: string; metadata: string }>,
  calls: [] as string[],
  participants: null as null | Array<{ identity: string; name: string }>
};
const realFetch = globalThis.fetch;
const fakeFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  if (!url.startsWith("http://livekit.test/")) return realFetch(input, init);
  const method = url.split("/").pop()!;
  livekit.calls.push(method);
  const body = init?.body ? JSON.parse(String(init.body)) : {};
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
  if (method === "CreateDispatch") {
    livekit.dispatches.push(body);
    return json({ id: `AD_${livekit.dispatches.length}`, agent_name: body.agent_name, room: body.room });
  }
  if (method === "ListParticipants") return livekit.participants ? json({ participants: livekit.participants }) : json({ msg: "caído" }, 503);
  return json({});
});

/** El worker habla con Ágora por HTTP; acá, directo contra la app con inject. */
const injectFetch: FetchLike = async (url, init) => {
  const res = await t.app.inject({ method: init.method as "GET", url: url.replace(/^https?:\/\/[^/]+/, ""), headers: init.headers, ...(init.body ? { payload: init.body } : {}) });
  return { status: res.statusCode, text: async () => res.body };
};

async function webhook(event: Record<string, unknown>, secret = LK.LIVEKIT_API_SECRET) {
  const body = JSON.stringify({ id: `EV_${Math.random().toString(36).slice(2)}`, ...event });
  return t.app.inject({
    method: "POST", url: "/api/v1/meet/livekit/webhook",
    headers: { "content-type": "application/webhook+json", authorization: signWebhook(body, LK.LIVEKIT_API_KEY, secret) },
    payload: body
  });
}

const drain = () => runtimeOf(t.app.agora).queue.drain();
const events = async (type: string) => t.db.query<{ payload: any }>("SELECT payload FROM event_outbox WHERE room_id = $1 AND type = $2 ORDER BY id", [t.seed.rooms.forma, type]);

beforeAll(async () => {
  for (const [key, value] of Object.entries(LK)) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
  vi.stubGlobal("fetch", fakeFetch);
  t = await createTestContext();
  seba = client(t.app, await t.login("seba"));
  julia = client(t.app, await t.login("julia"));
  vale = client(t.app, await t.login("vale"));
  await rooms.addMembers(t.db, t.actor("seba"), t.seed.rooms.forma!, [{ type: "human", id: t.seed.users.vale!, role: "viewer" }]);
});

afterAll(async () => {
  await t.close();
  vi.unstubAllGlobals();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("Meet con LiveKit: tokens y permisos", () => {
  it("firma tokens por rol: editor publica, lectura sólo escucha", async () => {
    const editor = (await julia.get(`/rooms/${t.seed.rooms.forma}/meet`)).json().meet;
    expect(editor).toMatchObject({ provider: "livekit", roomName, can: { publish: true, inviteAgents: true, manage: false } });
    expect(decode(editor.token)).toMatchObject({
      sub: `human:${t.seed.users.julia}`, name: "Julia",
      video: { room: roomName, roomJoin: true, canPublish: true, canPublishData: true, canSubscribe: true, canUpdateOwnMetadata: false }
    });
    const viewer = (await vale.get(`/rooms/${t.seed.rooms.forma}/meet`)).json().meet;
    expect(viewer.can).toEqual({ publish: false, inviteAgents: false, manage: false });
    expect(decode(viewer.token).video).toMatchObject({ canPublish: false, canPublishData: false, canSubscribe: true });
    expect((await vale.post(`/rooms/${t.seed.rooms.forma}/meet/agents`, { role: "scribe" })).statusCode).toBe(403);
  });

  it("la privacidad la cambia sólo el dueño y grabar exige consentimiento", async () => {
    expect((await julia.put(`/rooms/${t.seed.rooms.forma}/meet/settings`, { scribeAutoJoin: true })).statusCode).toBe(403);
    const noConsent = await seba.put(`/rooms/${t.seed.rooms.forma}/meet/settings`, { recordingEnabled: true });
    expect(noConsent.statusCode).toBe(400);
    expect(noConsent.json().error.code).toBe("recording_consent_required");
    const ok = await seba.put(`/rooms/${t.seed.rooms.forma}/meet/settings`, { recordingEnabled: true, recordingConsent: true, retentionDays: 30 });
    expect(ok.json().settings).toMatchObject({ recordingEnabled: true, retentionDays: 30, transcriptionEnabled: true });
    expect(ok.json().settings.recordingConsentAt).toBeTruthy();
    // Sin Egress configurado, la grabación no arranca pero el pedido se explica.
    await seba.put(`/rooms/${t.seed.rooms.forma}/meet/settings`, { recordingEnabled: false });
  });
});

describe("Webhooks de LiveKit", () => {
  it("rechaza firmas inválidas y cuerpos alterados", async () => {
    expect((await webhook({ event: "room_started", room: { name: roomName } }, "otro-secreto-cualquiera-123")).statusCode).toBe(401);
    const body = JSON.stringify({ event: "room_started", room: { name: roomName } });
    const res = await t.app.inject({
      method: "POST", url: "/api/v1/meet/livekit/webhook",
      headers: { "content-type": "application/webhook+json", authorization: signWebhook(body, LK.LIVEKIT_API_KEY, LK.LIVEKIT_API_SECRET) },
      payload: body.replace("room_started", "room_finished")
    });
    expect(res.statusCode).toBe(401);
    expect((await t.app.inject({ method: "POST", url: "/api/v1/meet/livekit/webhook", payload: body, headers: { "content-type": "application/json" } })).statusCode).toBe(401);
  });

  it("presencia por webhooks (con invitados) y eventos de la sala, sin duplicar reintentos", async () => {
    expect((await webhook({ event: "room_started", room: { sid: "RM_1", name: roomName } })).json()).toMatchObject({ handled: true });
    const joined = { id: "EV_fijo", event: "participant_joined", room: { sid: "RM_1", name: roomName }, participant: { identity: `human:${t.seed.users.seba}`, name: "Seba" } };
    await webhook(joined);
    expect((await webhook(joined)).json()).toMatchObject({ handled: false, reason: "duplicate" });
    await webhook({ event: "participant_joined", room: { name: roomName }, participant: { identity: "guest:abc:1234", name: "Marta (invitado)" } });

    const meet = (await julia.get(`/rooms/${t.seed.rooms.forma}/meet`)).json().meet;
    expect(meet.participantsSource).toBe("webhook");
    expect(meet.participants).toEqual([
      expect.objectContaining({ identity: `human:${t.seed.users.seba}`, kind: "human", person: expect.objectContaining({ name: "Seba" }) }),
      expect.objectContaining({ identity: "guest:abc:1234", kind: "guest", name: "Marta (invitado)", person: null })
    ]);
    expect(meet.session).toMatchObject({ status: "active", transcribing: true });
    expect(await events("meet.started")).toHaveLength(1);
    expect(await events("meet.participant_joined")).toHaveLength(2);

    await webhook({ event: "participant_left", room: { name: roomName }, participant: { identity: "guest:abc:1234" } });
    expect((await events("meet.participant_left")).at(-1)!.payload).toMatchObject({ identity: "guest:abc:1234" });

    // Con el servidor de LiveKit disponible, la lista viene de él.
    livekit.participants = [{ identity: `human:${t.seed.users.seba}`, name: "Seba" }];
    expect((await julia.get(`/rooms/${t.seed.rooms.forma}/meet`)).json().meet.participantsSource).toBe("provider");
    livekit.participants = null;

    const snapshot = (await julia.get(`/rooms/${t.seed.rooms.forma}/snapshot`)).json().snapshot;
    expect(snapshot.meet).toMatchObject({ provider: "livekit", session: { status: "active" } });
  });
});

describe("Invitados externos", () => {
  it("enlace firmado que vence, con permisos acotados y revocable", async () => {
    expect((await vale.post(`/rooms/${t.seed.rooms.forma}/meet/guests`, {})).statusCode).toBe(403);
    const created = await julia.post(`/rooms/${t.seed.rooms.forma}/meet/guests`, { label: "Proveedor", expiresInHours: 2, canPublish: false });
    expect(created.statusCode).toBe(201);
    const { link } = created.json();
    expect(link.url).toContain("/invitado.html#");

    const join = await t.app.inject({ method: "POST", url: "/api/v1/meet/guest/join", payload: { token: link.token, displayName: "Marta" } });
    expect(join.statusCode).toBe(200);
    const claims = decode(join.json().meet.token);
    expect(claims.sub).toMatch(new RegExp(`^guest:${link.id}:`));
    expect(claims.name).toBe("Marta (invitado)");
    expect(claims.video).toMatchObject({ room: roomName, canPublish: false, canPublishData: false, canSubscribe: true });
    expect(claims.exp - claims.nbf).toBeLessThanOrEqual(3600);

    const tampered = link.token.replace(/.$/, (c: string) => (c === "A" ? "B" : "A"));
    expect((await t.app.inject({ method: "POST", url: "/api/v1/meet/guest/join", payload: { token: tampered, displayName: "X" } })).statusCode).toBe(403);

    // Vencido: el mismo token, dos horas y un minuto después.
    const secret = meetOf(t.app.agora).env.guestSecret;
    expect(() => readGuestToken(secret, link.token, Date.now() + 2 * 3_600_000 + 60_000)).toThrow(expect.objectContaining({ statusCode: 410 }));
    const expired = guestToken(secret, link.id, new Date(Date.now() - 1000));
    const res = await t.app.inject({ method: "POST", url: "/api/v1/meet/guest/join", payload: { token: expired, displayName: "Marta" } });
    expect(res.statusCode).toBe(410);
    expect(res.json().error.code).toBe("guest_link_expired");

    expect((await julia.delete(`/rooms/${t.seed.rooms.forma}/meet/guests/${link.id}`)).statusCode).toBe(200);
    expect((await t.app.inject({ method: "POST", url: "/api/v1/meet/guest/join", payload: { token: link.token, displayName: "Marta" } })).statusCode).toBe(403);
  });
});

describe("Agentes en la reunión", () => {
  const brains: MeetingBrain[] = [];
  const spoken: string[] = [];
  let scribeMeta: DispatchMetadata;
  let claraMeta: DispatchMetadata;

  it("despacha al Escriba y a Clara con metadata y token de servicio acotado", async () => {
    const scribe = await julia.post(`/rooms/${t.seed.rooms.forma}/meet/agents`, { role: "scribe" });
    expect(scribe.statusCode).toBe(201);
    expect((await julia.post(`/rooms/${t.seed.rooms.forma}/meet/agents`, { role: "scribe" })).statusCode).toBe(200);
    const clara = await julia.post(`/rooms/${t.seed.rooms.forma}/meet/agents`, { agentId: t.seed.agents.clara, role: "specialist" });
    expect(clara.statusCode).toBe(201);
    expect((await julia.post(`/rooms/${t.seed.rooms.forma}/meet/agents`, { agentId: t.seed.agents.leo, role: "specialist" })).json().error.code).toBe("agent_not_in_room");

    expect(livekit.dispatches).toHaveLength(2);
    expect(livekit.dispatches.every((d) => d.room === roomName && d.agent_name === "agora-voice")).toBe(true);
    scribeMeta = parseMetadata(livekit.dispatches[0]!.metadata);
    claraMeta = parseMetadata(livekit.dispatches[1]!.metadata);
    expect(scribeMeta).toMatchObject({ orgId: t.seed.orgId, roomId: t.seed.rooms.forma, role: "scribe", agentName: "Escriba", livekitRoom: roomName, policy: "addressed" });
    expect(claraMeta).toMatchObject({ agentId: t.seed.agents.clara, role: "specialist", agentName: "Clara" });
    expect(scribeMeta.token).toMatch(/^agsvc_/);
    expect((await events("meet.agent_invited"))).toHaveLength(2);

    // El token del Escriba no puede pedir turnos de voz; sin token, nada.
    const turn = await t.app.inject({ method: "POST", url: "/api/v1/meet/worker/turn", headers: { authorization: `Bearer ${scribeMeta.token}` }, payload: { key: "x", speakerIdentity: "human:x", text: "hola" } });
    expect(turn.statusCode).toBe(403);
    expect((await t.app.inject({ method: "GET", url: "/api/v1/meet/worker/context" })).statusCode).toBe(401);
  });

  it("el worker se presenta, transcribe por hablante y Clara responde sólo si la nombran", async () => {
    for (const meta of [scribeMeta, claraMeta]) {
      const brain = new MeetingBrain(meta, { say: async (text) => { spoken.push(`${meta.agentName}: ${text}`); } }, { fetch: injectFetch, flushIntervalMs: 0 });
      brains.push(brain);
      const context = await brain.start();
      expect(context.room.livekitRoom).toBe(roomName);
    }
    expect(spoken[0]).toMatch(/^Escriba: Hola, soy Escriba/);
    expect((await events("meet.agent_joined"))).toHaveLength(2);

    const seba = `human:${t.seed.users.seba}`;
    const juliaId = `human:${t.seed.users.julia}`;
    const lines: Array<[string, string, string]> = [
      [seba, "Seba", "Arrancamos con la campaña de diciembre."],
      [juliaId, "Julia", "Decidimos mantener el presupuesto de Meta en tres mil euros."],
      [seba, "Seba", "Clara, ¿qué titular propondrías para el anuncio principal?"],
      [juliaId, "Julia", "Yo me encargo de pasarle los textos al diseñador para el viernes."],
      [seba, "Seba", "¿Hace falta revisar la segmentación por edad?"]
    ];
    let at = 0;
    const turns = [];
    for (const [identity, name, text] of lines) {
      const utterance = { speakerIdentity: identity, speakerName: name, text, startMs: at, endMs: at + 4000 };
      at += 5000;
      const [, claraTurn] = await Promise.all(brains.map((brain) => brain.onUtterance(utterance)));
      turns.push(claraTurn);
    }
    await brains[0]!.buffer.flush();
    expect(turns.filter(Boolean)).toHaveLength(1);
    expect(turns[2]).toMatchObject({ status: "answered" });
    expect(spoken.some((line) => line.startsWith("Clara: ") && !line.includes("Si me necesitan"))).toBe(true);

    const transcript = (await julia.get(`/rooms/${t.seed.rooms.forma}/meet/transcript`)).json();
    const speakers = transcript.segments.map((s: SegmentDto) => s.speaker.name);
    expect(speakers.filter((n: string) => n === "Seba")).toHaveLength(3);
    expect(speakers).toContain("Clara");
    expect(transcript.segments.find((s: SegmentDto) => s.speaker.name === "Julia").speaker.principal).toEqual({ type: "human", id: t.seed.users.julia });
    const live = await events("meet.transcript_segment");
    expect(live.length).toBeGreaterThanOrEqual(2);
    // Reenviar un lote no duplica (clave por hablante + instante).
    await brains[0]!.client.transcript([{ key: `${seba}:0`, speakerIdentity: seba, speakerName: "Seba", text: "Arrancamos con la campaña de diciembre.", startMs: 0 }]);
    expect((await julia.get(`/rooms/${t.seed.rooms.forma}/meet/transcript`)).json().segments).toHaveLength(transcript.segments.length);
  });

  it("al terminar: transcripción en Drive, minuta en el chat y acta en la mesa", async () => {
    await webhook({ event: "room_finished", room: { sid: "RM_1", name: roomName } });
    for (const brain of brains) await brain.stop();
    expect(await events("meet.finished")).toHaveLength(1);
    const dispatches = await t.db.query<{ status: string }>("SELECT status FROM meet_agent_dispatch WHERE room_id = $1 AND status <> 'failed'", [t.seed.rooms.forma]);
    expect(dispatches.every((d) => d.status === "left")).toBe(true);
    // El token del worker ya no sirve.
    expect((await t.app.inject({ method: "GET", url: "/api/v1/meet/worker/context", headers: { authorization: `Bearer ${scribeMeta.token}` } })).statusCode).toBe(401);

    await drain();
    const { session } = (await julia.get(`/rooms/${t.seed.rooms.forma}/meet/transcript`)).json();
    expect(session.finalizedAt).toBeTruthy();
    expect(session.files.map((f: { name: string }) => f.name.split(".").pop()).sort()).toEqual(["json", "txt", "vtt"]);
    expect(session.summary.decisions.join(" ")).toMatch(/presupuesto/);
    expect(session.summary.actionItems).toContainEqual(expect.objectContaining({ owner: "Julia", due: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) }));
    expect(session.summary.openQuestions.join(" ")).toMatch(/segmentación/);

    const files = (await julia.get(`/rooms/${t.seed.rooms.forma}/drive/files?folder=Reuniones`)).json().files;
    expect(files).toHaveLength(3);
    const messages = (await julia.get(`/rooms/${t.seed.rooms.forma}/messages`)).json().messages;
    const minutes = messages.find((m: { text: string }) => m.text.startsWith("**Minuta de la reunión**"));
    expect(minutes.attachments).toHaveLength(3);
    expect(minutes.text).toContain("**Tareas**");
    expect(await events("meet.summary_ready")).toHaveLength(1);

    // Reintentar la minuta no duplica nada.
    await drain();
    expect((await julia.get(`/rooms/${t.seed.rooms.forma}/drive/files?folder=Reuniones`)).json().files).toHaveLength(3);
  });
});

describe("Piezas del worker y la minuta", () => {
  it("arma la transcripción uniendo turnos del mismo hablante (txt y vtt)", () => {
    const seg = (name: string, startMs: number, text: string): SegmentDto => ({
      id: `${name}${startMs}`, sessionId: "s", speaker: { identity: `id:${name}`, name, principal: null }, text, startMs, endMs: startMs + 1000, createdAt: ""
    });
    const out = assembleTranscript("s", "2026-11-28T10:00:00Z", [seg("Ana", 0, "Hola."), seg("Ana", 1500, "Sigo yo."), seg("Leo", 4000, "Dale.")]);
    expect(out.json.segments).toHaveLength(2);
    expect(out.json.segments[0]!.text).toBe("Hola. Sigo yo.");
    expect(out.vtt).toContain("00:00:00.000 --> 00:00:02.500\n<v Ana>Hola. Sigo yo.");
    expect(out.txt).toContain("[00:00:04] Leo: Dale.");
    expect(vttTime(3_723_004)).toBe("01:02:03.004");
  });

  it("resuelve fechas relativas y extrae decisiones, tareas y preguntas", () => {
    const friday = new Date("2026-11-27T10:00:00Z");
    expect(parseDue("lo paso el lunes", friday)).toBe("2026-11-30");
    expect(parseDue("para mañana", friday)).toBe("2026-11-28");
    expect(parseDue("antes del 3/12", friday)).toBe("2026-12-03");
    expect(parseDue("el 15 de enero", friday)).toBe("2027-01-15");
    const summary = heuristicSummary(assembleTranscript("s", friday.toISOString(), [
      { id: "1", sessionId: "s", speaker: { identity: "a", name: "Ana", principal: null }, text: "Acordamos lanzar el jueves. Nico se encarga de la landing para el lunes. ¿Quién avisa a ventas?", startMs: 0, endMs: 9000, createdAt: "" }
    ]));
    expect(summary.decisions).toEqual(["Acordamos lanzar el jueves."]);
    expect(summary.actionItems).toEqual([{ owner: "Nico", task: "Nico se encarga de la landing para el lunes.", due: "2026-11-30" }]);
    expect(summary.openQuestions).toEqual(["Ana: ¿Quién avisa a ventas?"]);
  });

  it("detecta a quién le hablan y el push-to-talk", () => {
    expect(isAddressed("Clara, ¿qué opinás?", "Clara")).toBe(true);
    expect(isAddressed("¿vos qué decís, clara?", "Clara")).toBe(true);
    expect(isAddressed("La declaración está clara", "Clara")).toBe(true);
    expect(isAddressed("Aclaramos el punto", "Clara")).toBe(false);
    expect(isAddressed("invitá a Clara después", "Clara")).toBe(false);
    const gate = new TurnGate({ agentId: "a1", agentName: "Clara", policy: "push_to_talk" });
    expect(gate.shouldRespond("Clara, ¿qué opinás?", "human:x")).toBe(false);
    gate.onData("agora.ptt", JSON.stringify({ agentId: "a1", active: true }), "human:x");
    expect(gate.shouldRespond("¿qué opinás?", "human:x")).toBe(true);
    expect(gate.shouldRespond("¿y ahora?", "human:x")).toBe(false);
    expect(new TurnGate({ agentId: "a1", agentName: "Clara", policy: "addressed" }).shouldRespond("Clara, hola", "agent:otro")).toBe(false);
  });

  it("elige STT/TTS según claves del vault o del entorno, con modo local", () => {
    expect(resolveVoiceConfig({}, {})).toMatchObject({ stt: { provider: "whisper_local" }, tts: { provider: "piper" } });
    expect(resolveVoiceConfig({}, { deepgram_api_key: "d", elevenlabs_api_key: "e" })).toMatchObject({ stt: { provider: "deepgram", apiKey: "d" }, tts: { provider: "elevenlabs" } });
    expect(resolveVoiceConfig({ OPENAI_API_KEY: "o" })).toMatchObject({ stt: { provider: "openai" }, tts: { provider: "openai", voice: "coral" } });
    expect(() => resolveVoiceConfig({ STT_PROVIDER: "deepgram" })).toThrow(/deepgram/);
  });

  it("entiende «invitá a Clara a la reunión» en el chat", () => {
    expect(parseInvite("Invitá a Clara a la reunión, porfa")).toBe("Clara");
    expect(parseInvite("sumá al Escriba a la llamada")).toBe("Escriba");
    expect(parseInvite("traé a Nico Pérez a la reunión")).toBe("Nico Pérez");
    expect(parseInvite("la reunión de ayer")).toBeNull();
  });
});
