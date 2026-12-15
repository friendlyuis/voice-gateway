# voice-gateway

A standalone Node/TypeScript server that speaks MausBot's GPT-Live wire contract, so Live
calls can run with **Service = "custom endpoint"** in the call settings. Point MausBot at
`http://127.0.0.1:<port>/v1`, give it the gateway's key, and the call runs on local
engines instead of OpenAI: **Chatterbox** for the voice out, **faster-whisper** for the
ears in.

Contract source of truth: [`server/live-call.ts`](https://github.com/milind-soni/OpenMausBot/blob/main/server/live-call.ts)
and [`server/live-call-controller.ts`](https://github.com/milind-soni/OpenMausBot/blob/main/server/live-call-controller.ts)
in `milind-soni/OpenMausBot` — this repo implements exactly what those two files send and
read.

## What it implements

| Piece | Behaviour |
| --- | --- |
| `POST /v1/live/sessions` | Bearer key; SDP offer in (`transport: {type:"webrtc", sdp}`), SDP answer out (`{session:{id}, transport:{sdp}}`). Answers inside 20 s (loopback, in-memory). Codes are part of the contract: **400** bad request, **401** bad key, **404** unknown model or route, **429** rate limit, **5xx** otherwise — MausBot maps them to friendly call errors. An empty model means `gpt-live-1`; any other model name is accepted-and-logged except names not served here (404). |
| WebRTC peer | werift (pure JS) terminates the MausBot client's media + data channel. The client's data channel carries **only** MausBot's `allowed_server_events` list: `session.started`, `session.input_transcript.delta`, `session.output_transcript.delta`, `session.closed`, `error`, `info`. The client may send only `session.close`. |
| `WS /v1/live/sessions/:id/attach` | Bearer sideband. Gateway emits `session.started`; `session.input_transcript.delta {delta, start_ms, end_ms}` (user speech only); `session.output_transcript.delta`; `session.delegation.created {delegation:{id, target:"client"}, offset_ms}` when a user utterance needs the bot; `session.usage.updated` / `session.closed {usage:{seconds}, reason}`; `error {code}`. Audio mirrors (`session.input_audio.delta` / `session.output_audio.delta`, base64) ride the sideband too — the harness skips them, tests and tools read them. Commands in: `session.close` and `session.instructions.append` / `session.thinking.append` / `session.commentary.append` / `session.speech.append {delegation_id, content, event_id}` — **every appended line is spoken aloud through TTS**; that is how bot answers, status notes and approvals reach the user's ears. |
| Voice out | TTS. Default engine: an OpenAI-compatible `/v1/audio/speech` server — `scripts/tts-server.py` wraps `pip install chatterbox-tts` (LocalAI works too). The same server can serve MausBot's read-aloud voice. |
| Voice in | Local Whisper: `scripts/stt-server.py` (faster-whisper, CPU int8). Silence-based endpointing and 48k→16k resampling live in the gateway (`src/stt.ts`), so segments reach the model already cut. User speech only ever enters the transcript from the mic path; the gateway's own playback goes to the output track, so playback never feeds the input transcript. |
| Turn-taking | Barge-in: a user segment stops playback mid-sentence. |
| Loopback | http on `127.0.0.1` only (MausBot accepts http just there). Port and key via env. |

## Run it

```powershell
npm install
npm run build
npm start            # gateway on 127.0.0.1:8123 (VG_PORT to change)
```

Engines are optional for a first look — with no engines running the gateway still takes
sessions and speaks *stub* sine WAV (set `VG_TTS_ENGINE=stub`), which is what the smoke
test uses. For the real voice:

```powershell
pip install chatterbox-tts faster-whisper fastapi uvicorn
npm run engines      # starts scripts/tts-server.py (:8124) + scripts/stt-server.py (:8125)
npm start
```

First Chatterbox start downloads the model; first Whisper start downloads `base.en`.

### Smoke test

```powershell
npm run smoke
```

Needs no engines and no mic. It asserts (a) session creation auth + status codes +
answer shape against a stub SDP, (b) sideband attach → `session.commentary.append` → TTS
audio out, (c) a fake user utterance → `session.delegation.created` with `target:"client"`
and numeric `offset_ms`, plus a clean `session.close` → `session.closed`.

## Configuration (env)

| Var | Default | Meaning |
| --- | --- | --- |
| `VG_PORT` | `8123` | Loopback port for the gateway. |
| `VG_KEY` | *(open)* | Bearer key the gateway demands; MausBot stores it per host in Call settings. Empty = accept any key (dev only). |
| `VG_TTS_ENGINE` | `openai` | `openai` = OpenAI-compatible `/v1/audio/speech` (Chatterbox), `stub` = deterministic sine WAV. |
| `VG_TTS_URL` | `http://127.0.0.1:8124/v1` | Base URL of the TTS server. |
| `VG_TTS_VOICE` | `default` | Voice id passed to the engine. |
| `VG_STT_ENGINE` | `whisper` | `whisper` = faster-whisper sidecar, `stub` = canned transcripts. |
| `VG_STT_URL` | `http://127.0.0.1:8125/v1` | Base URL of the STT server. |
| `VG_STT_MODEL` | `base.en` | faster-whisper model name. |
| `VG_SILENCE_MS` | `600` | Silence that ends a user segment. |
| `VG_MIN_SPEECH_MS` | `200` | Voiced audio required before a segment counts. |
| `VG_VOICE_MAP` | *(empty)* | Bot voice → Chatterbox voice, comma-separated `from=to` pairs, e.g. `marin=chatterbox-marin,cedar=chatterbox-cedar`. |
| `VG_VOICE_DEFAULT` | `default` | Chatterbox voice used for names the map does not cover (the fallback is logged). |

### Per-bot voices

MausBot's live settings are per-bot, so the voice that arrives in
`session.audio.output.voice` is **that bot's** voice name. The gateway honours it: a name in
`VG_VOICE_MAP` is spoken by the mapped Chatterbox voice; any other name falls back to
`VG_VOICE_DEFAULT` and logs a line saying so. One gateway, every agent, no per-bot deploys.
The smoke test runs two mapped voices and asserts the spoken audio differs, plus the
unmapped fallback and its log line.

Swapping engines is config only: point `VG_TTS_URL` at any OpenAI-compatible speech server
(LocalAI, a hosted TTS) or flip `VG_TTS_ENGINE=stub`; same for `VG_STT_*`.

## Wire it into MausBot

1. Call settings → **Service: custom endpoint**.
2. Address: `http://127.0.0.1:8123/v1` (the gateway's `VG_PORT`).
3. Model: leave empty (means `gpt-live-1`).
4. Key: the same value as `VG_KEY` — MausBot stores it per host.
5. Start a Live call. Captions come from the transcript deltas; a delegated answer and any
   approval yes/no arrive as spoken lines because the controller appends them on the
   sideband and the gateway speaks every append.

## Known seams

- **Mic end-to-end needs a real machine with a microphone** (and speakers, for barge-in).
  On a headless box the call still negotiates, transcribes via the sideband hooks and
  speaks; the RTP mic path simply stays silent. `src/webrtc.ts` wraps every werift call
  defensively for exactly this reason.
- werift's audio-track API surface is version-sensitive: playback is best-effort and the
  sideband audio mirrors always carry the voice, so a werift change degrades one feature,
  not the session.
- Echo handling is the harness's job (it has the output transcript timings); the gateway
  emits input deltas untouched and gates only on silence.

## Layout

```
src/config.ts     env → typed config
src/contracts.ts  wire shapes + the allowed event lists, quoted from live-call.ts
src/tts.ts        TtsEngine: OpenAI-compatible (Chatterbox) + stub; WAV/PCM helpers
src/stt.ts        SttEngine: faster-whisper HTTP + stub; SilenceGate endpointer; resample
src/webrtc.ts     werift peer: SDP answer, data channel, mic PCM in, playback PCM out
src/session.ts    one Live session: event routing, sideband commands, barge-in, usage
src/server.ts     HTTP + WS routing, status codes, auth
src/engines.ts    engine factories
scripts/          smoke test, Chatterbox + Whisper sidecars, engine start script
```

MIT.
