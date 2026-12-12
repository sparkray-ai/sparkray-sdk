/**
 * USD amounts travel as decimal strings with up to nine fractional digits. Comparisons are done on
 * integer nano-dollars (`bigint`), never on binary floating point: `0.1 + 0.2 > 0.3` must not decide
 * whether somebody is charged.
 */

const NANOS_PER_USD = 1_000_000_000n;
const DECIMAL_USD = /^([+-])?(\d+)(?:\.(\d{1,9}))?$/;

/**
 * Parse a decimal USD amount into nano-dollars.
 *
 * Accepts a plain decimal string (`"0.05"`, `"12"`, `"0.000000001"`) or a finite number whose
 * shortest string form is such a decimal. Returns `undefined` for anything else: empty strings,
 * exponents (`"1e-7"`), more than nine fractional digits, `NaN`, `Infinity`, `null`, objects. The
 * caller decides what "no amount" means; this function never coerces it to zero.
 */
export function parseUsdNanos(value: unknown): bigint | undefined {
  let text: string;
  if (typeof value === "string") text = value.trim();
  else if (typeof value === "number" && Number.isFinite(value)) text = String(value);
  else return undefined;
  const match = DECIMAL_USD.exec(text);
  if (!match) return undefined;
  const [, sign, whole, fraction = ""] = match;
  const nanos = BigInt(whole!) * NANOS_PER_USD + BigInt(fraction.padEnd(9, "0"));
  return sign === "-" ? -nanos : nanos;
}

/** Format nano-dollars as a decimal USD string with nine fractional digits, e.g. `"0.050000000"`. */
export function formatUsdNanos(nanos: bigint): string {
  const negative = nanos < 0n;
  const absolute = negative ? -nanos : nanos;
  const whole = absolute / NANOS_PER_USD;
  const fraction = (absolute % NANOS_PER_USD).toString().padStart(9, "0");
  return `${negative ? "-" : ""}${whole}.${fraction}`;
}

/** Compare two decimal USD amounts exactly. Throws `TypeError` when either is not a decimal. */
export function compareUsd(left: string | number, right: string | number): -1 | 0 | 1 {
  const a = parseUsdNanos(left);
  const b = parseUsdNanos(right);
  if (a === undefined || b === undefined) throw new TypeError("both amounts must be decimal USD");
  return a < b ? -1 : a > b ? 1 : 0;
}
