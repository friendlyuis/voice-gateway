/**
 * Pluggable TTS. The live engine is MausBot's Chatterbox: an OpenAI-compatible
 * /v1/audio/speech server (scripts/tts-server.py wraps `pip install chatterbox-tts`,
 * LocalAI works too). "stub" returns deterministic sine WAV so smoke tests need no server.
 * Swapping engines is config only: VG_TTS_ENGINE / VG_TTS_URL / VG_TTS_VOICE.
 */
import type { GatewayConfig } from "./config.js";

export interface SpeechResult {
  bytes: Buffer;
  contentType: string;
  /** 16-bit mono PCM when known (WAV), else empty — playback needs PCM. */
  pcm: Buffer | null;
}

export interface TtsEngine {
  readonly name: string;
  synthesize(input: string, voice: string): Promise<SpeechResult>;
}

/** Strip a canonical 44-byte PCM WAV header; return the PCM payload and sample rate, or null when not WAV. */
export function wavPcm(bytes: Buffer): { pcm: Buffer; sampleRate: number } | null {
  if (bytes.length < 44) return null;
  if (bytes.toString("ascii", 0, 4) !== "RIFF" || bytes.toString("ascii", 8, 12) !== "WAVE") return null;
  // Walk chunks to find fmt/data (handles non-44-byte headers).
  let offset = 12;
  let sampleRate = 16000;
  let pcm: Buffer | null = null;
  while (offset + 8 <= bytes.length) {
    const id = bytes.toString("ascii", offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    if (id === "fmt ") {
      sampleRate = bytes.readUInt32LE(offset + 12);
    } else if (id === "data") {
      pcm = bytes.subarray(offset + 8, offset + 8 + size);
      break;
    }
    offset += 8 + size + (size % 2);
  }
  return pcm ? { pcm, sampleRate } : null;
}

/** 16-bit mono sine WAV at the given sample rate; deterministic bytes for stubs and tests. */
export function sineWav(seconds: number, hz: number, sampleRate = 16000): Buffer {
  const frames = Math.floor(seconds * sampleRate);
  const pcm = Buffer.alloc(frames * 2);
  for (let i = 0; i < frames; i++) {
    pcm.writeInt16LE(Math.round(Math.sin((2 * Math.PI * hz * i) / sampleRate) * 12000), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

export class StubTts implements TtsEngine {
  readonly name = "stub";
  async synthesize(input: string, voice = ""): Promise<SpeechResult> {
    // One second per input word, deterministic — enough to prove audio flows.
    const seconds = Math.min(4, Math.max(0.25, input.trim().split(/\s+/).filter(Boolean).length * 0.25));
    const bytes = sineWav(seconds, voiceHz(voice));
    const wav = wavPcm(bytes);
    return { bytes, contentType: "audio/wav", pcm: wav?.pcm ?? null };
  }
}

/**
 * A stable pitch per voice id, so two voices produce audibly (and byte-wise) different
 * stub audio — what the smoke test asserts for the voice map.
 */
export function voiceHz(voice: string): number {
  let h = 7;
  for (let i = 0; i < voice.length; i++) h = (h * 31 + voice.charCodeAt(i)) >>> 0;
  return 180 + (h % 140);
}

export class OpenAiTts implements TtsEngine {
  readonly name: string;
  constructor(private readonly config: GatewayConfig["tts"]) {
    this.name = `openai:${config.url}`;
  }
  async synthesize(input: string, voice: string): Promise<SpeechResult> {
    const response = await fetch(`${this.config.url}/audio/speech`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "chatterbox-tts",
        input,
        voice: voice || this.config.voice,
        response_format: "wav",
      }),
    });
    if (!response.ok) {
      throw new Error(`tts ${response.status}: ${(await response.text()).slice(0, 200)}`);
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    const wav = wavPcm(bytes);
    return {
      bytes,
      contentType: response.headers.get("content-type") ?? "audio/wav",
      pcm: wav?.pcm ?? null,
    };
  }
}

export function makeTts(config: GatewayConfig["tts"]): TtsEngine {
  return config.engine === "stub" ? new StubTts() : new OpenAiTts(config);
}
