/**
 * Gateway configuration. Everything is env-overridable so MausBot's Call settings
 * (address + key, stored per host) and the engine swap both stay config-only.
 */
export interface GatewayConfig {
  /** Loopback port MausBot's custom endpoint points at. MausBot accepts http only on 127.0.0.1/localhost. */
  port: number;
  /** Bearer key the gateway demands. MausBot stores it per host in Call settings. Empty = accept any key (dev). */
  key: string;
  tts: {
    /** "openai" = an OpenAI-compatible /v1/audio/speech server (Chatterbox). "stub" = deterministic sine WAV, no server needed. */
    engine: "openai" | "stub";
    /** Base URL of the OpenAI-compatible server, e.g. http://127.0.0.1:8124/v1 */
    url: string;
    /** Voice id passed through to the engine. */
    voice: string;
  };
  stt: {
    /** "whisper" = local faster-whisper sidecar (scripts/stt-server.py). "stub" = canned transcripts, for smoke tests. */
    engine: "whisper" | "stub";
    url: string;
    model: string;
  };
  /** Silence-based endpointing: ms of silence that ends a user segment. */
  silenceMs: number;
  /** Minimum voiced ms before a segment counts as speech. */
  minSpeechMs: number;
  /**
   * Bot voice name → Chatterbox voice id. MausBot's live settings are per-bot, so the voice
   * that arrives in session.audio.output.voice is that bot's voice; the map says which
   * Chatterbox voice speaks it. Unmapped names fall back to voiceDefault (and are logged).
   */
  voiceMap: Record<string, string>;
  /** Chatterbox voice used when the session voice is unmapped. */
  voiceDefault: string;
}

/** "marin=chatterbox-marin,cedar=chatterbox-cedar" → { marin: "chatterbox-marin", … }. */
function parseVoiceMap(raw: string | undefined): Record<string, string> {
  const map: Record<string, string> = {};
  for (const pair of (raw ?? "").split(",")) {
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    const from = pair.slice(0, eq).trim();
    const to = pair.slice(eq + 1).trim();
    if (from && to) map[from] = to;
  }
  return map;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): GatewayConfig {
  const int = (value: string | undefined, fallback: number): number => {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
  };
  return {
    port: int(env.VG_PORT, 8123),
    key: env.VG_KEY ?? "",
    tts: {
      engine: env.VG_TTS_ENGINE === "stub" ? "stub" : "openai",
      url: env.VG_TTS_URL ?? "http://127.0.0.1:8124/v1",
      voice: env.VG_TTS_VOICE ?? "default",
    },
    stt: {
      engine: env.VG_STT_ENGINE === "stub" ? "stub" : "whisper",
      url: env.VG_STT_URL ?? "http://127.0.0.1:8125/v1",
      model: env.VG_STT_MODEL ?? "base.en",
    },
    silenceMs: int(env.VG_SILENCE_MS, 600),
    minSpeechMs: int(env.VG_MIN_SPEECH_MS, 200),
    voiceMap: parseVoiceMap(env.VG_VOICE_MAP),
    voiceDefault: env.VG_VOICE_DEFAULT ?? "default",
  };
}
