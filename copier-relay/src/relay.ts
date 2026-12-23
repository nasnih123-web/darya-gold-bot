/**
 * TRADE COPIER local relay — Node entry (1.3.0-dev). Bundled to copier-relay.cjs (no npm install needed).
 *
 *   node copier-relay.cjs            → random free port on 127.0.0.1, prints the pairing code
 *   node copier-relay.cjs --port 51873 --log relay-log.jsonl
 *
 * Binds 127.0.0.1 ONLY (never 0.0.0.0, never a LAN address). No internet access. A fresh pairing
 * secret is generated at every start, so restarting the relay means pairing both browsers again.
 */
import { WebSocketServer } from "ws";
import { appendFileSync } from "node:fs";
import { RelayHub, originAllowed, type RelayLogLine } from "./relay-core";
import { formatPairing, newSecret } from "../../src/core/copier/pairing";
import { hiResNow } from "../../src/core/copier/protocol";

export const RELAY_HOST = "127.0.0.1";
export const RELAY_VERSION = "1.3.0-dev";

export interface StartedRelay {
  readonly port: number;
  readonly code: string;
  readonly hub: RelayHub;
  close(): Promise<void>;
}

export async function startRelay(opts: { port?: number; secret?: string; log?: (l: RelayLogLine) => void } = {}): Promise<StartedRelay> {
  const secret = opts.secret ?? newSecret();
  const log = opts.log ?? (() => undefined);
  const hub = new RelayHub({ secret, now: hiResNow, log, setTimer: (fn, ms) => setTimeout(fn, ms), clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) });
  const wss = new WebSocketServer({
    host: RELAY_HOST,
    port: opts.port ?? 0,
    path: "/copier",
    maxPayload: 16_384,
    perMessageDeflate: false,
    verifyClient: (info: { origin?: string }) => originAllowed(info.origin),
  });
  await new Promise<void>((res, rej) => {
    wss.once("listening", () => res());
    wss.once("error", rej);
  });
  wss.on("connection", (ws, req) => {
    ws.binaryType = "nodebuffer";
    // Disable Nagle so a forwarded frame is not held back (latency).
    (req.socket as { setNoDelay?: (v: boolean) => void }).setNoDelay?.(true);
    const h = hub.accept({ send: (t) => ws.send(t), close: (c, r) => ws.close(c, r) }, req.headers.origin ?? null);
    ws.on("message", (data, isBinary) => {
      if (isBinary) return void ws.close(4002, "text only");
      void h.onMessage(data.toString());
    });
    ws.on("close", () => h.onClose());
    ws.on("error", () => h.onClose());
  });
  const addr = wss.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    port,
    code: formatPairing({ port, secret }),
    hub,
    close: () =>
      new Promise<void>((res) => {
        for (const c of wss.clients) c.terminate();
        wss.close(() => res());
      }),
  };
}

export async function runCli(argv: readonly string[]): Promise<void> {
  const arg = (name: string): string | undefined => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const port = arg("--port") ? Number(arg("--port")) : 0;
  const logFile = arg("--log");
  const write = (l: RelayLogLine) => {
    const line = JSON.stringify({ t: new Date().toISOString(), ...l });
    if (l.ev !== "FORWARD") console.log(line);
    else console.log(`FORWARD ${l.kind} ${l.eventId} relay ${((l.relayOutMs ?? 0) - (l.relayInMs ?? 0)).toFixed(2)} ms, sender→relay ${((l.relayInMs ?? 0) - (l.senderSentMs ?? 0)).toFixed(2)} ms`);
    if (logFile) appendFileSync(logFile, line + "\n");
  };
  const r = await startRelay({ port, log: write });
  console.log("");
  console.log(`DaryaGold trade-copier relay ${RELAY_VERSION} — listening on ${RELAY_HOST}:${r.port} (this PC only, no internet)`);
  console.log("کد جفت‌سازی (در پنجرهٔ افزونهٔ مرورگر اصلی وارد کنید، سپس همان را در مرورگر دوم):");
  console.log("");
  console.log(`    ${r.code}`);
  console.log("");
  console.log("این پنجره را تا پایان کار باز نگه دارید. بستن آن = قطع کپی (دنبال‌کننده هیچ کاری نمی‌کند). Ctrl+C برای خروج.");
  const stop = () => void r.close().then(() => process.exit(0));
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}
