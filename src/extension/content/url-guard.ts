/**
 * Exact domain/path guard (spec §4 conditions 1–2).
 * Only https://daryagold.com/market/demo/mazaneh is allowed. No subdomains, no www,
 * no other port, no credentials in the URL, no extra path segments. A single trailing
 * slash is tolerated; query and hash are ignored for the path decision.
 */
export const ALLOWED_ORIGIN = "https://daryagold.com";
export const ALLOWED_PATH = "/market/demo/mazaneh";

export type UrlGuardResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: "UNPARSEABLE" | "PROTOCOL" | "HOST" | "PORT" | "CREDENTIALS" | "PATH" };

export function checkUrl(href: string): UrlGuardResult {
  let u: URL;
  try {
    u = new URL(href);
  } catch {
    return { ok: false, reason: "UNPARSEABLE" };
  }
  if (u.protocol !== "https:") return { ok: false, reason: "PROTOCOL" };
  if (u.username !== "" || u.password !== "") return { ok: false, reason: "CREDENTIALS" };
  if (u.hostname !== "daryagold.com") return { ok: false, reason: "HOST" };
  if (u.port !== "") return { ok: false, reason: "PORT" };
  const path = u.pathname.endsWith("/") && u.pathname.length > 1 ? u.pathname.slice(0, -1) : u.pathname;
  if (path !== ALLOWED_PATH) return { ok: false, reason: "PATH" };
  return { ok: true };
}

export function isAllowedUrl(href: string): boolean {
  return checkUrl(href).ok;
}
