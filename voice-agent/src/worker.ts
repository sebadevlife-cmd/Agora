/**
 * Worker de voz de Ágora sobre @livekit/agents (despacho explícito).
 *
 * Ágora despacha el agente con metadata (sala, agente, rol, token de servicio). El worker:
 * VAD (Silero) → STT por participante → MeetingBrain (transcripción y turnos vía Ágora, que
 * usa su capa de proveedores LLM con PII seudonimizada) → TTS en la sala.
 *
 *   node src/worker.ts dev          # contra LIVEKIT_URL / LIVEKIT_API_KEY / LIVEKIT_API_SECRET
 *   node src/worker.ts start        # producción
 */
import { fileURLToPath } from "node:url";
import { AutoSubscribe, cli, defineAgent, stt as sttBase, voice, WorkerOptions, type JobContext, type JobProcess, type VAD } from "@livekit/agents";
import * as cartesia from "@livekit/agents-plugin-cartesia";
import * as deepgram from "@livekit/agents-plugin-deepgram";
import * as elevenlabs from "@livekit/agents-plugin-elevenlabs";
import * as openai from "@livekit/agents-plugin-openai";
import * as silero from "@livekit/agents-plugin-silero";
import { AudioStream, RoomEvent, TrackKind, type RemoteParticipant, type RemoteTrack } from "@livekit/rtc-node";
import { MeetingBrain } from "./core/brain.ts";
import { parseMetadata } from "./core/metadata.ts";
import { describeVoiceConfig, resolveVoiceConfig, type VoiceConfig } from "./core/voice-config.ts";

function buildStt(config: VoiceConfig["stt"], vad: VAD): sttBase.STT {
  const engine: sttBase.STT = config.provider === "deepgram"
    ? new deepgram.STT({ apiKey: config.apiKey, model: config.model, language: config.language })
    : new openai.STT({ apiKey: config.apiKey, model: config.model, language: config.language, baseURL: config.baseUrl });
  // Whisper (OpenAI o whisper.cpp) no transcribe en streaming: se corta por VAD.
  return engine.capabilities.streaming ? engine : new sttBase.StreamAdapter(engine, vad);
}

function buildTts(config: VoiceConfig["tts"]) {
  switch (config.provider) {
    case "elevenlabs":
      return new elevenlabs.TTS({ apiKey: config.apiKey, model: config.model, ...(config.voice ? { voiceId: config.voice } : {}) });
    case "cartesia":
      return new cartesia.TTS({ apiKey: config.apiKey, model: config.model, ...(config.voice ? { voice: config.voice } : {}) });
    default:
      // OpenAI o Piper detrás de un servidor compatible con la API de OpenAI.
      return new openai.TTS({ apiKey: config.apiKey, model: config.model, voice: config.voice as never, baseURL: config.baseUrl });
  }
}

const isAgentIdentity = (identity: string) => identity.startsWith("agent:");

export default defineAgent({
  prewarm: async (proc: JobProcess) => {
    proc.userData.vad = await silero.VAD.load();
  },
  entry: async (ctx: JobContext) => {
    const meta = parseMetadata(ctx.job.metadata);
    const vad = ctx.proc.userData.vad as VAD;
    let speak: (text: string) => Promise<void> = async () => undefined;
    const brain = new MeetingBrain(meta, {
      say: (text) => speak(text),
      log: (message, data) => console.log(`[${meta.agentName}] ${message}`, data ?? "")
    });

    let config: VoiceConfig;
    try {
      const context = await brain.client.context();
      config = resolveVoiceConfig(process.env, context.credentials, meta.language);
    } catch (error) {
      await brain.client.status("failed", (error as Error).message).catch(() => undefined);
      throw error;
    }
    console.log(`[${meta.agentName}] ${meta.role} en ${meta.livekitRoom} · ${describeVoiceConfig(config)}`);

    await ctx.connect(undefined, AutoSubscribe.AUDIO_ONLY);
    const startedAt = Date.now();
    const stt = buildStt(config.stt, vad);

    // La sesión sólo se usa para hablar: la escucha es por participante (abajo) para
    // atribuir cada frase a quien la dijo.
    const session = new voice.AgentSession({ vad, tts: buildTts(config.tts) });
    await session.start({
      agent: new voice.Agent({ instructions: `Sos ${meta.agentName}, agente de Ágora en una reunión.` }),
      room: ctx.room,
      inputOptions: { audioEnabled: false, textEnabled: false }
    });
    speak = async (text) => {
      if (text.trim()) await session.say(text, { allowInterruptions: true }).waitForPlayout();
    };

    const listeners = new Map<string, sttBase.SpeechStream>();
    const listen = (track: RemoteTrack, participant: RemoteParticipant) => {
      if (track.kind !== TrackKind.KIND_AUDIO || isAgentIdentity(participant.identity)) return;
      listeners.get(participant.identity)?.close();
      const stream = stt.stream();
      stream.updateInputStream(new AudioStream(track, 16000, 1) as unknown as Parameters<typeof stream.updateInputStream>[0]);
      listeners.set(participant.identity, stream);
      const offsetMs = Date.now() - startedAt;
      void (async () => {
        for await (const event of stream) {
          if (event.type !== sttBase.SpeechEventType.FINAL_TRANSCRIPT) continue;
          const alt = event.alternatives?.[0];
          if (!alt?.text.trim()) continue;
          await brain.onUtterance({
            speakerIdentity: participant.identity,
            speakerName: participant.name || participant.identity,
            text: alt.text.trim(),
            startMs: offsetMs + alt.startTime * 1000,
            endMs: offsetMs + alt.endTime * 1000
          }).catch((error: Error) => console.error(`[${meta.agentName}] turno fallido`, error.message));
        }
      })().catch((error: Error) => console.error(`[${meta.agentName}] STT cortado`, error.message));
    };

    ctx.room.on(RoomEvent.TrackSubscribed, (track, _publication, participant) => listen(track, participant));
    ctx.room.on(RoomEvent.ParticipantDisconnected, (participant) => {
      listeners.get(participant.identity)?.close();
      listeners.delete(participant.identity);
    });
    ctx.room.on(RoomEvent.DataReceived, (payload, participant, _kind, topic) => {
      if (participant) brain.onData(topic, payload, participant.identity);
    });
    for (const participant of ctx.room.remoteParticipants.values()) {
      for (const publication of participant.trackPublications.values()) {
        if (publication.track) listen(publication.track, participant);
      }
    }

    ctx.addShutdownCallback(async () => {
      for (const stream of listeners.values()) stream.close();
      await brain.stop();
      await session.close().catch(() => undefined);
    });

    await brain.start();
  }
});

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  cli.runApp(new WorkerOptions({
    agent: fileURLToPath(import.meta.url),
    agentName: process.env.LIVEKIT_AGENT_NAME ?? "agora-voice"
  }));
}
