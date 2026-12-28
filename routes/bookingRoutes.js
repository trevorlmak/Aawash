const express = require("express");
const axios = require("axios");
const Booking = require("../models/bookingModel");
const User = require("../models/userModel");
const authMiddleware = require("../middleware/authMiddleware");
const notify = require("../utils/notify");
const { priceBreakdown, payoutBreakdown, resolveBreakdown } = require("../utils/pricing");
const { agreementText } = require("../utils/agreement");
const { finalizePaidBooking } = require("../utils/finalizeBooking");

const router = express.Router();
const safeNotify = (io, data) =>
  notify(io, data).catch((err) => console.error("Notification error:", err.message));

async function loadBooking(id) {
  return Booking.findById(id)
    .populate({
      path: "room",
      select: "title price deposit category bedrooms furnished houseRules images locationName address owner isAvailable",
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
    if (!["Approved", "Confirmed"].includes(booking.status)) {
      return res.status(400).json({ message: "Booking must be approved before payment" });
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

    const breakdown = priceBreakdown(booking.room);
    if (booking.status === "Paid") {
      return res.json({ message: "Payment already verified", booking, breakdown });
    }
    if (!["Approved", "Confirmed"].includes(booking.status)) {
      return res.status(400).json({ message: "Booking must be approved before payment" });
    }
    if (booking.payment?.pidx && booking.payment.pidx !== pidx) {
      return res.status(400).json({ message: "Payment identifier does not match this booking" });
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

    const paid = await finalizePaidBooking({
      booking,
      method: "khalti",
      sandbox: cfg.sandbox,
      pidx,
      transactionId: lookup.transaction_id || pidx,
      io,
      notify,
    });

    res.json({
      message: cfg.sandbox
        ? "Khalti sandbox payment verified and booking confirmed"
        : "Khalti payment verified and booking confirmed",
      booking: paid,
      breakdown,
    });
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
