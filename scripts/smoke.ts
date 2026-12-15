/**
 * Smoke test — no engines, no mic, no MausBot needed (stub TTS + stub STT).
 *
 *   (a) POST /v1/live/sessions with a stub SDP: asserts answer shape and 401/404/400 codes.
 *   (b) attaches the sideband, pushes session.commentary.append, asserts TTS audio comes out.
 *   (c) feeds a fake user utterance, asserts session.delegation.created with the right offset_ms.
 *
 * Run: npm run smoke
 */
import assert from "node:assert/strict";
import WebSocket from "ws";
import { startServer } from "../src/server.js";
import { loadConfig } from "../src/config.js";

const STUB_OFFER = [
  "v=0",
  "o=- 123456789 2 IN IP4 127.0.0.1",
  "s=-",
  "t=0 0",
  "a=group:BUNDLE 0 1",
  "m=audio 9 UDP/TLS/RTP/SAVPF 111",
  "c=IN IP4 127.0.0.1",
  "a=ice-ufrag:wXyZ",
  "a=ice-pwd:abcdefghijklmnopqrstuvwx",
  "a=fingerprint:sha-256 " + Array.from({ length: 32 }, (_, i) => (i + 1).toString(16).padStart(2, "0")).join(":"),
  "a=setup:actpass",
  "a=mid:0",
  "a=sendrecv",
  "a=rtpmap:111 opus/48000/2",
  "m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
  "c=IN IP4 127.0.0.1",
  "a=ice-ufrag:wXyZ",
  "a=ice-pwd:abcdefghijklmnopqrstuvwx",
  "a=fingerprint:sha-256 " + Array.from({ length: 32 }, (_, i) => (i + 1).toString(16).padStart(2, "0")).join(":"),
  "a=setup:actpass",
  "a=mid:1",
  "a=sctp-port:5000",
  "a=max-message-size:262144",
].join("\r\n");

const KEY = "sk-smoke";

function post(url: string, key: string | null, body: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
    body: JSON.stringify(body),
  }).then(async (response) => ({ status: response.status, json: (await response.json()) as Record<string, unknown> }));
}

function sessionBody(model: string, sdp: string, voice?: string): unknown {
  return {
    session: {
      model,
      instructions: "smoke test instructions",
      delegation: { type: "client" },
      audio: { output: { voice: voice ?? "marin" } },
      client: {
        data_channel: {
          allowed_client_events: ["session.close"],
          allowed_server_events: [
            { type: "session.started" },
            { type: "session.input_transcript.delta" },
            { type: "session.output_transcript.delta" },
            { type: "session.closed" },
            { type: "error" },
            { type: "info" },
          ],
        },
      },
    },
    transport: { type: "webrtc", sdp },
  };
}

async function main(): Promise<void> {
  const logLines: string[] = [];
  const config = loadConfig({
    ...process.env,
    VG_PORT: "0",
    VG_KEY: KEY,
    VG_TTS_ENGINE: "stub",
    VG_STT_ENGINE: "stub",
    VG_VOICE_MAP: "marin=chatterbox-marin,cedar=chatterbox-cedar",
    VG_VOICE_DEFAULT: "chatterbox-default",
  });
  const server = await startServer(config, { log: (line) => logLines.push(line) });
  const base = `http://127.0.0.1:${server.port}`;
  const checks: string[] = [];

  // (a) session creation: auth, unknown model, unknown route, then the happy path.
  const noKey = await post(`${base}/v1/live/sessions`, null, sessionBody("", STUB_OFFER));
  assert.equal(noKey.status, 401, "missing key must 401");
  const badKey = await post(`${base}/v1/live/sessions`, "sk-wrong", sessionBody("", STUB_OFFER));
  assert.equal(badKey.status, 401, "wrong key must 401");
  const badBody = await post(`${base}/v1/live/sessions`, KEY, { session: {}, transport: { type: "webrtc" } });
  assert.equal(badBody.status, 400, "missing sdp must 400");
  const badModel = await post(`${base}/v1/live/sessions`, KEY, sessionBody("gpt-live-9", STUB_OFFER));
  assert.equal(badModel.status, 404, "unknown model must 404");
  const badRoute = await fetch(`${base}/v1/nope`).then((r) => r.status);
  assert.equal(badRoute, 404, "unknown route must 404");

  const created = await post(`${base}/v1/live/sessions`, KEY, sessionBody("", STUB_OFFER));
  assert.equal(created.status, 200, `session create must 200, got ${created.status}: ${JSON.stringify(created.json)}`);
  const createdJson = created.json as { session?: { id?: string }; transport?: { sdp?: string } };
  assert.ok(createdJson.session?.id, "answer must carry session.id");
  assert.ok((createdJson.transport?.sdp ?? "").includes("v=0"), "answer must carry an SDP");
  assert.ok((createdJson.transport?.sdp ?? "").includes("m="), "answer SDP must have media lines");
  const sessionId = createdJson.session.id;
  checks.push(`(a) 401/400/404/404 + 200 {session.id, transport.sdp} ok`);

  // (b) sideband: attach, expect session.started, push a commentary append, expect TTS audio out.
  const events: Record<string, unknown>[] = [];
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/v1/live/sessions/${sessionId}/attach`, {
    headers: { authorization: `Bearer ${KEY}` },
  });
  const started = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), 5000);
    ws.on("message", (data) => {
      const msg = JSON.parse(data.toString()) as { type?: string };
      events.push(msg);
      if (msg.type === "session.started") {
        clearTimeout(timer);
        resolve(true);
      }
    });
  });
  assert.ok(started, "sideband must emit session.started on attach");

  ws.send(
    JSON.stringify({
      type: "session.commentary.append",
      delegation_id: null,
      content: "hello from the smoke test",
      event_id: "smoke-1",
    }),
  );
  const audioDelta = await new Promise<Record<string, unknown> | null>((resolve) => {
    const timer = setTimeout(() => resolve(null), 5000);
    const onMessage = (data: Buffer): void => {
      const msg = JSON.parse(data.toString()) as { type?: string };
      events.push(msg);
      if (msg.type === "session.output_audio.delta") {
        clearTimeout(timer);
        ws.off("message", onMessage);
        resolve(msg);
      }
    };
    ws.on("message", onMessage);
  });
  assert.ok(audioDelta, "commentary append must produce TTS audio (session.output_audio.delta)");
  assert.ok((audioDelta.delta as string).length > 0, "audio delta must be non-empty");
  const transcript = events.find((e) => e.type === "session.output_transcript.delta") as { delta?: string } | undefined;
  assert.ok(transcript?.delta?.includes("hello from the smoke test"), "output transcript must echo the spoken line");
  checks.push("(b) sideband attach + commentary append → output transcript + TTS audio ok");

  // (c) fake user utterance → input transcript + delegation.created with offset_ms.
  const session = server.sessions.get(sessionId);
  assert.ok(session, "session must be registered");
  await session.feedUtterance("what is on the fridge list");
  const delegation = await new Promise<Record<string, unknown> | null>((resolve) => {
    const timer = setTimeout(() => resolve(null), 5000);
    const onMessage = (data: Buffer): void => {
      const msg = JSON.parse(data.toString()) as { type?: string; delegation?: { id?: string; target?: string }; offset_ms?: number };
      events.push(msg);
      if (msg.type === "session.delegation.created") {
        clearTimeout(timer);
        ws.off("message", onMessage);
        resolve(msg);
      }
    };
    ws.on("message", onMessage);
  });
  assert.ok(delegation, "user utterance must emit session.delegation.created");
  const delegationJson = delegation as { delegation?: { id?: string; target?: string }; offset_ms?: number };
  assert.equal(delegationJson.delegation?.target, "client", "delegation must target the client");
  assert.ok(delegationJson.delegation?.id, "delegation must carry an id");
  assert.equal(typeof delegationJson.offset_ms, "number", "delegation must carry numeric offset_ms");
  assert.ok((delegationJson.offset_ms as number) >= 0, "offset_ms must be on the session timeline");
  const inputDelta = events.find((e) => e.type === "session.input_transcript.delta") as { delta?: string } | undefined;
  assert.ok(inputDelta?.delta?.includes("fridge list"), "input transcript must carry the utterance");
  checks.push("(c) utterance → input transcript + delegation.created{target:client, offset_ms} ok");

  // (d) per-bot voices: every MausBot agent has its own voice name in session.audio.output.voice.
  // Mapped voices resolve through VG_VOICE_MAP and speak different audio; an unmapped name
  // falls back to VG_VOICE_DEFAULT and the fallback is logged.
  const voicedIds: string[] = [];
  for (const [voice, expected] of [
    ["marin", "chatterbox-marin"],
    ["cedar", "chatterbox-cedar"],
    ["some-bot-voice", "chatterbox-default"],
  ] as const) {
    const made = await post(`${base}/v1/live/sessions`, KEY, sessionBody("", STUB_OFFER, voice));
    assert.equal(made.status, 200, `voice session ${voice} must create`);
    const id = ((made.json as { session?: { id?: string } }).session?.id) ?? "";
    const session = server.sessions.get(id);
    assert.ok(session, "voice session must be registered");
    assert.equal(session.requestedVoice, voice, "requested voice must be preserved verbatim");
    assert.equal(session.voice, expected, `voice ${voice} must resolve to ${expected}`);
    voicedIds.push(id);
  }
  assert.ok(
    logLines.some((line) => line.includes("some-bot-voice") && line.includes("chatterbox-default")),
    "unmapped voice must be logged with its fallback",
  );

  const speakAndCollect = async (id: string): Promise<string> => {
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/v1/live/sessions/${id}/attach`, {
      headers: { authorization: `Bearer ${KEY}` },
    });
    await new Promise<void>((resolve) => ws.on("open", () => resolve()));
    const delta = new Promise<string>((resolve) => {
      const timer = setTimeout(() => resolve(""), 5000);
      ws.on("message", (data) => {
        const msg = JSON.parse(data.toString()) as { type?: string; delta?: string };
        if (msg.type === "session.output_audio.delta") {
          clearTimeout(timer);
          resolve(msg.delta ?? "");
        }
      });
    });
    ws.send(
      JSON.stringify({ type: "session.commentary.append", delegation_id: null, content: "same line both voices", event_id: `voice-${id}` }),
    );
    const audio = await delta;
    ws.close();
    return audio;
  };
  const audioMarin = await speakAndCollect(voicedIds[0]);
  const audioCedar = await speakAndCollect(voicedIds[1]);
  assert.ok(audioMarin.length > 0 && audioCedar.length > 0, "both mapped voices must speak");
  assert.notEqual(audioMarin, audioCedar, "two mapped voices must produce different audio");
  checks.push("(d) voice map: mapped voices resolve + differ in audio; unmapped falls back (logged) ok");

  // Clean close: session.close command ends the session with usage + reason.
  ws.send(JSON.stringify({ type: "session.close" }));
  const closed = await new Promise<Record<string, unknown> | null>((resolve) => {
    const timer = setTimeout(() => resolve(null), 5000);
    const onMessage = (data: Buffer): void => {
      const msg = JSON.parse(data.toString()) as { type?: string };
      if (msg.type === "session.closed") {
        clearTimeout(timer);
        ws.off("message", onMessage);
        resolve(msg);
      }
    };
    ws.on("message", onMessage);
  });
  assert.ok(closed, "session.close must end with session.closed");
  const closedJson = closed as { usage?: { seconds?: number }; reason?: string };
  assert.equal(closedJson.reason, "remote_hangup");
  assert.equal(typeof closedJson.usage?.seconds, "number");
  checks.push("(extra) session.close → session.closed{usage, reason:remote_hangup} ok");

  ws.close();
  await server.close();
  for (const line of checks) console.log(`SMOKE PASS ${line}`);
  console.log("SMOKE PASS all");
}

main().catch((error) => {
  console.error("SMOKE FAIL", error);
  process.exit(1);
});
