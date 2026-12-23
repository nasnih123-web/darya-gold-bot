/**
 * MV3 service worker entry. Wires chrome.* APIs to the testable handler.
 * Network access: only the public ounce endpoint (host_permissions). No request is ever made
 * to DaryaGold's private/hidden APIs.
 */
import { createHandler } from "./handler";
import { ChromeStorageBackend, TypedStore } from "../../storage/kv";
import { HistoryDb } from "../../storage/history-db";

const handle = createHandler({
  kv: new TypedStore(new ChromeStorageBackend()),
  fetchJson: async (url) => {
    const r = await fetch(url, { cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer" });
    let json: unknown = null;
    try {
      json = await r.json();
    } catch {
      json = null;
    }
    return { status: r.status, json };
  },
  openDb: () => HistoryDb.open(),
});

chrome.runtime.onMessage.addListener((msg: unknown, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return false;
  void handle(msg, sender.url ?? sender.tab?.url).then(sendResponse);
  return true; // async response
});
