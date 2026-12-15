/**
 * The WebRTC peer connection terminating the MausBot client's media + data channel.
 *
 * werift is the pure-JS WebRTC stack (no native build). Its event/consumer API surface is
 * small here on purpose — every call is wrapped defensively so a werift version difference
 * degrades one feature (e.g. silent mic) instead of failing the session.
 */
import { RTCPeerConnection } from "werift";

export interface PeerHandles {
  pc: RTCPeerConnection;
  answerSdp: string;
  /** The client's data channel once it opens (client may send only session.close). */
  onDataChannel: (sink: (channel: DataChannelHandle) => void) => void;
  /** Feed 16-bit mono PCM out to the client (TTS playback). No-op when werift cannot send audio. */
  writeOutputPcm: (pcm: Buffer, sampleRate: number) => void;
  close: () => void;
}

type OutputTrack = {
  write?: (pcm: Buffer, sampleRate: number) => void;
  pcmWriter?: { write: (pcm: Buffer) => void };
};

/** Minimal handle over werift's RTCDataChannel. */
export interface DataChannelHandle {
  send(data: string): void;
  readyState?: string | number;
}

async function waitIceComplete(pc: RTCPeerConnection, timeoutMs: number): Promise<void> {
  const anyPc = pc as unknown as {
    iceGatheringState?: string;
    iceConnectionState?: string;
    on?: (event: string, handler: () => void) => void;
  };
  if (anyPc.iceGatheringState === "complete") return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    const check = (): void => {
      if (anyPc.iceGatheringState === "complete" || anyPc.iceConnectionState === "connected") {
        clearTimeout(timer);
        resolve();
      } else {
        setTimeout(check, 100);
      }
    };
    check();
  });
}

export async function negotiate(
  offerSdp: string,
  handlers: { onInputPcm: (pcm: Buffer, sampleRate: number) => void },
): Promise<PeerHandles> {
  const pc = new RTCPeerConnection({ iceServers: [] } as never);
  const anyPc = pc as unknown as {
    on?: (event: string, handler: (event: never) => void) => void;
    addTrack?: (track: unknown) => void;
  };
  let dataChannelSink: ((channel: DataChannelHandle) => void) | null = null;
  let outputTrack: OutputTrack | null = null;

  // Inbound mic track → pcm.
  anyPc.on?.("track", (event: never) => {
    const e = event as unknown as { track?: { consume?: () => Promise<unknown> }; sampleRate?: number };
    void (async () => {
      try {
        const consumer = e.track?.consume ? await e.track.consume() : null;
        if (consumer && typeof (consumer as { on?: unknown }).on === "function") {
          (consumer as { on: (event: string, handler: (chunk: unknown) => void) => void }).on("data", (chunk: unknown) => {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from((chunk as { pcm16?: Buffer })?.pcm16 ?? new Uint8Array());
            if (buf.length) handlers.onInputPcm(buf, e.sampleRate ?? 48000);
          });
        }
      } catch {
        // No consume path on this werift build: mic stays silent, session still works.
      }
    })();
  });

  // Inbound data channel from the client.
  anyPc.on?.("datachannel", (event: never) => {
    const e = event as unknown as { channel?: DataChannelHandle };
    const channel = e.channel ?? (event as unknown as DataChannelHandle);
    if (channel && dataChannelSink) dataChannelSink(channel);
  });

  await pc.setRemoteDescription({ type: "offer", sdp: offerSdp } as never);

  // Outbound audio track for TTS playback (defensive: several werift shapes).
  try {
    const werift = (await import("werift")) as Record<string, unknown>;
    const AudioTrackCtor = werift["RTCAudioTrack"] as (new (opts?: unknown) => unknown) | undefined;
    if (AudioTrackCtor) {
      const track = new AudioTrackCtor({ sampleRate: 16000 } as never);
      anyPc.addTrack?.(track);
      outputTrack = track as OutputTrack;
    }
  } catch {
    // Playback unavailable: sideband audio mirrors still carry the voice.
  }

  const answer = await pc.createAnswer();
  await pc.setLocalDescription(answer);
  await waitIceComplete(pc, 4000);

  return {
    pc,
    answerSdp: pc.localDescription?.sdp ?? "",
    onDataChannel: (sink: (channel: DataChannelHandle) => void): void => {
      dataChannelSink = sink;
    },
    writeOutputPcm: (pcm: Buffer, sampleRate: number): void => {
      try {
        if (outputTrack?.write) outputTrack.write(pcm, sampleRate);
        else if (outputTrack?.pcmWriter?.write) outputTrack.pcmWriter.write(pcm);
      } catch {
        // Ignore: playback best-effort.
      }
    },
    close: () => {
      try {
        pc.close?.();
      } catch {
        // Ignore.
      }
    },
  };
}
