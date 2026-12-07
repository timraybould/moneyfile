import {strict as assert} from "node:assert";
import test from "node:test";
import {monthlyLoanEstimate} from "./loan-schedule.mjs";

const terms = {originalPrincipal:"1000.00",annualRate:"6",monthlyPrincipalAndInterest:"100.00"};
test("monthly amortization counts confirmed paid months inclusively and rounds each month's interest", () => {
  // $5.00 interest in month one, then $4.525 rounded to $4.53 in month two.
  const result = monthlyLoanEstimate({...terms,firstPaymentMonth:"2025-12",lastPaidMonth:"2026-01"});
  assert.deepEqual(result,{balanceCents:80953,paymentsApplied:2});
  assert.deepEqual(monthlyLoanEstimate({...terms,paymentsMade:2}),result);
  assert.equal(monthlyLoanEstimate({...terms,paymentsMade:0}).balanceCents,100000);
  assert.deepEqual(monthlyLoanEstimate({...terms,annualRate:"0",paymentsMade:12}),{balanceCents:0,paymentsApplied:10});
});
test("a start month alone, inconsistent dates and insufficient payments cannot produce a schedule", () => {
  assert.throws(()=>monthlyLoanEstimate({...terms,firstPaymentMonth:"2025-06"}),/How many/);
  assert.throws(()=>monthlyLoanEstimate({...terms,firstPaymentMonth:"2025-06",lastPaidMonth:"2025-05"}),/precedes/);
  assert.throws(()=>monthlyLoanEstimate({...terms,paymentsMade:10,lastPaidMonth:"2026-11"}),/either/);
  assert.throws(()=>monthlyLoanEstimate({...terms,paymentsMade:1,monthlyPrincipalAndInterest:"5"}),/does not reduce/);
});
