/**
 * One Live session: the WebRTC peer, the sideband WS, the audio pipeline and the wire events.
 *
 * Event routing follows the contract exactly:
 *  - the client data channel carries ONLY MausBot's allowed_server_events list;
 *  - delegation.created / usage.updated / audio mirrors go to the sideband WS only;
 *  - every sideband append command (instructions|thinking|commentary|speech) is spoken
 *    aloud through TTS — that is how bot answers, status notes and approvals reach the ears;
 *  - barge-in: a user segment stops playback; playback never enters the input transcript.
 */
import { randomUUID } from "node:crypto";
import type { WebSocket } from "ws";
import { DATA_CHANNEL_EVENTS, type SidebandCommand, type SidebandEvent } from "./contracts.js";
import type { GatewayConfig } from "./config.js";
import { makeTts, type TtsEngine, wavPcm } from "./tts.js";
import { makeStt, resample, SilenceGate, type SttEngine } from "./stt.js";
import { negotiate, type DataChannelHandle, type PeerHandles } from "./webrtc.js";

export interface SessionDeps {
  config: GatewayConfig;
  tts: TtsEngine;
  stt: SttEngine;
  now?: () => number;
  /** Where the session logs (voice-map fallbacks and friends). Defaults to console.log. */
  log?: (line: string) => void;
}

export class LiveSession {
  readonly id: string;
  readonly model: string;
  readonly instructions: string;
  /** The voice MausBot asked for, verbatim (that bot's voice name). */
  readonly requestedVoice: string;
  /** The voice the TTS engine will use after the VG_VOICE_MAP lookup. */
  readonly voice: string;
  private readonly t0: number;
  private peer: PeerHandles | null = null;
  private peerReady: Promise<PeerHandles>;
  private channel: DataChannelHandle | null = null;
  private readonly sidebands = new Set<WebSocket>();
  private readonly gate: SilenceGate;
  private readonly usageTimer: NodeJS.Timeout;
  private closed = false;
  private closeReason = "";
  private speaking = false;
  private spokenLines: string[] = [];
  private playbackPcm: Buffer[] = [];

  constructor(
    readonly deps: SessionDeps,
    body: { model?: string; instructions?: string; voice?: string; sdp: string },
  ) {
    this.id = randomUUID();
    this.model = body.model ?? "";
    this.instructions = body.instructions ?? "";
    this.requestedVoice = body.voice ?? "";
    // Per-bot voices: MausBot sends the bot's own voice name; the config map says which
    // Chatterbox voice speaks it. Unmapped names fall back to the default, logged.
    const mapped = deps.config.voiceMap[this.requestedVoice];
    if (!this.requestedVoice) {
      this.voice = deps.config.tts.voice;
    } else if (mapped) {
      this.voice = mapped;
    } else {
      this.voice = deps.config.voiceDefault;
      (deps.log ?? ((line: string) => console.log(line)))(
        `[voice-gateway] voice "${this.requestedVoice}" is not in VG_VOICE_MAP; falling back to default "${this.voice}"`,
      );
    }
    this.t0 = (deps.now ?? (() => Date.now()))();
    this.gate = new SilenceGate(deps.config.silenceMs, deps.config.minSpeechMs);
    this.usageTimer = setInterval(() => this.emit({ type: "session.usage.updated", usage: { seconds: this.seconds() } }), 30_000);
    this.peerReady = negotiate(body.sdp, { onInputPcm: (pcm, rate) => this.onInputPcm(pcm, rate) }).then((peer) => {
      this.peer = peer;
      peer.onDataChannel((channel) => {
        this.channel = channel;
        this.bindChannel(channel);
      });
      return peer;
    });
  }

  /** Resolves once the SDP answer exists (negotiation done). */
  async ready(): Promise<string> {
    const peer = await this.peerReady;
    return peer.answerSdp;
  }

  /** Session-timeline ms since the session started. */
  private nowMs(): number {
    return Math.max(0, (this.deps.now ?? (() => Date.now()))() - this.t0);
  }

  private seconds(): number {
    return Math.round(this.nowMs() / 1000);
  }

  get sdp(): string {
    return this.peer?.answerSdp ?? "";
  }

  /** Emit to the sideband(s); data-channel-allowed events also go to the client channel. */
  emit(event: SidebandEvent): void {
    const payload = JSON.stringify(event);
    for (const ws of this.sidebands) {
      if (ws.readyState === 1) ws.send(payload);
    }
    if (this.channel && DATA_CHANNEL_EVENTS.has(event.type)) {
      try {
        this.channel.send(payload);
      } catch {
        // Channel may be closing; sideband already got it.
      }
    }
  }

  private bindChannel(channel: DataChannelHandle): void {
    const anyChannel = channel as unknown as {
      on?: (event: string, handler: (event: unknown) => void) => void;
      onopen?: (() => void) | null;
    };
    const hello = (): void => this.emit({ type: "session.started" });
    hello();
    if (typeof anyChannel.on === "function") {
      anyChannel.on("message", (event: unknown) => {
        const e = event as unknown as { data?: unknown };
        const raw = typeof e.data === "string" ? e.data : Buffer.isBuffer(e.data) ? e.data.toString("utf8") : "";
        if (!raw) return;
        let msg: { type?: string };
        try {
          msg = JSON.parse(raw);
        } catch {
          this.emit({ type: "error", error: { code: "bad_client_event" } });
          return;
        }
        // The client may only hang up (allowed_client_events).
        if (msg.type === "session.close") void this.close("remote_hangup");
        else this.emit({ type: "error", error: { code: "unknown_client_event" } });
      });
    }
  }

  /** Attach a sideband WS (Bearer already checked by the router). Emits session.started on open. */
  attach(ws: WebSocket): void {
    this.sidebands.add(ws);
    ws.send(JSON.stringify({ type: "session.started" }));
  }

  detach(ws: WebSocket): void {
    this.sidebands.delete(ws);
  }

  /** A sideband command from MausBot. Appends are spoken aloud through TTS. */
  async command(raw: string): Promise<void> {
    let msg: SidebandCommand & { type: string };
    try {
      msg = JSON.parse(raw);
    } catch {
      this.emit({ type: "error", error: { code: "bad_sideband_message" } });
      return;
    }
    switch (msg.type) {
      case "session.close":
        await this.close("remote_hangup");
        return;
      case "session.instructions.append":
      case "session.thinking.append":
      case "session.commentary.append":
      case "session.speech.append":
        await this.speak(msg.content, msg.delegation_id ?? null);
        return;
      default:
        this.emit({ type: "error", error: { code: "unknown_sideband_command" } });
    }
  }

  /** Speak text through TTS: output transcript + audio mirrors + playback, with barge-in first. */
  async speak(text: string, delegationId: string | null): Promise<void> {
    if (!text.trim()) return;
    this.stopPlayback();
    const start = this.nowMs();
    this.emit({ type: "session.output_transcript.delta", delta: text, start_ms: start, end_ms: start });
    this.spokenLines.push(text);
    try {
      const speech = await this.deps.tts.synthesize(text, this.voice);
      const wav = wavPcm(speech.bytes);
      const pcm = speech.pcm ?? wav?.pcm ?? null;
      if (pcm) {
        this.playbackPcm.push(pcm);
        this.speaking = true;
        this.peer?.writeOutputPcm(pcm, wav?.sampleRate ?? 16000);
      }
      this.emit({ type: "session.output_audio.delta", delta: speech.bytes.toString("base64"), start_ms: start, end_ms: this.nowMs() });
    } catch (error) {
      this.emit({ type: "error", error: { code: "tts-failed" } });
      void error;
    }
    void delegationId; // recorded for parity with the contract; TTS does not branch on it
  }

  /** Stop playback (barge-in): a new user segment cuts the voice off. */
  private stopPlayback(): void {
    this.playbackPcm = [];
    this.speaking = false;
  }

  /** Mic path: resample → silence gate → STT → input transcript + delegation. */
  private onInputPcm(pcm: Buffer, rate: number): void {
    const pcm16 = resample(pcm, rate, 16000);
    for (const segment of this.gate.feed(pcm16, 16000)) {
      const start = this.nowMs();
      void this.deps.stt
        .transcribe(segment, 16000)
        .then((text) => {
          if (!text) return;
          this.stopPlayback(); // barge-in
          this.emit({ type: "session.input_transcript.delta", delta: text, start_ms: start, end_ms: start + Math.round((segment.length / 2 / 16000) * 1000) });
          this.emit({
            type: "session.delegation.created",
            delegation: { id: randomUUID(), target: "client" },
            offset_ms: start,
          });
        })
        .catch(() => this.emit({ type: "error", error: { code: "stt-failed" } }));
    }
  }

  /** Test/live hook: feed a finished user utterance (stub STT or direct text) without a mic. */
  async feedUtterance(text: string): Promise<void> {
    const start = this.nowMs();
    this.emit({ type: "session.input_transcript.delta", delta: text, start_ms: start, end_ms: start });
    this.emit({ type: "session.delegation.created", delegation: { id: randomUUID(), target: "client" }, offset_ms: start });
  }

  get spoken(): string[] {
    return [...this.spokenLines];
  }

  get isSpeaking(): boolean {
    return this.speaking;
  }

  async close(reason: string): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.closeReason = reason;
    clearInterval(this.usageTimer);
    this.stopPlayback();
    const event: SidebandEvent = { type: "session.closed", usage: { seconds: this.seconds() }, reason };
    this.emit(event);
    for (const ws of this.sidebands) {
      try {
        ws.close();
      } catch {
        // Ignore.
      }
    }
    this.peer?.close();
  }

  get reason(): string {
    return this.closeReason;
  }

  get isClosed(): boolean {
    return this.closed;
  }
}

export function makeSession(deps: SessionDeps, body: { model?: string; instructions?: string; voice?: string; sdp: string }): LiveSession {
  void makeTts;
  void makeStt;
  return new LiveSession(deps, body);
}
