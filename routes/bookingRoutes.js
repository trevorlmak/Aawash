const express = require("express");
const axios = require("axios");
const Booking = require("../models/bookingModel");
const User = require("../models/userModel");
const authMiddleware = require("../middleware/authMiddleware");
const notify = require("../utils/notify");
const { priceBreakdown, payoutBreakdown, resolveBreakdown } = require("../utils/pricing");
const { agreementText } = require("../utils/agreement");
const { finalizePaidBooking, ROOM_UNAVAILABLE_CODE } = require("../utils/finalizeBooking");
const { ACTIVE_TENANCY_FILTER, isRoomHidden } = require("../utils/tenancy");
const { isPastDeadline } = require("../utils/bookingExpiry");

const router = express.Router();
const safeNotify = (io, data) =>
  notify(io, data).catch((err) => console.error("Notification error:", err.message));

/**
 * Khalti confirms money was taken, but the room/booking can no longer be fulfilled.
 * Records the payment on the booking with refundRequired: true (never marks it Paid) and alerts tenant, owner & admins.
 */
async function flagUnfulfilledPayment({ booking, breakdown, cfg, pidx, lookup, io }) {
  const transactionId = lookup.transaction_id || pidx;
  booking.payment = {
    amount: breakdown.total,
    breakdown,
    method: "khalti",
    sandbox: cfg.sandbox,
    pidx,
    transactionId,
    paidAt: new Date(),
    refundRequired: true,
  };
  if (["Approved", "Confirmed"].includes(booking.status)) {
    booking.status = "Cancelled";
    booking.closeReason = "room_booked";
  }
  try {
    await booking.save();
  } catch (err) {
    console.error("Failed to save refund flag for booking", String(booking._id), "txn", transactionId, err.message);
  }

  console.warn(
    `Khalti payment completed but room unavailable — flagged for refund. Booking=${booking._id} Room=${booking.room?._id} Txn=${transactionId} Amount=${breakdown.total}`
  );

  const amountText = `Rs. ${Number(breakdown.total || 0).toLocaleString()}`;
  const roomTitle = booking.room?.title || "this room";
  const ownerId = booking.room?.owner?._id || booking.room?.owner;
  const notifications = [
    safeNotify(io, {
      recipient: booking.tenant?._id || booking.tenant,
      actor: ownerId,
      type: "payment.recorded",
      title: "Payment received — flagged for refund",
      message: `Your ${amountText} payment for ${roomTitle} succeeded on Khalti, but the room is no longer available. It has been flagged for refund (Txn: ${transactionId}).`,
      link: `/pay/${booking._id}`,
      booking: booking._id,
    }),
    ...((await User.find({ role: "admin" }).select("_id").lean().catch(() => [])) || []).map((admin) =>
      safeNotify(io, {
        recipient: admin._id,
        actor: booking.tenant?._id || booking.tenant,
        type: "payment.recorded",
        title: "Refund needed: payment on unavailable room",
        message: `Khalti transaction ${transactionId} (${amountText}) for ${roomTitle} succeeded after the room became unavailable. Review booking for refund.`,
        link: `/admin/dashboard`,
        booking: booking._id,
      })
    ),
  ];
  if (ownerId) {
    notifications.push(
      safeNotify(io, {
        recipient: ownerId,
        actor: booking.tenant?._id || booking.tenant,
        type: "payment.recorded",
        title: "Unfulfilled room payment (refund flagged)",
        message: `A tenant payment of ${amountText} for ${roomTitle} could not be applied because the room is no longer available. It has been flagged for refund.`,
        link: "/landlord/bookings",
        booking: booking._id,
      })
    );
  }
  await Promise.all(notifications);

  return `Your Khalti payment of ${amountText} was received, but this room is no longer available. It has been flagged for refund (Txn: ${transactionId}). Please contact Aawash support with this transaction reference.`;
}

async function loadBooking(id) {
  return Booking.findById(id)
    .populate({
      path: "room",
      select: "title price deposit category bedrooms furnished houseRules images locationName address owner isAvailable isPaused adminHidden",
      populate: { path: "owner", select: "firstName lastName email phone payoutAccount" },
    })
    .populate("tenant", "firstName lastName email phone");
}

function accessFor(booking, user) {
  const isTenant = booking.tenant?._id?.toString() === user.id;
  const ownerId = booking.room?.owner?._id || booking.room?.owner;
  const isOwner = ownerId?.toString() === user.id;
  return { isTenant, isOwner, allowed: isTenant || isOwner };
}

// Booking details, price breakdown, agreement and move-in info
router.get("/:id", authMiddleware, async (req, res) => {
  try {
    const booking = await loadBooking(req.params.id);
    if (!booking) return res.status(404).json({ message: "Booking not found" });
    if (!booking.room) return res.status(404).json({ message: "The listing for this booking no longer exists" });
    const access = accessFor(booking, req.user);
    if (!access.allowed) {
      return res.status(403).json({ message: "Access denied" });
    }
    const tenant = booking.tenant;
    const owner = booking.room.owner;
    const bookingObj = booking.toObject();
    if (!access.isOwner && bookingObj.room?.owner) {
      delete bookingObj.room.owner.payoutAccount;
    }
    const agreement = {
      ...(booking.agreement?.toObject ? booking.agreement.toObject() : booking.agreement || {}),
      text: agreementText({ booking, room: booking.room, tenant, owner }),
      tenantName: `${tenant.firstName} ${tenant.lastName}`,
      landlordName: `${owner.firstName} ${owner.lastName}`,
    };
    res.json({
      booking: bookingObj,
      breakdown: priceBreakdown(booking.room),
      agreement,
      moveIn: booking.moveIn || null,
    });
  } catch (err) {
    console.error("Error fetching booking:", err);
    res.status(500).json({ message: "Failed to load booking" });
  }
});

router.get("/:id/breakdown", authMiddleware, async (req, res) => {
  try {
    const booking = await loadBooking(req.params.id);
    if (!booking) return res.status(404).json({ message: "Booking not found" });
    if (!accessFor(booking, req.user).allowed) return res.status(403).json({ message: "Access denied" });
    res.json({ breakdown: priceBreakdown(booking.room), payment: booking.payment || null });
  } catch (err) {
    console.error("Error computing breakdown:", err);
    res.status(500).json({ message: "Failed to compute breakdown" });
  }
});

function khaltiConfig() {
  const secretKey = process.env.KHALTI_SECRET_KEY;
  const baseUrl = (process.env.KHALTI_BASE_URL || "https://dev.khalti.com/api/v2").replace(/\/$/, "");
  const clientUrl = (process.env.CLIENT_URL || "http://localhost:3000").replace(/\/$/, "");
  const sandbox = baseUrl.includes("dev.khalti.com") || baseUrl.includes("a.khalti.com");
  const configured = Boolean(secretKey && !secretKey.startsWith("your_"));
  return { secretKey, baseUrl, clientUrl, sandbox, configured };
}

// Initiate Khalti ePayment (v2) — returns pidx and payment_url to redirect the tenant
router.post("/:id/khalti/initiate", authMiddleware, async (req, res) => {
  try {
    const cfg = khaltiConfig();
    if (!cfg.configured) {
      return res.status(400).json({
        message: "Khalti sandbox secret key is not configured. Set KHALTI_SECRET_KEY in Aawash/.env.",
      });
    }

    const booking = await loadBooking(req.params.id);
    if (!booking) return res.status(404).json({ message: "Booking not found" });
    if (!accessFor(booking, req.user).isTenant) {
      return res.status(403).json({ message: "Only the tenant can pay for this booking" });
    }
    const roomId = booking.room?._id;
    const roomHidden = isRoomHidden(booking.room);
    const alreadyBooked = !roomId
      || !booking.room.isAvailable
      || roomHidden
      || (await Booking.exists({ room: roomId, _id: { $ne: booking._id }, ...ACTIVE_TENANCY_FILTER }));
    if (alreadyBooked) {
      return res.status(409).json({
        message: roomHidden
          ? "This listing is currently paused or hidden and cannot accept payments right now."
          : "This room is no longer available — it has already been booked or hidden.",
      });
    }
    if (!["Approved", "Confirmed"].includes(booking.status)) {
      return res.status(400).json({
        message:
          booking.closeReason === "room_booked"
            ? "This booking was closed because the room was booked by another tenant."
            : booking.closeReason === "payment_expired"
              ? "This booking expired because the payment deadline passed."
              : "Booking must be approved before payment",
      });
    }
    if (isPastDeadline(booking.paymentDeadline)) {
      booking.status = "Cancelled";
      booking.closeReason = "payment_expired";
      booking.expiredAt = new Date();
      await booking.save();
      return res.status(410).json({
        message: "The payment deadline for this booking has expired. Please apply again if the room is still available.",
      });
    }

    const breakdown = priceBreakdown(booking.room);
    const tenant = booking.tenant;
    const customerInfo = {
      name: `${tenant.firstName || ""} ${tenant.lastName || ""}`.trim() || "Aawash Tenant",
      email: tenant.email,
      ...(tenant.phone ? { phone: tenant.phone } : {}),
    };

    const response = await axios.post(
      `${cfg.baseUrl}/epayment/initiate/`,
      {
        return_url: `${cfg.clientUrl}/pay/${booking._id}`,
        website_url: cfg.clientUrl,
        amount: breakdown.total * 100, // Khalti expects paisa
        purchase_order_id: String(booking._id),
        purchase_order_name: booking.room.title || "Room Booking",
        customer_info: customerInfo,
      },
      {
        headers: {
          Authorization: `Key ${cfg.secretKey}`,
          "Content-Type": "application/json",
        },
      }
    );

    const { pidx, payment_url } = response.data || {};
    if (!pidx || !payment_url) {
      return res.status(502).json({ message: "Invalid response from Khalti initiate API" });
    }

    booking.payment = {
      amount: breakdown.total,
      breakdown,
      method: "khalti",
      sandbox: cfg.sandbox,
      pidx,
    };
    await booking.save();

    res.json({ pidx, payment_url, breakdown, sandbox: cfg.sandbox });
  } catch (err) {
    console.error("Khalti initiate error:", err.response?.data || err.message);
    res.status(500).json({
      message: err.response?.data?.detail || "Failed to start Khalti payment",
      error: err.response?.data || err.message,
    });
  }
});

// Verify Khalti ePayment (v2) using server-side lookup API
router.post("/:id/khalti/verify", authMiddleware, async (req, res) => {
  try {
    const cfg = khaltiConfig();
    if (!cfg.configured) {
      return res.status(400).json({
        message: "Khalti sandbox secret key is not configured. Set KHALTI_SECRET_KEY in Aawash/.env.",
      });
    }

    const io = req.app.get("io");
    const { pidx } = req.body || {};
    if (!pidx) return res.status(400).json({ message: "Missing Khalti payment identifier (pidx)" });

    const booking = await loadBooking(req.params.id);
    if (!booking) return res.status(404).json({ message: "Booking not found" });
    if (!accessFor(booking, req.user).isTenant) {
      return res.status(403).json({ message: "Only the tenant can verify payment for this booking" });
    }

    if (!booking.room) return res.status(409).json({ message: "This listing no longer exists." });

    const breakdown = priceBreakdown(booking.room);
    if (booking.status === "Paid") {
      return res.json({ message: "Payment already verified", booking, breakdown });
    }
    if (booking.payment?.refundRequired && (!booking.payment.pidx || booking.payment.pidx === pidx)) {
      return res.status(409).json({
        message: `This payment was already recorded and flagged for refund (Txn: ${booking.payment.transactionId || pidx}). Please contact Aawash support with this reference.`,
        refundRequired: true,
        booking,
        breakdown,
      });
    }
    if (booking.payment?.pidx && booking.payment.pidx !== pidx) {
      return res.status(400).json({ message: "Payment identifier does not match this booking" });
    }

    const isPayableStatus = ["Approved", "Confirmed"].includes(booking.status);
    // If the booking closed while the tenant was on Khalti checkout, still look up their exact pidx
    // so money that was actually taken gets traced and flagged for refund instead of disappearing.
    if (!isPayableStatus && booking.payment?.pidx !== pidx) {
      return res.status(400).json({
        message:
          booking.closeReason === "room_booked"
            ? "This booking was closed because the room was booked by another tenant."
            : "Booking must be approved before payment",
      });
    }

    const response = await axios.post(
      `${cfg.baseUrl}/epayment/lookup/`,
      { pidx },
      {
        headers: {
          Authorization: `Key ${cfg.secretKey}`,
          "Content-Type": "application/json",
        },
      }
    );

    const lookup = response.data || {};
    if (lookup.status !== "Completed") {
      return res.status(400).json({
        message: `Payment not completed (status: ${lookup.status || "Unknown"})`,
        status: lookup.status,
      });
    }

    if (Number(lookup.total_amount) !== breakdown.total * 100) {
      return res.status(400).json({
        message: "Verified Khalti amount does not match booking total",
      });
    }

    if (!isPayableStatus) {
      const message = await flagUnfulfilledPayment({ booking, breakdown, cfg, pidx, lookup, io });
      return res.status(409).json({ message, refundRequired: true, booking, breakdown });
    }

    try {
      const paid = await finalizePaidBooking({
        booking,
        method: "khalti",
        sandbox: cfg.sandbox,
        pidx,
        transactionId: lookup.transaction_id || pidx,
        io,
        notify,
      });

      return res.json({
        message: cfg.sandbox
          ? "Khalti sandbox payment verified and booking confirmed"
          : "Khalti payment verified and booking confirmed",
        booking: paid,
        breakdown,
      });
    } catch (err) {
      if (err.code !== ROOM_UNAVAILABLE_CODE) throw err;
      const message = await flagUnfulfilledPayment({ booking, breakdown, cfg, pidx, lookup, io });
      return res.status(409).json({ message, refundRequired: true, booking, breakdown });
    }
  } catch (err) {
    console.error("Khalti verify error:", err.response?.data || err.message);
    res.status(500).json({
      message: err.response?.data?.detail || "Khalti payment verification failed",
      error: err.response?.data || err.message,
    });
  }
});

// Both parties sign the generated rental agreement
router.post("/:id/agreement/sign", authMiddleware, async (req, res) => {
  try {
    const io = req.app.get("io");
    const { signature } = req.body || {};
    if (!signature || !String(signature).trim()) {
      return res.status(400).json({ message: "Type your full name to sign" });
    }
    const booking = await loadBooking(req.params.id);
    if (!booking) return res.status(404).json({ message: "Booking not found" });
    const access = accessFor(booking, req.user);
    if (!access.allowed) return res.status(403).json({ message: "Access denied" });
    if (!["Approved", "Confirmed", "Paid"].includes(booking.status)) {
      return res.status(400).json({ message: "Agreement is available after the booking is approved" });
    }
    if (booking.moveOut?.endedAt) {
      return res.status(400).json({ message: "This tenancy has ended. The signed agreement remains available to view and download." });
    }

    if (!booking.agreement) booking.agreement = {};
    booking.agreement.terms =
      booking.agreement.terms ||
      agreementText({ booking, room: booking.room, tenant: booking.tenant, owner: booking.room.owner });

    const signedName = String(signature).trim();
    if (access.isTenant) {
      booking.agreement.tenantSigned = true;
      booking.agreement.tenantSignature = signedName;
      booking.agreement.tenantSignedAt = new Date();
    } else {
      booking.agreement.landlordSigned = true;
      booking.agreement.landlordSignature = signedName;
      booking.agreement.landlordSignedAt = new Date();
    }

    const bothSigned = booking.agreement.tenantSigned && booking.agreement.landlordSigned;
    let payoutBecameEligible = false;
    if (bothSigned && !booking.agreement.completedAt) {
      booking.agreement.completedAt = new Date();
      if (booking.status === "Paid" && (!booking.payout || booking.payout.status === "pending")) {
        const computed = payoutBreakdown(resolveBreakdown(booking.payment?.breakdown, booking.room));
        booking.payout = {
          ...(booking.payout?.toObject ? booking.payout.toObject() : booking.payout || {}),
          ...computed,
          status: "eligible",
          eligibleAt: new Date(),
        };
        payoutBecameEligible = true;
      }
    }
    await booking.save();

    const otherParty = access.isTenant ? booking.room.owner._id : booking.tenant._id;
    const notifications = [
      safeNotify(io, {
        recipient: otherParty,
        actor: req.user.id,
        type: bothSigned ? "agreement.completed" : "agreement.signed",
        title: bothSigned ? "Rental agreement completed" : "Agreement signed",
        message: bothSigned
          ? `Both parties signed the rental agreement for ${booking.room.title}. Move-in details are ready.`
          : `${signedName} signed the rental agreement for ${booking.room.title}. Your signature is next.`,
        link: `/agreement/${booking._id}`,
        booking: booking._id,
      }),
    ];
    if (payoutBecameEligible) {
      notifications.push(
        safeNotify(io, {
          recipient: booking.room.owner._id,
          actor: req.user.id,
          type: "payout.eligible",
          title: "Payout is now eligible",
          message: `The rental agreement for ${booking.room.title} is complete. Your net payout is ready for release.`,
          link: "/landlord/earnings",
          booking: booking._id,
        })
      );
    }
    await Promise.all(notifications);

    res.json({ message: bothSigned ? "Agreement signed by both parties!" : "Agreement signed", booking });
  } catch (err) {
    console.error("Agreement sign error:", err);
    res.status(500).json({ message: "Failed to sign agreement" });
  }
});

// Landlord adds move-in date and instructions
router.patch("/:id/move-in", authMiddleware, async (req, res) => {
  try {
    const io = req.app.get("io");
    const { date, instructions } = req.body || {};
    const booking = await loadBooking(req.params.id);
    if (!booking) return res.status(404).json({ message: "Booking not found" });
    if (!accessFor(booking, req.user).isOwner) {
      return res.status(403).json({ message: "Only the landlord can set move-in details" });
    }
    if (booking.status !== "Paid") {
      return res.status(400).json({ message: "Move-in details are available after payment" });
    }
    if (booking.moveOut?.endedAt) {
      return res.status(400).json({ message: "This tenancy has ended. Move-in details can no longer be changed." });
    }

    let moveInDate;
    if (date) {
      const match = String(date).match(/^(\d{4})-(\d{2})-(\d{2})/);
      moveInDate = match ? new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])) : null;
      const today = new Date();
      today.setHours(0, 0, 0, 0);
      if (!moveInDate || Number.isNaN(moveInDate.getTime()) || moveInDate < today) {
        return res.status(400).json({ message: "Choose today or a future move-in date" });
      }
    }

    booking.moveIn = {
      date: moveInDate,
      instructions: instructions || "",
      confirmedAt: new Date(),
    };
    let payoutBecameEligible = false;
    if (!booking.payout || booking.payout.status === "pending") {
      const computed = payoutBreakdown(resolveBreakdown(booking.payment?.breakdown, booking.room));
      booking.payout = {
        ...(booking.payout?.toObject ? booking.payout.toObject() : booking.payout || {}),
        ...computed,
        status: "eligible",
        eligibleAt: new Date(),
      };
      payoutBecameEligible = true;
    }
    await booking.save();

    const moveInNotifications = [
      safeNotify(io, {
        recipient: booking.tenant._id,
        actor: req.user.id,
        type: "movein.ready",
        title: "Move-in details ready",
        message: `Your landlord shared move-in details for ${booking.room.title}.`,
        link: `/move-in/${booking._id}`,
        booking: booking._id,
      }),
    ];
    if (payoutBecameEligible) {
      moveInNotifications.push(
        safeNotify(io, {
          recipient: booking.room.owner._id,
          actor: req.user.id,
          type: "payout.eligible",
          title: "Payout is now eligible",
          message: `Move-in is confirmed for ${booking.room.title}. Your net payout is ready for release.`,
          link: "/landlord/earnings",
          booking: booking._id,
        })
      );
    }
    await Promise.all(moveInNotifications);

    res.json({ message: "Move-in details saved", moveIn: booking.moveIn });
  } catch (err) {
    console.error("Move-in error:", err);
    res.status(500).json({ message: "Failed to save move-in details" });
  }
});

module.exports = router;
