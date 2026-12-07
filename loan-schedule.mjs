import { cents } from "./ledger.mjs";
import { money } from "./spending.mjs";

function monthIndex(value) {
  if (typeof value !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(value))
    throw new Error("Give the payment month as YYYY-MM.");
  return Number(value.slice(0,4)) * 12 + Number(value.slice(5)) - 1;
}

// Estimate immediately after the last payment. Round each month's interest
// half up to a cent using the supplied nominal annual rate as an exact decimal.
export function monthlyLoanEstimate({originalPrincipal, annualRate, monthlyPrincipalAndInterest,
  paymentsMade, firstPaymentMonth, lastPaidMonth}) {
  if (paymentsMade !== undefined && (firstPaymentMonth !== undefined || lastPaidMonth !== undefined))
    throw new Error("Use either the payment count or the first and last paid months.");
  if (paymentsMade === undefined && (!firstPaymentMonth || !lastPaidMonth))
    throw new Error("How many scheduled payments have been made, or which were the first and most recent paid months?");
  let scheduled = paymentsMade;
  if (scheduled === undefined) {
    const elapsed = monthIndex(lastPaidMonth) - monthIndex(firstPaymentMonth);
    if (elapsed < 0) throw new Error("The last paid month precedes the first payment.");
    scheduled = elapsed + 1;
  }
  if (!Number.isSafeInteger(scheduled) || scheduled < 0 || scheduled > 1200)
    throw new Error("Use a payment count between 0 and 1200.");
  if (typeof annualRate !== "string" || !/^\d{1,3}(\.\d{1,8})?$/.test(annualRate) || Number(annualRate)>100)
    throw new Error("Give the annual interest rate as a percentage between 0 and 100.");
  const principal = BigInt(cents(originalPrincipal));
  const payment = BigInt(cents(monthlyPrincipalAndInterest));
  if (principal <= 0n || payment <= 0n) throw new Error("Principal and monthly principal-and-interest payment must be positive.");
  const [whole,fraction=""] = annualRate.split(".");
  const numerator = BigInt(whole + fraction);
  const denominator = 1200n * 10n ** BigInt(fraction.length);
  let remaining = principal;
  let applied = 0;
  while (applied < scheduled && remaining > 0n) {
    const interest = (remaining * numerator + denominator / 2n) / denominator;
    if (interest >= payment) throw new Error("The payment does not reduce principal under this monthly amortization schedule.");
    remaining = remaining + interest - payment;
    if (remaining < 0n) remaining = 0n;
    applied++;
  }
  return {balanceCents:Number(remaining), paymentsApplied:applied};
}

export function estimateText(result) {
  return `Estimated scheduled principal after ${result.paymentsApplied} monthly payments: ${money(result.balanceCents)}. ` +
    "Assumes a constant annual rate, equal monthly interest periods, and only the stated principal-and-interest payment, made on schedule. " +
    "This estimate is separate from the lender-reported balance.";
}
