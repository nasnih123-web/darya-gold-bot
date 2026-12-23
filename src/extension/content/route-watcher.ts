/**
 * SPA route-change detection. A content script runs in an isolated world and cannot hook the
 * page's own history.pushState, so it combines:
 *  - popstate / hashchange events,
 *  - the Navigation API "navigatesuccess" event where available (Chromium 102+),
 *  - a cheap 1 s poll of location.href as a fallback.
 * The callback fires once per distinct href.
 */
export class RouteWatcher {
  private last: string;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly handler = () => this.check();

  constructor(
    private readonly win: Window,
    private readonly onChange: (href: string, prev: string) => void,
    private readonly pollMs = 1000,
  ) {
    this.last = win.location.href;
  }

  start(): void {
    if (this.timer) return;
    this.win.addEventListener("popstate", this.handler);
    this.win.addEventListener("hashchange", this.handler);
    const nav = (this.win as unknown as { navigation?: EventTarget }).navigation;
    nav?.addEventListener("navigatesuccess", this.handler);
    this.timer = setInterval(this.handler, this.pollMs);
  }

  stop(): void {
    this.win.removeEventListener("popstate", this.handler);
    this.win.removeEventListener("hashchange", this.handler);
    const nav = (this.win as unknown as { navigation?: EventTarget }).navigation;
    nav?.removeEventListener("navigatesuccess", this.handler);
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  check(): void {
    const href = this.win.location.href;
    if (href === this.last) return;
    const prev = this.last;
    this.last = href;
    this.onChange(href, prev);
  }
}
