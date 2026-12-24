/** Content-script entry: wires chrome.* to the testable ContentApp. */
import { ContentApp } from "./app";
import { EXT_VERSION } from "../version";
import { ChromeStorageBackend, TypedStore } from "../../storage/kv";
import type { Request, Response } from "../messages";
import { COPIER_KEYS, isCopierConfig, isCopierMsg, type CopierMsg } from "../../core/copier/state";

declare global {
  interface Window {
    __dgLatencyBotLoaded?: boolean;
  }
}

if (!window.__dgLatencyBotLoaded) {
  window.__dgLatencyBotLoaded = true;
  const app = new ContentApp({
    doc: document,
    win: window,
    kv: new TypedStore(new ChromeStorageBackend()),
    send: (req: Request) => chrome.runtime.sendMessage<Request, Response>(req),
    copierSend: (m: CopierMsg) => chrome.runtime.sendMessage(m),
    // 1.3.1: version + extension id + random token ⇒ a panel host id no other build or instance shares.
    instanceKey: `${EXT_VERSION}-${chrome.runtime.id.slice(0, 8)}-${Array.from(crypto.getRandomValues(new Uint8Array(4)), (b) => b.toString(16).padStart(2, "0")).join("")}`,
  });
  void app.init();
  wireCopier(app);
}

/** 1.3 TRADE COPIER: service-worker → page messages and popup → page storage changes. */
function wireCopier(app: ContentApp): void {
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
