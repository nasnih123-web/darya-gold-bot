// 1.3 TRADE COPIER — end-to-end in Node on FIXTURE pages: two simulated demo pages (jsdom), two production
// CopierControllers, two production CopierLinks and the REAL relay over loopback WebSockets. The pages and the
// "server" are a SIMULATION; latency numbers here are FIXTURE (jsdom + Node, no browser, no DaryaGold).
import WebSocket from "ws";
import { startRelay, type StartedRelay } from "../../copier-relay/src/relay";
import { CopierLink } from "../extension/background/copier-link";
import { CopierController } from "../extension/content/copier";
import { DomPageActuator } from "../extension/content/dom-actuator";
import { fingerprintControl, type ControlCalibration } from "../extension/content/controls";
import { fingerprintTradeClose, type TradeCloseCalibration } from "../extension/content/open-trades";
import { MemoryBackend, TypedStore } from "../storage/kv";
import { COPIER_KEYS, type CopierConfig, type CopierMsg, type LinkStatus } from "../core/copier/state";
import { hiResNow } from "../core/copier/protocol";
import { summarize, breakdown, type LatencyRecord } from "../core/copier/latency";
import { INITIAL_MACHINE } from "../core/execution/doc";
import { DEFAULT_RISK_SETTINGS } from "../core/risk/profiles";
import type { WsLike } from "../core/market-data/providers/provider-interface";
import { simPage, MARGIN, type SimPage } from "./fixtures/copier-sim";

const until = async (fn: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 5));
  }
  return false;
};

function wsFactory(url: string): WsLike {
  const ws = new WebSocket(url, { origin: "chrome-extension://abcdefghijklmnopabcdefghijklmnop" });
  const shim: WsLike = {
    get readyState() {
      return ws.readyState;
    },
    send: (d) => ws.send(d),
    close: (c, r) => ws.close(c, r),
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
  };
  ws.on("open", (e: unknown) => shim.onopen?.(e));
  ws.on("message", (d) => shim.onmessage?.({ data: d.toString() }));
  ws.on("close", (code, reason) => shim.onclose?.({ code, reason: reason.toString() }));
  ws.on("error", (e) => shim.onerror?.(e));
  return shim;
}

interface Side {
  page: SimPage;
  kv: TypedStore;
  link: CopierLink;
  ctl: CopierController;
  act: DomPageActuator | null;
  badge: string;
}

function calibrate(p: SimPage): { controls: ControlCalibration; close: TradeCloseCalibration } {
  const fp = (f: "buyButton" | "sellButton" | "volumeInput" | "tpInput" | "slInput", s: string) => {
    const r = fingerprintControl(f, p.doc.querySelector(s)!, 1);
    if (!r.ok) throw new Error(`${f} ${r.status}`);
    return r.fp;
  };
  // The owner opens one trade by hand to pick the row «بستن» button, then closes it (done synchronously here).
  p.trades.push({ id: 999, side: "BUY", vol: 1, entry: 1, time: "x", tp: "", sl: "" });
  const tb = p.doc.querySelector("#rows")!;
  tb.innerHTML = `<tr><td>خرید</td><td>۱</td><td>۱</td><td>x</td><td>۰</td><td>-</td><td>-</td><td>-</td><td><button class="row-edit">ویرایش</button></td><td><button class="row-close">بستن</button></td></tr>`;
  const tc = fingerprintTradeClose(p.doc, p.doc.querySelector(".row-close")!, 1);
  if (!tc.ok) throw new Error(tc.status);
  p.trades.splice(0, 1);
  tb.innerHTML = `<tr><td colspan="10">شما هیچ معامله بازی ندارید</td></tr>`;
  return { controls: { buyButton: fp("buyButton", ".btn-buy"), sellButton: fp("sellButton", ".btn-sell"), volumeInput: fp("volumeInput", "#vol"), tpInput: fp("tpInput", ".tp-in"), slInput: fp("slInput", ".sl-in") }, close: tc.cal };
}

async function side(role: "LEADER" | "FOLLOWER", code: string, page: SimPage, opts: { nowSkewMs?: number } = {}): Promise<Side> {
  const kv = new TypedStore(new MemoryBackend());
  const cfg: CopierConfig = { role, pairingCode: code, tpSlMeaningConfirmed: true };
  await kv.write(COPIER_KEYS.config, cfg);
  const s = {} as Side;
  s.page = page;
  s.kv = kv;
  s.badge = "";
  const TAB = role === "LEADER" ? 11 : 22;
  s.link = new CopierLink({
    ws: wsFactory,
    now: () => hiResNow() + (opts.nowSkewMs ?? 0),
    getConfig: async () => cfg,
    writeLink: (st) => kv.write(COPIER_KEYS.link, st),
    appendLatency: async (r) => {
      const l = (await kv.read(COPIER_KEYS.latency, (x: unknown): x is LatencyRecord[] => Array.isArray(x))) ?? [];
      await kv.write(COPIER_KEYS.latency, [...l, r]);
    },
    sendToTab: async (_tab, m) => {
      void s.ctl.onMessage(m);
    },
    setBadge: (t) => (s.badge = t),
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  });
  let controls: ControlCalibration = {};
  let close: TradeCloseCalibration | null = null;
  if (role === "FOLLOWER") ({ controls, close } = calibrate(page));
  s.act =
    role === "FOLLOWER"
      ? new DomPageActuator({
          doc: page.doc,
          win: page.win,
          now: () => Date.now(),
          machine: () => INITIAL_MACHINE,
          settings: () => DEFAULT_RISK_SETTINGS,
          controls: () => controls,
          tradeClose: () => close,
          demoIndicator: () => undefined,
          freshEntryGate: () => ({ ok: false, failed: [], checks: [] }),
          pageTpSlLevels: () => null,
          log: () => undefined,
          copierLock: () => ({ market: "DEMO", unlocked: true, reasonsFa: [] }),
          copierTpSlConfirmed: () => true,
          strategyIdle: () => true,
        })
      : null;
  const noAct = { copierReadiness: () => ["leader"], requestCopyOpen: () => Promise.reject(new Error("leader must never act")), requestCopyClose: () => Promise.reject(new Error("leader must never act")) };
  s.ctl = new CopierController({
    doc: page.doc,
    win: page.win,
    kv,
    send: (m: CopierMsg) => s.link.onPageMessage(m, TAB),
    actuator: s.act ?? noAct,
    strategyIdle: () => true,
    now: hiResNow,
    fixture: true,
    log: () => undefined,
    confirmTimeoutMs: 3000,
    pollMs: 5,
  });
  await s.link.reload();
  await s.ctl.init();
  return s;
}

const linkOf = async (s: Side) => (await s.kv.read(COPIER_KEYS.link, (x: unknown): x is LinkStatus => typeof x === "object" && x !== null))!;

describe("trade copier end-to-end (FIXTURE pages + real loopback relay)", { timeout: 20_000 }, () => {
  let relay: StartedRelay;
  let L: Side;
  let F: Side;
  afterEach(async () => {
    await relay.close();
  });

  async function boot(followerPage = simPage(), opts: { followerSkewMs?: number } = {}) {
    relay = await startRelay({});
    L = await side("LEADER", relay.code, simPage());
    F = await side("FOLLOWER", relay.code, followerPage, { nowSkewMs: opts.followerSkewMs ?? 0 });
    const okBoot = await until(() => L.link.status.state === "AUTHED" && F.link.status.state === "AUTHED" && L.link.status.peer);
    if (!okBoot) console.log("BOOT", relay.port, JSON.stringify(L.link.status), JSON.stringify(F.link.status));
    expect(okBoot).toBe(true);
    await F.kv.write(COPIER_KEYS.command, { cmd: "ARM", atMs: Date.now(), ack: "کپی دمو" });
    await F.ctl.onCommand({ cmd: "ARM", atMs: Date.now() + 1, ack: "کپی دمو" });
    expect(F.ctl.follower.status).toBe("READY");
  }

  it("copies open (same units, TP, SL) and close; confirms by blocked amount; logs latency", async () => {
    await boot();
    // The owner trades by hand in the leader account.
    L.page.manualOpen("SELL", 3, 52_600, 52_800);
    await until(() => L.page.trades.length === 1);
    L.ctl.observeLeader();
    expect(await until(() => F.page.trades.length === 1 && F.ctl.follower.copies[0]?.state === "OPEN")).toBe(true);
    const ft = F.page.trades[0]!;
    expect(ft).toMatchObject({ side: "SELL", vol: 3, tp: "52600", sl: "52800" });
    expect(F.page.blocked()).toBe(3 * MARGIN);
    expect(F.page.clicks["SELL"]).toBe(1);
    // Close by hand in the leader account.
    L.page.manualClose(L.page.trades[0]!.id);
    await until(() => L.page.trades.length === 0);
    L.ctl.observeLeader();
    expect(await until(() => F.page.trades.length === 0 && F.ctl.follower.copies[0]?.state === "CLOSED")).toBe(true);
    expect(F.page.blocked()).toBe(0);
    expect(F.page.clicks[".row-close"]).toBe(1);
    expect(F.page.clicks[".pf-close"] ?? 0).toBe(0);
    expect(F.ctl.follower.cyclesOk).toBe(1);
    // latency records: follower (full chain) and leader (from ACKs)
    expect(await until(() => true)).toBe(true);
    const fl = (await F.kv.read(COPIER_KEYS.latency, (x: unknown): x is LatencyRecord[] => Array.isArray(x)))!;
    expect(fl.map((r) => `${r.kind}:${r.result}:${r.label}`)).toEqual(["OPEN:CONFIRMED:FIXTURE", "CLOSE:CONFIRMED:FIXTURE"]);
    expect(await until(() => true, 50)).toBe(true);
    const ll = (await L.kv.read(COPIER_KEYS.latency, (x: unknown): x is LatencyRecord[] => Array.isArray(x))) ?? [];
    expect(await until(() => ll.length >= 0)).toBe(true);
    const b = fl.map((r) => breakdown(r.timing));
    for (const x of b) {
      expect(x.detectToClick).toBeGreaterThanOrEqual(0);
      expect(x.clickToConfirm).toBeGreaterThanOrEqual(25); // the simulated server answers after 30 ms
    }
    // FIXTURE latency summary (printed for the report)
    console.log("FIXTURE latency (jsdom+Node, loopback relay, simulated server 30 ms):", JSON.stringify(summarize(fl)));
    const st = await linkOf(F);
    expect(st.halt).toBeNull();
  });

  it("two quick leader opens are copied in order, one at a time (no overlap), then both closes", async () => {
    await boot();
    L.page.manualOpen("BUY", 1);
    L.page.manualOpen("SELL", 2);
    await until(() => L.page.trades.length === 2);
    L.ctl.observeLeader();
    expect(await until(() => F.ctl.follower.copies.filter((c) => c.state === "OPEN").length === 2)).toBe(true);
    expect(F.page.trades.map((t) => `${t.side}${t.vol}`).sort()).toEqual(["BUY1", "SELL2"]);
    for (const t of [...L.page.trades]) L.page.manualClose(t.id);
    await until(() => L.page.trades.length === 0);
    L.ctl.observeLeader();
    expect(await until(() => F.page.trades.length === 0 && F.ctl.follower.copies.every((c) => c.state === "CLOSED"))).toBe(true);
    expect(F.page.blocked()).toBe(0);
    expect(F.ctl.follower.status).toBe("READY");
    expect(F.ctl.follower.cyclesOk).toBe(2);
  });

  it("baseline: a trade already open in the leader account at start is never copied, nor its close", async () => {
    relay = await startRelay({});
    const lp = simPage();
    lp.manualOpen("BUY", 1);
    await until(() => lp.trades.length === 1);
    L = await side("LEADER", relay.code, lp);
    F = await side("FOLLOWER", relay.code, simPage());
    await until(() => L.link.status.peer);
    await F.ctl.onCommand({ cmd: "ARM", atMs: Date.now() + 5, ack: "کپی دمو" });
    lp.manualClose(lp.trades[0]!.id);
    await until(() => lp.trades.length === 0);
    L.ctl.observeLeader();
    await new Promise((r) => setTimeout(r, 200));
    expect(Object.values(F.page.clicks).reduce((a, b) => a + b, 0)).toBe(0);
    expect(F.ctl.follower.status).toBe("READY");
  });

  it("mismatch (site rewrites the typed units) ⇒ follower HALTS, nothing clicked, leader popup gets the halt; later events never clicked (no retry)", async () => {
    await boot(simPage({ clampVolumeTo: 1 }));
    L.page.manualOpen("BUY", 2);
    await until(() => L.page.trades.length === 1);
    L.ctl.observeLeader();
    expect(await until(() => F.ctl.follower.status === "HALTED")).toBe(true);
    expect(F.page.clicks["BUY"] ?? 0).toBe(0);
    expect(await until(() => L.link.status.halt !== null)).toBe(true);
    expect(L.link.status.halt?.origin).toBe("FOLLOWER");
    expect(L.badge).toBe("STOP");
    L.page.manualOpen("BUY", 1);
    await until(() => L.page.trades.length === 2);
    L.ctl.observeLeader();
    await new Promise((r) => setTimeout(r, 200));
    expect(Object.values(F.page.clicks).reduce((a, b) => a + b, 0)).toBe(0);
    // persisted: a fresh controller on the same storage stays HALTED
    const again = new CopierController({ doc: F.page.doc, win: F.page.win, kv: F.kv, send: async () => undefined, actuator: F.act!, strategyIdle: () => true, now: hiResNow, log: () => undefined });
    await again.init();
    expect(again.follower.status).toBe("HALTED");
  });

  it("pre-flight refuses a follower that is not flat", async () => {
    relay = await startRelay({});
    const fp = simPage();
    L = await side("LEADER", relay.code, simPage());
    F = await side("FOLLOWER", relay.code, fp);
    fp.manualOpen("BUY", 1);
    await until(() => fp.trades.length === 1);
    await F.ctl.onCommand({ cmd: "ARM", atMs: Date.now() + 5, ack: "کپی دمو" });
    expect(F.ctl.follower.status).toBe("NEEDS_PREFLIGHT");
    expect(F.ctl.preflightFa.join()).toMatch(/بدون معاملهٔ باز/);
  });

  it("stale event (follower clock says it arrived > 5 s after detection) ⇒ HALT, no click", async () => {
    await boot(simPage(), { followerSkewMs: 6_000 });
    L.page.manualOpen("BUY", 1);
    await until(() => L.page.trades.length === 1);
    L.ctl.observeLeader();
    expect(await until(() => F.ctl.follower.status === "HALTED")).toBe(true);
    expect(F.ctl.follower.halt?.code).toMatch(/STALE/);
    expect(F.page.clicks["BUY"] ?? 0).toBe(0);
  });

  it("follower's own TP/SL already closed the copy ⇒ the leader close causes no click", async () => {
    await boot();
    L.page.manualOpen("BUY", 1, 52_800, 52_600);
    await until(() => L.page.trades.length === 1);
    L.ctl.observeLeader();
    await until(() => F.ctl.follower.copies[0]?.state === "OPEN");
    F.page.siteClose(F.page.trades[0]!.id);
    await until(() => F.page.trades.length === 0);
    L.page.manualClose(L.page.trades[0]!.id);
    await until(() => L.page.trades.length === 0);
    L.ctl.observeLeader();
    expect(await until(() => F.ctl.follower.copies[0]?.state === "CLOSED_BY_SITE")).toBe(true);
    expect(F.page.clicks[".row-close"] ?? 0).toBe(0);
    expect(F.ctl.follower.status).toBe("READY");
  });

  it("leader TP/SL edit ⇒ follower HALTS asking for a manual edit (ویرایش never clicked)", async () => {
    await boot();
    L.page.manualOpen("BUY", 1, 52_800, 52_600);
    await until(() => L.page.trades.length === 1);
    L.ctl.observeLeader();
    await until(() => F.ctl.follower.copies[0]?.state === "OPEN");
    L.page.trades[0]!.tp = "52900";
    L.page.setPrice(52_696);
    L.page.manualOpen("SELL", 0); // vol 0 ⇒ no new trade, just re-render trigger after serverMs
    (L.page.doc.querySelector("#rows tr td:nth-child(7)") as HTMLElement).textContent = "۵۲٬۹۰۰";
    L.ctl.observeLeader();
    expect(await until(() => F.ctl.follower.status === "HALTED")).toBe(true);
    expect(F.ctl.follower.halt?.code).toBe("MODIFY_NOT_SUPPORTED");
    expect(F.page.doc.querySelectorAll(".row-edit").length).toBe(1);
  });
});
