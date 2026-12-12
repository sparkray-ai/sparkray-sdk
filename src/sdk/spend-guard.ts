import { SparkRayBudgetExceededError, SparkRayQuoteUnusableError } from "./errors.js";
import { formatUsdNanos, parseUsdNanos } from "./money.js";
import type { QuoteCheck, TaskQuote } from "./types.js";

/** Strictly a decimal string as it travels on the wire: no sign, no exponent, no whitespace. */
const WIRE_DECIMAL = /^\d+(?:\.\d{1,9})?$/;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Validate a caller's spending ceiling and return it as a decimal USD string. A ceiling that is
 * not a positive decimal (with at most nine fractional digits) is a programming error and throws
 * `TypeError` before anything is quoted.
 */
export function normalizeMaxCost(value: string | number | undefined): string | undefined {
  if (value === undefined) return undefined;
  const nanos = parseUsdNanos(value);
  if (nanos === undefined || nanos <= 0n) {
    throw new TypeError("maxCostUsd must be a positive decimal USD amount with at most 9 fractional digits");
  }
  return formatUsdNanos(nanos);
}

/**
 * The spend guard's price check, shared by every guarded call:
 *
 * 1. The quote is usable only when `amountUsd` (falling back to `amount`) is a decimal string
 *    greater than zero. Otherwise it has no price: {@link SparkRayQuoteUnusableError}. A missing
 *    amount is never read as zero, and nothing else is substituted for it.
 * 2. Worst case = `max(amountUsd, maxAmountUsd)` when `maxAmountUsd` is present and parses, else
 *    `amountUsd`.
 * 3. With a ceiling, a worst case above it raises {@link SparkRayBudgetExceededError}.
 *
 * All comparisons use integer nano-dollars. The returned `amountUsd` is the quoted string exactly,
 * ready to be sent as `expectedCost`.
 */
export function evaluateQuote(quote: unknown, options: { maxCostUsd?: string | number | undefined } = {}): QuoteCheck {
  const maxCostUsd = normalizeMaxCost(options.maxCostUsd);
  const record = asRecord(quote);
  if (!record) throw new SparkRayQuoteUnusableError("invalid_response", quote);
  if (record.currency !== undefined && record.currency !== "USD") {
    throw new SparkRayQuoteUnusableError("unsupported_currency", quote);
  }
  const raw =
    record.amountUsd !== undefined && record.amountUsd !== null && record.amountUsd !== ""
      ? record.amountUsd
      : record.amount;
  if (raw === undefined || raw === null || raw === "") {
    throw new SparkRayQuoteUnusableError("missing_amount", quote);
  }
  if (typeof raw !== "string") throw new SparkRayQuoteUnusableError("malformed_amount", quote);
  const amountNanos = parseUsdNanos(raw);
  if (amountNanos === undefined || (!WIRE_DECIMAL.test(raw) && amountNanos > 0n)) {
    throw new SparkRayQuoteUnusableError("malformed_amount", quote);
  }
  if (amountNanos <= 0n) throw new SparkRayQuoteUnusableError("non_positive_amount", quote);

  let worstCaseNanos = amountNanos;
  let worstCaseUsd = raw;
  const maxAmount = record.maxAmountUsd;
  if (typeof maxAmount === "string" && WIRE_DECIMAL.test(maxAmount)) {
    const maxNanos = parseUsdNanos(maxAmount);
    if (maxNanos !== undefined && maxNanos > worstCaseNanos) {
      worstCaseNanos = maxNanos;
      worstCaseUsd = maxAmount;
    }
  }

  if (maxCostUsd !== undefined && worstCaseNanos > parseUsdNanos(maxCostUsd)!) {
    throw new SparkRayBudgetExceededError(worstCaseUsd, maxCostUsd, record as TaskQuote);
  }
  return {
    amountUsd: raw,
    worstCaseUsd,
    amountNanos,
    worstCaseNanos,
    ...(maxCostUsd === undefined ? {} : { maxCostUsd }),
  };
}

/** Whether a quote carries a usable price (see {@link evaluateQuote}); never throws. */
export function isUsableQuote(quote: unknown): boolean {
  try {
    evaluateQuote(quote);
    return true;
  } catch {
    return false;
  }
}
