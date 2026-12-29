const Booking = require("../models/bookingModel");
const Room = require("../models/roomModel");
const Visit = require("../models/visitModel");
const { priceBreakdown, payoutBreakdown } = require("./pricing");
const { ACTIVE_TENANCY_FILTER, PUBLIC_ROOM_FILTER } = require("./tenancy");

const ROOM_UNAVAILABLE_CODE = "ROOM_UNAVAILABLE";

function roomUnavailableError(message) {
  const err = new Error(message || "Room is no longer available");
  err.code = ROOM_UNAVAILABLE_CODE;
  return err;
}

async function hasOtherPaidBooking(roomId, excludeBookingId) {
  return Boolean(
    await Booking.exists({ room: roomId, _id: { $ne: excludeBookingId }, ...ACTIVE_TENANCY_FILTER })
  );
}

/**
 * Marks an approved booking as paid, atomically claims the room, closes competing applications
 * and cancels open visits from other tenants, and notifies everyone.
 * Throws an error with code "ROOM_UNAVAILABLE" when the room is already booked or unavailable.
 */
async function finalizePaidBooking({ booking, method = "khalti", sandbox = true, pidx, transactionId, io, notify }) {
  if (booking.status === "Paid") return booking;

  const roomId = booking.room?._id || booking.room;
  if (!roomId) throw roomUnavailableError("This listing no longer exists.");

  // Fast-fail if another tenancy is active on this room.
  if (await hasOtherPaidBooking(roomId, booking._id)) {
    throw roomUnavailableError("This room has already been booked by another tenant.");
  }

  // Atomically claim a vacant, unpaused room so concurrent payments or a pause cannot double-book.
  const claimedRoom = await Room.findOneAndUpdate(
    { _id: roomId, ...PUBLIC_ROOM_FILTER },
    { $set: { isAvailable: false } },
    { new: true }
  );
  if (!claimedRoom) {
    throw roomUnavailableError(
      (await hasOtherPaidBooking(roomId, booking._id))
        ? "This room has already been booked by another tenant."
        : "This room is no longer available for booking."
    );
  }

  // Guard against a room that was manually re-enabled after an earlier payment.
  if (await hasOtherPaidBooking(roomId, booking._id)) {
    throw roomUnavailableError("This room has already been booked by another tenant.");
  }

  const breakdown = priceBreakdown(booking.room);
  const payout = payoutBreakdown(breakdown);
  const ownerPayout = booking.room?.owner?.payoutAccount;
  booking.status = "Paid";
  booking.closeReason = "";
  booking.payment = {
    amount: breakdown.total,
    breakdown,
    method,
    sandbox,
    pidx: pidx || booking.payment?.pidx,
    receiptNo: `AAW-${booking._id.toString().slice(-8).toUpperCase()}`,
    transactionId: transactionId || pidx,
    paidAt: new Date(),
    refundRequired: false,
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

  try {
    await booking.save();
  } catch (err) {
    // Release our room claim if no other booking paid for it meanwhile.
    if (!(await hasOtherPaidBooking(roomId, booking._id))) {
      await Room.updateOne({ _id: roomId }, { $set: { isAvailable: true } }).catch(() => {});
    }
    throw err;
  }

  if (booking.room && typeof booking.room === "object") booking.room.isAvailable = false;

  const tenantId = booking.tenant?._id || booking.tenant;
  const ownerId = booking.room.owner?._id || booking.room.owner;
  const roomTitle = booking.room.title;

  let otherActive = [];
  let openVisits = [];
  try {
    // Close every other open application (Applied, Approved, Confirmed), not just Applied.
    otherActive = await Booking.find({
      room: roomId,
      _id: { $ne: booking._id },
      status: { $in: ["Applied", "Approved", "Confirmed"] },
    })
      .select("_id tenant")
      .lean();

    if (otherActive.length) {
      await Booking.updateMany(
        { _id: { $in: otherActive.map((b) => b._id) } },
        { $set: { status: "Cancelled", closeReason: "room_booked" } }
      );
    }

    // Cancel open visits from other tenants (winner's own visits stay for them to manage).
    openVisits = await Visit.find({
      room: roomId,
      tenant: { $ne: tenantId },
      status: { $in: ["Requested", "Approved"] },
    })
      .select("_id tenant date timeSlot")
      .lean();

    if (openVisits.length) {
      await Visit.updateMany(
        { _id: { $in: openVisits.map((v) => v._id) } },
        { $set: { status: "Cancelled" } }
      );
    }
  } catch (cleanupErr) {
    // Payment is already committed — never fail verification because of secondary cleanup.
    console.error("Post-payment cleanup error:", cleanupErr.message);
  }

  const safeNotify = (data) => notify(io, data).catch((err) => console.error("Notification error:", err.message));
  const label = sandbox ? " (sandbox)" : "";

  await Promise.all([
    safeNotify({
      recipient: tenantId,
      actor: ownerId,
      type: "booking.paid",
      title: "Payment confirmed",
      message: `${roomTitle} is booked${label}. Sign the rental agreement and check your move-in details.`,
      link: `/pay/${booking._id}`,
      booking: booking._id,
    }),
    safeNotify({
      recipient: ownerId,
      actor: tenantId,
      type: "booking.paid",
      title: "Room booked & paid",
      message: `${roomTitle} has been paid for${label} and is no longer listed in search. ${otherActive.length} other application(s) were closed and ${openVisits.length} visit(s) cancelled.`,
      link: "/landlord/bookings",
      booking: booking._id,
    }),
    ...otherActive.map((other) =>
      safeNotify({
        recipient: other.tenant,
        actor: tenantId,
        type: "booking.cancelled",
        title: "Room no longer available",
        message: `${roomTitle} was booked by another tenant, so your application was closed.`,
        link: "/tenant/bookings",
        booking: other._id,
      })
    ),
    ...openVisits.map((visit) => {
      const dateLabel = visit.date ? new Date(visit.date).toLocaleDateString("en-GB") : "";
      const when = [dateLabel, visit.timeSlot].filter(Boolean).join(", ");
      return safeNotify({
        recipient: visit.tenant,
        actor: tenantId,
        type: "visit.cancelled",
        title: "Visit cancelled — room booked",
        message: `Your visit to ${roomTitle}${when ? ` on ${when}` : ""} was cancelled because the room has been booked.`,
        link: "/tenant/visits",
      });
    }),
  ]);

  return booking;
}

module.exports = { finalizePaidBooking, ROOM_UNAVAILABLE_CODE };
