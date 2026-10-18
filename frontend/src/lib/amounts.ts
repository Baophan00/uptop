/**
 * Amounts, in the units the chain counts in.
 *
 * Money on chain is an integer: base units. Turning a decimal string into them
 * is where a display convenience becomes a failed transaction. `toPrecision(6)`
 * on a balance rounds to six significant digits, and when the seventh digit is
 * five or more it rounds UP — a wallet holding 999999.6 tokens was asked for
 * 1000000, the wallet simulated a withdrawal of more than it had, and the whole
 * sell was refused with "Insufficient balance to withdraw or transfer" while
 * anything slightly smaller went through. Percentages therefore floor in base
 * units and never leave this module as a float.
 */

/** Exact decimal string for a base-unit amount, trailing zeros trimmed. */
export function fromBaseUnits(raw: bigint, decimals: number): string {
  const negative = raw < 0n;
  const digits = (negative ? -raw : raw).toString().padStart(decimals + 1, "0");
  const whole = digits.slice(0, digits.length - decimals);
  const frac = digits.slice(digits.length - decimals).replace(/0+$/, "");
  const out = frac ? `${whole}.${frac}` : whole;
  return negative ? `-${out}` : out;
}

/**
 * A percentage of a balance, as a decimal string, floored in base units.
 *
 * The result can never exceed `balanceBaseUnits`, which is the property the
 * wallet's simulation checks: a Max that rounds up is a refused transaction.
 * Returns "" for a share that floors to nothing.
 */
export function shareOfBalance(
  balanceBaseUnits: bigint,
  pct: number,
  decimals: number
): string {
  const whole = BigInt(Math.trunc(pct));
  const part = (balanceBaseUnits * whole) / 100n;
  return part > 0n ? fromBaseUnits(part, decimals) : "";
}

/**
 * What the old display path produced, kept so the regression is testable and
 * readable rather than folklore: the balance rounded to six significant digits.
 */
export function roundedDisplayAmount(balance: number): string {
  return String(Number(balance.toPrecision(6)));
}
