/** Generic-site content-script entry (1.2): observation + dry run only; no click code in this bundle. */
import { GenericApp } from "./generic-app";
import { ChromeStorageBackend, TypedStore } from "../../storage/kv";
import type { Request, Response } from "../messages";

declare global {
  interface Window {
    __dgGenericLoaded?: boolean;
  }
}

if (!window.__dgGenericLoaded) {
  window.__dgGenericLoaded = true;
  const app = new GenericApp({
    doc: document,
    win: window,
    kv: new TypedStore(new ChromeStorageBackend()),
    send: (req: Request) => chrome.runtime.sendMessage<Request, Response>(req),
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && app.picking) {
      app.picking = null;
      app.render();
    }
  });
  void app.init();
}
