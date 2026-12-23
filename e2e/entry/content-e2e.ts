/**
 * E2E-ONLY content-script entry (never shipped). Identical to src/extension/content/main.ts except
 * that it injects a TEST signal source read from the LOCAL FIXTURE page's
 * <html data-e2e-signal='{"id":…,"direction":"BUY","expectedNetLines":30,"ttlMs":60000}'> attribute,
 * because the real-data latency analysis cannot produce a signal on a fixture. Every gate, the
 * engine and the DomPageActuator are the production code.
 */
import { ContentApp } from "../../src/extension/content/app";
import { ChromeStorageBackend, TypedStore } from "../../src/storage/kv";
import type { Request, Response } from "../../src/extension/messages";
import type { EntrySignal } from "../../src/core/execution/gate";

const w = window as unknown as { __dgLatencyBotLoaded?: boolean };
if (!w.__dgLatencyBotLoaded) {
  w.__dgLatencyBotLoaded = true;
  const app = new ContentApp({
    doc: document,
    win: window,
    kv: new TypedStore(new ChromeStorageBackend()),
    send: (req: Request) => chrome.runtime.sendMessage<Request, Response>(req),
    testSignalSource: (): EntrySignal | null => {
      const raw = document.documentElement.getAttribute("data-e2e-signal");
      if (!raw) return null;
      try {
        const j = JSON.parse(raw) as { id: string; direction: "BUY" | "SELL"; expectedNetLines: number; expiresAtUtcMs: number };
        return { id: j.id, direction: j.direction, expectedNetLines: j.expectedNetLines, expiresAtUtcMs: j.expiresAtUtcMs, reason: "E2E FIXTURE signal", autoTradeEligible: true };
      } catch {
        return null;
      }
    },
  });
  void app.init();
}
