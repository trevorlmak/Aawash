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

/** Computes net owner payout from an authoritative payment breakdown. */
function payoutBreakdown(breakdown) {
  const grossAmount = Number(breakdown?.total) || 0;
  const platformFee = Number(breakdown?.serviceFee) || 0;
  const netAmount = Math.max(0, grossAmount - platformFee);
  return { grossAmount, platformFee, netAmount };
}

module.exports = { priceBreakdown, payoutBreakdown, PAYOUT_POLICY };
