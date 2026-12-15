/**
 * Pluggable STT + silence-based endpointing.
 *
 * Live engine: faster-whisper behind scripts/stt-server.py (HTTP, one segment per call).
 * "stub" returns canned text so smoke tests need no model. Swap = VG_STT_ENGINE / VG_STT_URL.
 *
 * Endpointing lives here, not in the engine: the gateway buffers decoded PCM from the
 * client's mic track, watches RMS, and cuts a segment after `silenceMs` of quiet once
 * at least `minSpeechMs` of voiced audio arrived. User speech only ever reaches the
 * transcript from this path — the gateway's own playback goes to the output track, so
 * playback never feeds the input transcript (the harness's echo handling stays correct).
 */
import type { GatewayConfig } from "./config.js";

export interface SttEngine {
  readonly name: string;
  /** 16-bit mono PCM at `sampleRate` Hz → transcript text ("" when nothing intelligible). */
  transcribe(pcm: Buffer, sampleRate: number): Promise<string>;
}

export class StubStt implements SttEngine {
  readonly name = "stub";
  private canned: string[] = [];
  /** Test hook: queue transcripts returned in order, then fall back to a generic line. */
  push(text: string): void {
    this.canned.push(text);
  }
  async transcribe(): Promise<string> {
    return this.canned.shift() ?? "stubbed user utterance";
  }
}

export class WhisperHttpStt implements SttEngine {
  readonly name: string;
  constructor(private readonly config: GatewayConfig["stt"]) {
    this.name = `whisper:${config.url}#${config.model}`;
  }
  async transcribe(pcm: Buffer, sampleRate: number): Promise<string> {
    const response = await fetch(`${this.config.url}/audio/transcribe`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: this.config.model,
        sample_rate: sampleRate,
        audio: pcm.toString("base64"),
      }),
    });
    if (!response.ok) {
      throw new Error(`stt ${response.status}: ${(await response.text()).slice(0, 200)}`);
    }
    const body = (await response.json()) as { text?: string };
    return (body.text ?? "").trim();
  }
}

export function makeStt(config: GatewayConfig["stt"]): SttEngine {
  return config.engine === "stub" ? new StubStt() : new WhisperHttpStt(config);
}

/** RMS of a 16-bit PCM frame. */
export function frameRms(pcm: Buffer): number {
  if (pcm.length < 2) return 0;
  let sum = 0;
  let count = 0;
  for (let i = 0; i + 1 < pcm.length; i += 2) {
    const v = pcm.readInt16LE(i);
    sum += v * v;
    count++;
  }
  return count ? Math.sqrt(sum / count) : 0;
}

/**
 * Silence-based endpointer over 16-bit mono PCM.
 * feed(pcm) returns the completed segments (may be several); reset() drops a partial segment.
 */
export class SilenceGate {
  private voiced = 0;
  private quiet = 0;
  private pending: Buffer[] = [];
  constructor(private readonly silenceMs: number, private readonly minSpeechMs: number) {}

  feed(pcm: Buffer, sampleRate: number): Buffer[] {
    const frameMs = (pcm.length / 2 / sampleRate) * 1000;
    const loud = frameRms(pcm) > 500;
    const segments: Buffer[] = [];
    if (loud) {
      this.quiet = 0;
      this.voiced += frameMs;
      this.pending.push(pcm);
    } else if (this.voiced > 0) {
      this.quiet += frameMs;
      this.pending.push(pcm);
      if (this.quiet >= this.silenceMs) {
        if (this.voiced >= this.minSpeechMs) segments.push(Buffer.concat(this.pending));
        this.reset();
      }
    }
    return segments;
  }

  reset(): void {
    this.voiced = 0;
    this.quiet = 0;
    this.pending = [];
  }

  get speaking(): boolean {
    return this.voiced > 0;
  }
}

/** Linear resample 16-bit mono from `from` Hz to `to` Hz (48k→16k on the live path). */
export function resample(pcm: Buffer, from: number, to: number): Buffer {
  if (from === to) return pcm;
  const frames = Math.floor((pcm.length / 2) * (to / from));
  const out = Buffer.alloc(frames * 2);
  const ratio = from / to;
  for (let i = 0; i < frames; i++) {
    const src = i * ratio;
    const a = Math.floor(src);
    const b = Math.min(a + 1, pcm.length / 2 - 1);
    const frac = src - a;
    const va = pcm.readInt16LE(a * 2);
    const vb = pcm.readInt16LE(b * 2);
    out.writeInt16LE(Math.round(va + (vb - va) * frac), i * 2);
  }
  return out;
}
