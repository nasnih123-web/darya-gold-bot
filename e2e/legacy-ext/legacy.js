// TEST ONLY (never shipped). The panel-host logic of DaryaGold-bot 1.2.0 … 1.3.0, copied from Panel.mount()
// and ContentApp.activate(): shared id «dg-latency-bot-host»; mount() removes every other element with that
// id; the MutationObserver guard re-mounts when the host disappears. One instance only in the E2E (two of
// these would remove each other forever — see src/tests/multi-install.test.ts).
(() => {
  if (location.pathname !== "/market/demo/mazaneh") return;
  const ID = "dg-latency-bot-host";
  let host = null;
  const mount = () => {
    for (const e of Array.from(document.querySelectorAll(`#${ID}`))) if (e !== host) e.remove();
    if (host && host.isConnected) return;
    if (!host) {
      host = document.createElement("div");
      host.id = ID;
      host.setAttribute("data-dg-ext", "panel");
      host.style.cssText = "position:fixed;top:8px;left:8px;width:120px;height:40px;z-index:2147483646;";
      const r = host.attachShadow({ mode: "closed" });
      r.textContent = "LEGACY 1.2.1 panel (E2E simulator)";
    }
    document.body.appendChild(host);
  };
  mount();
  new MutationObserver(() => {
    if (!(host && host.isConnected)) mount();
    if (document.querySelectorAll(`#${ID}`).length > 1) mount();
  }).observe(document.documentElement, { childList: true, subtree: true });
  document.documentElement.setAttribute("data-e2e-legacy-loaded", "1");
})();
