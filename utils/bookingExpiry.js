const Booking = require("../models/bookingModel");

const HOUR_MS = 60 * 60 * 1000;

function getApplicationExpiryHours() {
  const n = Number(process.env.BOOKING_APPLICATION_EXPIRY_HOURS);
  return Number.isFinite(n) && n > 0 ? n : 72;
}

function getPaymentDeadlineHours() {
  const n = Number(process.env.BOOKING_PAYMENT_DEADLINE_HOURS);
  return Number.isFinite(n) && n > 0 ? n : 48;
}

function getApplicationDeadline(from = new Date()) {
  return new Date(from.getTime() + getApplicationExpiryHours() * HOUR_MS);
}

function getPaymentDeadline(from = new Date()) {
  return new Date(from.getTime() + getPaymentDeadlineHours() * HOUR_MS);
}

function isPastDeadline(date, now = new Date()) {
  if (!date) return false;
  const ts = new Date(date).getTime();
  return Number.isFinite(ts) && ts <= now.getTime();
}

/**
 * Cancels overdue un-reviewed applications and unpaid approved bookings.
 * Never touches Paid bookings or payments flagged for refund.
 */
async function expireOverdueBookings({ io, notify, now = new Date() } = {}) {
  const safeNotify = (data) =>
    notify ? notify(io, data).catch((err) => console.error("Expiry notification error:", err.message)) : Promise.resolve();

  const expired = { applications: 0, payments: 0 };

  const overdueApps = await Booking.find({
    status: "Applied",
    applicationDeadline: { $lte: now },
  }).populate("room", "title owner");

  for (const app of overdueApps) {
    const updated = await Booking.findOneAndUpdate(
      { _id: app._id, status: "Applied" },
      { $set: { status: "Cancelled", closeReason: "application_expired", expiredAt: now } },
      { new: true }
    );
    if (!updated) continue;
    expired.applications += 1;
    const roomTitle = app.room?.title || "a listing";
    const ownerId = app.room?.owner?._id || app.room?.owner;
    const tenantId = app.tenant?._id || app.tenant;

    await Promise.all([
      safeNotify({
        recipient: tenantId,
        actor: ownerId,
        type: "booking.expired",
        title: "Booking request expired",
        message: `Your application for ${roomTitle} expired because it was not reviewed in time.`,
        link: "/tenant/bookings",
        booking: app._id,
      }),
      ownerId
        ? safeNotify({
            recipient: ownerId,
            actor: tenantId,
            type: "booking.expired",
            title: "Pending request expired",
            message: `An unreviewed booking request for ${roomTitle} expired automatically.`,
            link: "/landlord/bookings",
            booking: app._id,
          })
        : Promise.resolve(),
    ]);
  }

  const overduePayments = await Booking.find({
    status: { $in: ["Approved", "Confirmed"] },
    paymentDeadline: { $lte: now },
    "payment.refundRequired": { $ne: true },
  }).populate("room", "title owner");

  for (const booking of overduePayments) {
    const updated = await Booking.findOneAndUpdate(
      {
        _id: booking._id,
        status: { $in: ["Approved", "Confirmed"] },
        "payment.refundRequired": { $ne: true },
      },
      { $set: { status: "Cancelled", closeReason: "payment_expired", expiredAt: now } },
      { new: true }
    );
    if (!updated) continue;
    expired.payments += 1;
    const roomTitle = booking.room?.title || "a listing";
    const ownerId = booking.room?.owner?._id || booking.room?.owner;
    const tenantId = booking.tenant?._id || booking.tenant;

    await Promise.all([
      safeNotify({
        recipient: tenantId,
        actor: ownerId,
        type: "booking.expired",
        title: "Payment deadline expired",
        message: `Your approved booking for ${roomTitle} expired because payment was not completed before the deadline.`,
        link: "/tenant/bookings",
        booking: booking._id,
      }),
      ownerId
        ? safeNotify({
            recipient: ownerId,
            actor: tenantId,
            type: "booking.expired",
            title: "Approved booking expired",
            message: `The approved booking for ${roomTitle} expired due to missed payment deadline. The room remains open for other tenants.`,
            link: "/landlord/bookings",
            booking: booking._id,
          })
        : Promise.resolve(),
    ]);
  }

  return expired;
}

function startExpiryScheduler(io, notify, intervalMs = 5 * 60 * 1000) {
  const run = () => {
    expireOverdueBookings({ io, notify }).catch((err) =>
      console.error("Booking expiry job error:", err.message)
    );
  };
  // Delay initial run slightly so MongoDB connection is established first.
  const initialTimer = setTimeout(run, 15 * 1000);
  if (typeof initialTimer.unref === "function") initialTimer.unref();
  const timer = setInterval(run, intervalMs);
  if (typeof timer.unref === "function") timer.unref();
  return timer;
}

module.exports = {
  getApplicationExpiryHours,
  getPaymentDeadlineHours,
  getApplicationDeadline,
  getPaymentDeadline,
  isPastDeadline,
  expireOverdueBookings,
  startExpiryScheduler,
};
