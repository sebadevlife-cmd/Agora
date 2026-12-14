/**
 * Qué STT y TTS usar. Las claves salen del vault de Ágora (GET /meet/worker/context) o,
 * si no están, del entorno del worker. Los modos locales (whisper.cpp y Piper) hablan la
 * API compatible con OpenAI de sus servidores, así que no mandan audio afuera.
 */

export type SttProvider = "deepgram" | "openai" | "whisper_local";
export type TtsProvider = "elevenlabs" | "openai" | "cartesia" | "piper";

export interface VoiceConfig {
  stt: { provider: SttProvider; apiKey?: string; baseUrl?: string; model: string; language: string };
  tts: { provider: TtsProvider; apiKey?: string; baseUrl?: string; model?: string; voice?: string };
}

type Env = Record<string, string | undefined>;

const pick = (credentials: Record<string, string>, env: Env, secret: string, variable: string) => credentials[secret] || env[variable] || undefined;

export function resolveVoiceConfig(env: Env, credentials: Record<string, string> = {}, language = "es"): VoiceConfig {
  const keys = {
    deepgram: pick(credentials, env, "deepgram_api_key", "DEEPGRAM_API_KEY"),
    openai: pick(credentials, env, "openai_api_key", "OPENAI_API_KEY"),
    elevenlabs: pick(credentials, env, "elevenlabs_api_key", "ELEVEN_API_KEY") ?? env.ELEVENLABS_API_KEY,
    cartesia: pick(credentials, env, "cartesia_api_key", "CARTESIA_API_KEY")
  };

  const sttWanted = (env.STT_PROVIDER as SttProvider | undefined) ?? (keys.deepgram ? "deepgram" : keys.openai ? "openai" : "whisper_local");
  const stt: VoiceConfig["stt"] = sttWanted === "deepgram"
    ? { provider: "deepgram", apiKey: keys.deepgram, model: env.STT_MODEL ?? "nova-3", language: env.STT_LANGUAGE ?? language }
    : sttWanted === "openai"
      ? { provider: "openai", apiKey: keys.openai, model: env.STT_MODEL ?? "gpt-4o-mini-transcribe", language: env.STT_LANGUAGE ?? language }
      : { provider: "whisper_local", apiKey: "local", baseUrl: env.WHISPER_URL ?? "http://127.0.0.1:8080/v1", model: env.STT_MODEL ?? "whisper-1", language: env.STT_LANGUAGE ?? language };

  const ttsWanted = (env.TTS_PROVIDER as TtsProvider | undefined)
    ?? (keys.elevenlabs ? "elevenlabs" : keys.cartesia ? "cartesia" : keys.openai ? "openai" : "piper");
  const tts: VoiceConfig["tts"] = ttsWanted === "elevenlabs"
    ? { provider: "elevenlabs", apiKey: keys.elevenlabs, model: env.TTS_MODEL ?? "eleven_flash_v2_5", voice: env.TTS_VOICE }
    : ttsWanted === "cartesia"
      ? { provider: "cartesia", apiKey: keys.cartesia, model: env.TTS_MODEL ?? "sonic-2", voice: env.TTS_VOICE }
      : ttsWanted === "openai"
        ? { provider: "openai", apiKey: keys.openai, model: env.TTS_MODEL ?? "gpt-4o-mini-tts", voice: env.TTS_VOICE ?? "coral" }
        : { provider: "piper", apiKey: "local", baseUrl: env.PIPER_URL ?? "http://127.0.0.1:5000/v1", model: env.TTS_MODEL ?? "piper", voice: env.TTS_VOICE ?? "es_AR-daniela-high" };

  for (const [part, config] of [["STT", stt], ["TTS", tts]] as const) {
    if (!config.apiKey) throw new Error(`${part}: falta la clave de ${config.provider} (en el vault de Ágora o en el entorno del worker).`);
  }
  return { stt, tts };
}

export function describeVoiceConfig(config: VoiceConfig): string {
  return `STT ${config.stt.provider} (${config.stt.model}) · TTS ${config.tts.provider}${config.tts.voice ? ` (${config.tts.voice})` : ""}`;
}
