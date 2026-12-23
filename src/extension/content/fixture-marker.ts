/** E2E FIXTURE marker check (DOM side of the build-level lock; see core/execution/operational-lock.ts). */
import { E2E_FIXTURE_META } from "../../core/execution/operational-lock";

/** Exactly one <meta name="dg-e2e-fixture" content="LOCAL-FIXTURE-NOT-DARYAGOLD"> inside <head>. */
export function hasFixtureMarker(doc: Document | undefined): boolean {
  if (!doc) return false;
  const m = doc.querySelectorAll(`meta[name="${E2E_FIXTURE_META.name}"]`);
  return m.length === 1 && (m[0] as Element).getAttribute("content") === E2E_FIXTURE_META.content && (m[0] as Element).closest("head") !== null;
}
