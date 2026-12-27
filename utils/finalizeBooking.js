const Booking = require("../models/bookingModel");
const { priceBreakdown, payoutBreakdown } = require("./pricing");

/** Marks an approved booking as paid, hides the room, rejects competing applications, and notifies everyone. */
async function finalizePaidBooking({ booking, method = "khalti", sandbox = true, pidx, transactionId, io, notify }) {
  const breakdown = priceBreakdown(booking.room);
  const payout = payoutBreakdown(breakdown);
  const ownerPayout = booking.room?.owner?.payoutAccount;
  booking.status = "Paid";
  booking.payment = {
    amount: breakdown.total,
    breakdown,
    method,
    sandbox,
    pidx: pidx || booking.payment?.pidx,
    receiptNo: `AAW-${booking._id.toString().slice(-8).toUpperCase()}`,
    transactionId: transactionId || pidx,
    paidAt: new Date(),
  };
  booking.payout = {
    status: booking.agreement?.completedAt || booking.moveIn?.confirmedAt ? "eligible" : "pending",
    grossAmount: payout.grossAmount,
    platformFee: payout.platformFee,
    netAmount: payout.netAmount,
    method: ownerPayout?.method || undefined,
    accountDetails: ownerPayout?.accountNumber
      ? `${ownerPayout.bankName ? `${ownerPayout.bankName} · ` : ""}${ownerPayout.accountName || ""} (${ownerPayout.accountNumber})`.trim()
      : "",
    eligibleAt: booking.agreement?.completedAt || booking.moveIn?.confirmedAt ? new Date() : undefined,
  };
  await booking.save();

  booking.room.isAvailable = false;
  await booking.room.save();

  const otherApplied = await Booking.find({
    room: booking.room._id,
    _id: { $ne: booking._id },
    status: "Applied",
  });

  await Booking.updateMany(
    { room: booking.room._id, _id: { $ne: booking._id }, status: "Applied" },
    { $set: { status: "Rejected" } }
  );

  const safeNotify = (data) => notify(io, data).catch((err) => console.error("Notification error:", err.message));
  const label = sandbox ? " (sandbox)" : "";
  const tenantId = booking.tenant?._id || booking.tenant;
  const ownerId = booking.room.owner?._id || booking.room.owner;

  await Promise.all([
    safeNotify({
      recipient: tenantId,
      actor: ownerId,
      type: "booking.paid",
      title: "Payment confirmed",
      message: `${booking.room.title} is booked${label}. Sign the rental agreement and check your move-in details.`,
      link: `/pay/${booking._id}`,
      booking: booking._id,
    }),
    safeNotify({
      recipient: ownerId,
      actor: tenantId,
      type: "booking.paid",
      title: "Room booked & paid",
      message: `${booking.room.title} has been paid for${label} and is no longer listed. ${otherApplied.length} other application(s) were automatically rejected.`,
      link: "/landlord/bookings",
      booking: booking._id,
    }),
    ...otherApplied.map((other) =>
      safeNotify({
        recipient: other.tenant,
        actor: tenantId,
        type: "booking.rejected",
        title: "Room no longer available",
        message: `${booking.room.title} was booked by another tenant, so your application was closed.`,
        link: "/tenant/bookings",
        booking: other._id,
      })
    ),
  ]);

  return booking;
}

module.exports = { finalizePaidBooking };
