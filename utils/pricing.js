const PAYOUT_POLICY =
  "Aawash retains the 5% platform service fee. The remaining amount (booking token, first month's rent, and refundable security deposit) becomes eligible for payout to the owner once both parties sign the rental agreement or move-in details are confirmed.";

/** Authoritative payment breakdown computed from the room's rent and deposit. */
function priceBreakdown(room) {
  const rent = Number(room.price) || 0;
  const securityDeposit = Number(room.deposit) || 0;
  const bookingToken = Math.round(rent * 0.1);
  const firstMonthRent = rent;
  const serviceFee = Math.round(rent * 0.05);
  const total = bookingToken + securityDeposit + firstMonthRent + serviceFee;
  return { bookingToken, securityDeposit, firstMonthRent, serviceFee, total };
}

function componentTotal(breakdown) {
  return ["bookingToken", "securityDeposit", "firstMonthRent", "serviceFee"]
    .reduce((sum, key) => sum + (Number(breakdown?.[key]) || 0), 0);
}

/**
 * Stored payment.breakdown may omit `total` (it was not in the schema), which
 * made payout math treat the gross as 0. Rebuild total from the saved parts,
 * and fall back to the room when nothing was stored.
 */
function resolveBreakdown(stored, room) {
  const fromRoom = priceBreakdown(room || {});
  const storedTotal = Number(stored?.total) || componentTotal(stored);
  if (!storedTotal) return fromRoom;
  return {
    bookingToken: Number(stored.bookingToken) || 0,
    securityDeposit: Number(stored.securityDeposit) || 0,
    firstMonthRent: Number(stored.firstMonthRent) || 0,
    serviceFee: Number(stored.serviceFee) || 0,
    total: storedTotal,
  };
}

/** Computes net owner payout from an authoritative payment breakdown. */
function payoutBreakdown(breakdown) {
  const grossAmount = Number(breakdown?.total) || componentTotal(breakdown);
  const platformFee = Number(breakdown?.serviceFee) || 0;
  const netAmount = Math.max(0, grossAmount - platformFee);
  return { grossAmount, platformFee, netAmount };
}

/**
 * A stored gross of 0 is not a real total — it was written when `total` was
 * missing. Prefer a positive stored figure, then the amount the tenant paid.
 */
function settledPayout(booking) {
  const computed = payoutBreakdown(resolveBreakdown(booking?.payment?.breakdown, booking?.room));
  const grossAmount = Number(booking?.payout?.grossAmount) || Number(booking?.payment?.amount) || computed.grossAmount;
  const platformFee = Number(booking?.payout?.platformFee) || computed.platformFee;
  const netAmount = Number(booking?.payout?.netAmount) || Math.max(0, grossAmount - platformFee);
  return { grossAmount, platformFee, netAmount };
}

module.exports = { priceBreakdown, payoutBreakdown, resolveBreakdown, settledPayout, PAYOUT_POLICY };
