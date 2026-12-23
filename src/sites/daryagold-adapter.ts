/**
 * DaryaGold demo-mazaneh adapter (1.2): the existing DaryaGold-specific modules behind the SiteAdapter
 * interface. Behaviour is unchanged — URL guard (url-guard.ts), site-owned demo heading (demo-verify.ts),
 * read fields (page-reader.ts), controls (controls.ts), open-trade row close (open-trades.ts, used only by
 * the DomPageActuator), denylist (hints.ts). The 10-condition gate, the build-level permission lock,
 * row-close-only and blocked-amount confirmation stay exactly where they were.
 */
import { checkUrl, ALLOWED_ORIGIN, ALLOWED_PATH } from "../extension/content/url-guard";
import { verifyDemo } from "../extension/content/demo-verify";
import { READ_FIELDS, READ_FIELD_FA } from "../extension/content/page-reader";
import { CONTROL_FIELDS } from "../extension/content/controls";
import { denyReason } from "../extension/content/hints";
import type { SiteAdapter } from "./site-adapter";

export const DARYAGOLD_ADAPTER: SiteAdapter = Object.freeze({
  id: "daryagold-demo-mazaneh",
  kind: "BUILTIN" as const,
  displayNameFa: "دریاگلد — دموی مظنه",
  origin: ALLOWED_ORIGIN,
  matchesUrl: (href: string) => checkUrl(href).ok,
  readFields: READ_FIELDS.map((id) => ({ id, labelFa: READ_FIELD_FA[id], ...(id === "mazanehPrice" ? { isPrice: true } : {}) })),
  controlFields: [...CONTROL_FIELDS, "openTradeRowClose"],
  clickCapability: "GATED_DEMO" as const,
  demoUrlAllowlist: [`${ALLOWED_ORIGIN}${ALLOWED_PATH}`],
  verifyDemo,
  denyReason,
  priceUnitFa: "مظنه (تومان/مثقال)",
});
