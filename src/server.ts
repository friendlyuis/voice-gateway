/**
 * The gateway server: MausBot's GPT-Live wire contract over loopback HTTP + WS.
 *
 *   POST /v1/live/sessions            create a session (Bearer key, SDP offer in, SDP answer out)
 *   WS   /v1/live/sessions/:id/attach sideband (Bearer): events out, commands in
 *   GET  /v1/health                   liveness
 *
 * Status codes are part of the contract: 400 bad request, 401 bad key, 404 unknown model or
 * route, 429 rate limit, 5xx otherwise — MausBot maps them to friendly call errors.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import { WebSocketServer, type WebSocket } from "ws";
import { loadConfig, type GatewayConfig } from "./config.js";
import { LiveSession } from "./session.js";
import { STATUS } from "./contracts.js";

const MAX_BODY_BYTES = 256 * 1024; // SDP cap in live-call.ts is 64 KiB; room for instructions on top.

function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
  res.end(payload);
}

function bearer(req: IncomingMessage): string {
  const header = req.headers.authorization ?? "";
  return header.startsWith("Bearer ") ? header.slice(7) : "";
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

export interface GatewayServer {
  url: string;
  port: number;
  sessions: Map<string, LiveSession>;
  close: () => Promise<void>;
}

export async function startServer(
  config: GatewayConfig = loadConfig(),
  opts: { log?: (line: string) => void } = {},
): Promise<GatewayServer> {
  const sessions = new Map<string, LiveSession>();
  const authed = (req: IncomingMessage): boolean => !config.key || bearer(req) === config.key;

  const http = createServer((req, res) => {
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${config.port}`);
    const route = `${req.method ?? ""} ${url.pathname}`;

    if (req.method === "GET" && url.pathname === "/v1/health") {
      json(res, 200, { ok: true, port: config.port, tts: config.tts.engine, stt: config.stt.engine });
      return;
    }

    if (req.method === "POST" && url.pathname === "/v1/live/sessions") {
      if (!authed(req)) {
        json(res, STATUS.badKey, { error: { code: "bad_key", message: "Bearer key does not match the gateway key." } });
        return;
      }
      void readBody(req)
        .then(async (raw) => {
          let body: { session?: { model?: string; instructions?: string; audio?: { output?: { voice?: string } } }; transport?: { type?: string; sdp?: string } };
          try {
            body = JSON.parse(raw);
          } catch {
            json(res, STATUS.badRequest, { error: { code: "bad_request", message: "Body is not JSON." } });
            return;
          }
          const sdp = body.transport?.sdp;
          if (body.transport?.type !== "webrtc" || !sdp) {
            json(res, STATUS.badRequest, { error: { code: "bad_request", message: "transport must be {type: webrtc, sdp}." } });
            return;
          }
          const model = body.session?.model ?? "";
          // Empty model = gpt-live-1 (the custom-endpoint default). Anything else is logged and accepted
          // except names this gateway does not serve, which are a 404 per the contract.
          if (model && model !== "gpt-live-1") {
            json(res, STATUS.unknown, { error: { code: "unknown_model", message: `Model ${model} is not served here.` } });
            return;
          }
          const session = new LiveSession(
            { config, tts: makeTtsFor(config.tts), stt: makeSttFor(config.stt), log: opts.log },
            { model, instructions: body.session?.instructions, voice: body.session?.audio?.output?.voice, sdp },
          );
          sessions.set(session.id, session);
          const answerSdp = await session.ready();
          json(res, 200, { session: { id: session.id }, transport: { sdp: answerSdp } });
        })
        .catch((error: unknown) => {
          json(res, STATUS.server, { error: { code: "server_error", message: error instanceof Error ? error.message : String(error) } });
        });
      return;
    }

    json(res, STATUS.unknown, { error: { code: "unknown_route", message: `No route for ${route}.` } });
  });

  const wss = new WebSocketServer({ noServer: true });
  http.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${config.port}`);
    const match = /^\/v1\/live\/sessions\/([^/]+)\/attach$/.exec(url.pathname);
    const key = bearer(req) || url.searchParams.get("key") || "";
    if (!match) {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
      return;
    }
    const session = sessions.get(match[1]);
    if (!session) {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
      return;
    }
    if (config.key && key !== config.key) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      session.attach(ws);
      ws.on("message", (data: Buffer | string) => void session.command(data.toString()));
      ws.on("close", () => session.detach(ws));
    });
  });

  await new Promise<void>((resolve) => http.listen(config.port, "127.0.0.1", resolve));
  const port = (http.address() as { port: number }).port;

  return {
    url: `http://127.0.0.1:${port}/v1`,
    port,
    sessions,
    close: async () => {
      for (const session of sessions.values()) await session.close("gateway_shutdown");
      wss.close();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };
}

// Imported lazily-shaped to keep session.ts the only place engines are built.
import { makeTts as _makeTts, makeStt as _makeStt } from "./engines.js";
const makeTtsFor = _makeTts;
const makeSttFor = _makeStt;

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const config = loadConfig();
  const server = await startServer(config);
  console.log(
    `[voice-gateway] listening on ${server.url} (port ${server.port}) · tts=${config.tts.engine}@${config.tts.url} · stt=${config.stt.engine}@${config.stt.url} · key=${config.key ? "set" : "open"}`,
  );
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      void server.close().then(() => process.exit(0));
    });
  }
}
