/**
 * The GPT-Live wire contract, as MausBot's server/live-call.ts + live-call-controller.ts define it.
 * Only the shapes the gateway actually touches are typed here; comments quote the contract.
 */

/** What MausBot POSTs to create a session (live-call.ts createSession, custom branch). */
export interface SessionRequestBody {
  session: {
    model?: string;
    instructions?: string;
    delegation?: { type: "client" };
    audio?: { output?: { voice?: string } };
    client?: {
      data_channel?: {
        allowed_client_events: string[];
        allowed_server_events: { type: string }[];
      };
    };
    input?: unknown;
  };
  transport: { type: "webrtc"; sdp: string };
}

/** What the gateway answers (MausBot reads only session.id and transport.sdp). */
export interface SessionResponseBody {
  session: { id: string };
  transport: { sdp: string };
}

/** Events the gateway puts on the WebRTC data channel — exactly MausBot's allowed_server_events list. */
export type DataChannelEvent =
  | { type: "session.started" }
  | { type: "session.input_transcript.delta"; delta: string; start_ms: number; end_ms: number }
  | { type: "session.output_transcript.delta"; delta: string; start_ms: number; end_ms: number }
  | { type: "session.closed"; usage: { seconds: number }; reason: string }
  | { type: "error"; error: { code: string } }
  | { type: "info"; info: Record<string, unknown> };

/** Events the gateway puts on the sideband WS. Superset of the data-channel list, plus delegation and usage. */
export type SidebandEvent =
  | { type: "session.started" }
  | { type: "session.input_transcript.delta"; delta: string; start_ms: number; end_ms: number }
  | { type: "session.output_transcript.delta"; delta: string; start_ms: number; end_ms: number }
  | { type: "session.delegation.created"; delegation: { id: string; target: "client" }; offset_ms: number }
  | { type: "session.usage.updated"; usage: { seconds: number } }
  | { type: "session.closed"; usage: { seconds: number }; reason: string }
  | { type: "error"; error: { code: string } }
  | { type: "info"; info: Record<string, unknown> }
  /** Audio mirrors. The controller skips these (it renders voice from the media connection); smoke tests and tools may read them. */
  | { type: "session.input_audio.delta"; delta: string; start_ms: number; end_ms: number }
  | { type: "session.output_audio.delta"; delta: string; start_ms: number; end_ms: number };

/** Commands the controller sends on the sideband (live-call-controller.ts send / append). */
export type SidebandCommand =
  | { type: "session.close" }
  | { type: "session.instructions.append"; delegation_id: string | null; content: string; event_id: string }
  | { type: "session.thinking.append"; delegation_id: string | null; content: string; event_id: string }
  | { type: "session.commentary.append"; delegation_id: string | null; content: string; event_id: string }
  /** Verbatim copy of a delegated answer; spoken like commentary. */
  | { type: "session.speech.append"; delegation_id: string | null; content: string; event_id: string };

/** The six server events allowed on the client data channel (LIVE_DATA_CHANNEL in live-call.ts). */
export const DATA_CHANNEL_EVENTS = new Set([
  "session.started",
  "session.input_transcript.delta",
  "session.output_transcript.delta",
  "session.closed",
  "error",
  "info",
]);

/** The only client event the channel accepts (LIVE_DATA_CHANNEL.allowed_client_events). */
export const CLIENT_EVENT_CLOSE = "session.close";

/** Status codes MausBot maps to friendly call errors (createSessionError). */
export const STATUS = {
  badRequest: 400,
  badKey: 401,
  unknown: 404,
  rateLimit: 429,
  server: 500,
} as const;
