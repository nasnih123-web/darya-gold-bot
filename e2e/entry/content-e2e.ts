/**
 * E2E-ONLY content-script entry (never shipped). Identical to src/extension/content/main.ts except
 * that it injects a TEST signal source read from the LOCAL FIXTURE page's
 * <html data-e2e-signal='{"id":…,"direction":"BUY","expectedNetLines":30,"ttlMs":60000}'> attribute,
 * because the real-data latency analysis cannot produce a signal on a fixture. Every gate, the
 * engine and the DomPageActuator are the production code.
 */
import { ContentApp } from "../../src/extension/content/app";
import { EXT_VERSION } from "../../src/extension/version";
import { ChromeStorageBackend, TypedStore } from "../../src/storage/kv";
import type { Request, Response } from "../../src/extension/messages";
import type { EntrySignal } from "../../src/core/execution/gate";
import { COPIER_KEYS, isCopierConfig, isCopierMsg, type CopierMsg } from "../../src/core/copier/state";

const w = window as unknown as { __dgLatencyBotLoaded?: boolean };
if (!w.__dgLatencyBotLoaded) {
  w.__dgLatencyBotLoaded = true;
  const app = new ContentApp({
    doc: document,
    win: window,
    kv: new TypedStore(new ChromeStorageBackend()),
    send: (req: Request) => chrome.runtime.sendMessage<Request, Response>(req),
    copierSend: (m: CopierMsg) => chrome.runtime.sendMessage(m),
    // 1.3.1: version + extension id + random token ⇒ a panel host id no other build or instance shares.
    instanceKey: `${EXT_VERSION}-${chrome.runtime.id.slice(0, 8)}-${Array.from(crypto.getRandomValues(new Uint8Array(4)), (b) => b.toString(16).padStart(2, "0")).join("")}`,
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
  // 1.3 TRADE COPIER wiring — identical to src/extension/content/main.ts.
  const kv = new TypedStore(new ChromeStorageBackend());
  chrome.runtime.onMessage.addListener((msg: unknown, sender) => {
    if (sender.id !== chrome.runtime.id || sender.tab || !isCopierMsg(msg)) return false;
    void app.copier?.onMessage(msg);
    return false;
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !app.copier) return;
    if (COPIER_KEYS.config in changes) void kv.read(COPIER_KEYS.config, isCopierConfig).then((c) => c && app.copier?.applyConfig(c));
    if (COPIER_KEYS.command in changes) void kv.read(COPIER_KEYS.command, (x: unknown): x is unknown => x !== null).then((c) => app.copier?.onCommand(c));
  });
}
