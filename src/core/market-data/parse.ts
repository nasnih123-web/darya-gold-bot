/**
 * Strict parser for numbers displayed on the DaryaGold page.
 * - Accepts Persian (۰-۹) and Arabic-Indic (٠-٩) digits.
 * - Thousands separators: "," "٬" and spaces / NBSP / ZWNJ between digit groups.
 * - Decimal separators: "." and Persian "٫".
 * - Rejects dashes/placeholders, empty text, and text containing more than one number
 *   (e.g. "52,737 / 52,749") so that an ambiguous element never yields a silent value.
 */
export type ParseOutcome =
  | { readonly ok: true; readonly value: number }
  | { readonly ok: false; readonly reason: "EMPTY" | "DASH" | "NO_NUMBER" | "MULTIPLE_NUMBERS" | "MALFORMED" };

const DASH_ONLY = /^[\s\-–—_ـ.·…]*$/u;

export function normalizeDigits(text: string): string {
  return text
    .replace(/[۰-۹]/g, (c) => String(c.charCodeAt(0) - 0x06f0))
    .replace(/[٠-٩]/g, (c) => String(c.charCodeAt(0) - 0x0660));
}

export function parseDisplayedNumber(input: string | null | undefined): ParseOutcome {
  if (input == null) return { ok: false, reason: "EMPTY" };
  const trimmed = input.replace(/[\u200c\u200f\u200e\u00a0]/g, " ").trim();
  if (trimmed === "") return { ok: false, reason: "EMPTY" };
  if (DASH_ONLY.test(trimmed)) return { ok: false, reason: "DASH" };

  let s = normalizeDigits(trimmed);
  // Remove thousands separators that sit between digit groups.
  s = s.replace(/(\d)[,٬](?=\d{3}(\D|$))/g, "$1");
  s = s.replace(/(\d) (?=\d{3}(\D|$))/g, "$1");
  s = s.replace(/٫/g, ".");

  const numbers = s.match(/-?\d+(?:\.\d+)?/g);
  if (!numbers || numbers.length === 0) return { ok: false, reason: "NO_NUMBER" };
  if (numbers.length > 1) return { ok: false, reason: "MULTIPLE_NUMBERS" };
  const token = numbers[0] as string;
  // Remaining digit-adjacent separators mean a malformed group like "52,73".
  if (/\d[,٬]\d/.test(s)) return { ok: false, reason: "MALFORMED" };
  const value = Number(token);
  if (!Number.isFinite(value)) return { ok: false, reason: "MALFORMED" };
  return { ok: true, value };
}
