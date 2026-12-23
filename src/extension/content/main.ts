/** Content-script entry: wires chrome.* to the testable ContentApp. */
import { ContentApp } from "./app";
import { ChromeStorageBackend, TypedStore } from "../../storage/kv";
import type { Request, Response } from "../messages";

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
  });
  void app.init();
}
