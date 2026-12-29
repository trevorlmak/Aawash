const express = require("express");
const User = require("../models/userModel");
const Room = require("../models/roomModel");
const Booking = require("../models/bookingModel");
const Visit = require("../models/visitModel");
const Message = require("../models/messageModel");
const AuditLog = require("../models/auditLogModel");
const authMiddleware = require("../middleware/authMiddleware");
const authRoleMiddleware = require("../middleware/authRoleMiddleware");
const notify = require("../utils/notify");
const { logAdminAction } = require("../utils/auditLog");
const { payoutBreakdown, resolveBreakdown, settledPayout } = require("../utils/pricing");
const { ACTIVE_TENANCY_FILTER, isActivePaidBooking } = require("../utils/tenancy");

const router = express.Router();
const safeNotify = (io, data) =>
  notify(io, data).catch((err) => console.error("Notification error:", err.message));

// Must be logged in & admin
const protectAdmin = [authMiddleware, authRoleMiddleware(["admin"])];

// Full platform overview metrics
router.get("/overview", protectAdmin, async (req, res) => {
  try {
    const [users, rooms, bookings, visits, messageCount] = await Promise.all([
      User.find().select("firstName lastName email role isVerified identityVerification.status createdAt").sort({ createdAt: -1 }).lean(),
      Room.find().select("title price category locationName isAvailable isPaused adminHidden verificationStatus createdAt").lean(),
      Booking.find()
        .populate("tenant", "firstName lastName email")
        .populate("room", "title price deposit locationName owner")
        .sort({ createdAt: -1 })
        .lean(),
      Visit.find().select("status date timeSlot createdAt").lean(),
      Message.countDocuments(),
    ]);

    const userStats = {
      total: users.length,
      tenants: users.filter((u) => u.role === "tenant").length,
      landlords: users.filter((u) => u.role === "landlord").length,
      admins: users.filter((u) => u.role === "admin").length,
      emailVerified: users.filter((u) => u.isVerified).length,
      idPending: users.filter((u) => u.identityVerification?.status === "pending").length,
      idVerified: users.filter((u) => u.identityVerification?.status === "verified").length,
    };

    // Occupancy comes from live Paid tenancies (moveOut.endedAt unset), not listing visibility.
    const occupiedRoomIds = new Set(
      bookings
        .filter(isActivePaidBooking)
        .map((b) => b.room?._id || b.room)
        .filter(Boolean)
        .map((id) => String(id))
    );
    const isOccupied = (r) => occupiedRoomIds.has(String(r._id));

    const roomStats = {
      total: rooms.length,
      available: rooms.filter((r) => !isOccupied(r) && !r.isPaused && !r.adminHidden).length,
      occupied: rooms.filter(isOccupied).length,
      booked: rooms.filter(isOccupied).length,
      paused: rooms.filter((r) => r.isPaused || r.adminHidden).length,
      approved: rooms.filter((r) => !r.verificationStatus || r.verificationStatus === "approved").length,
      pending: rooms.filter((r) => r.verificationStatus === "pending").length,
      rejected: rooms.filter((r) => r.verificationStatus === "rejected").length,
      draft: rooms.filter((r) => r.verificationStatus === "draft").length,
    };

    const visitStats = {
      total: visits.length,
      requested: visits.filter((v) => v.status === "Requested").length,
      approved: visits.filter((v) => v.status === "Approved").length,
      completed: visits.filter((v) => v.status === "Completed").length,
      rejected: visits.filter((v) => v.status === "Rejected").length,
      cancelled: visits.filter((v) => v.status === "Cancelled").length,
    };

    const paidBookings = bookings.filter((b) => b.status === "Paid");
    const bookingStats = {
      total: bookings.length,
      applied: bookings.filter((b) => b.status === "Applied").length,
      approved: bookings.filter((b) => ["Approved", "Confirmed"].includes(b.status)).length,
      paid: paidBookings.length,
      rejected: bookings.filter((b) => b.status === "Rejected").length,
      cancelled: bookings.filter((b) => b.status === "Cancelled").length,
    };

    let grossVolume = 0;
    let platformFees = 0;
    let pendingPayoutsAmount = 0;
    let eligiblePayoutsAmount = 0;
    let releasedPayoutsAmount = 0;
    let openPayoutsCount = 0;
    let recurringRentRecorded = 0;

    paidBookings.forEach((b) => {
      const { grossAmount: gross, platformFee: fee, netAmount: net } = settledPayout(b);
      const status = b.payout?.status || (b.agreement?.completedAt || b.moveIn?.confirmedAt ? "eligible" : "pending");

      grossVolume += gross;
      platformFees += fee;
      if (status === "released") {
        releasedPayoutsAmount += net;
      } else {
        openPayoutsCount += 1;
        if (status === "eligible") eligiblePayoutsAmount += net;
        else pendingPayoutsAmount += net;
      }

      recurringRentRecorded += (b.rentPayments || [])
        .filter((rp) => rp.status === "paid")
        .reduce((sum, rp) => sum + (Number(rp.amount) || 0), 0);
    });

    res.json({
      users: userStats,
      rooms: roomStats,
      visits: visitStats,
      bookings: bookingStats,
      financials: {
        grossVolume,
        platformFees,
        pendingPayoutsAmount,
        eligiblePayoutsAmount,
        releasedPayoutsAmount,
        openPayoutsCount,
        recurringRentRecorded,
      },
      messages: { total: messageCount },
      recentUsers: users.slice(0, 5),
      recentBookings: bookings.slice(0, 6),
    });
  } catch (err) {
    console.error("Admin overview error:", err);
    res.status(500).json({ message: "Failed to load admin overview" });
  }
});

router.get("/users", protectAdmin, async (req, res) => {
  const users = await User.find().select("-password").sort({ createdAt: -1 }).lean();
  res.json(users);
});

router.patch("/users/:id/verify-identity", protectAdmin, async (req, res) => {
  try {
    const { status, note = "" } = req.body || {};
    if (!["verified", "rejected"].includes(status)) {
      return res.status(400).json({ message: "Status must be verified or rejected" });
    }
    const user = await User.findById(req.params.id);
    if (!user) return res.status(404).json({ message: "User not found" });

    user.identityVerification = {
      ...(user.identityVerification?.toObject ? user.identityVerification.toObject() : user.identityVerification || {}),
      status,
      reviewedAt: new Date(),
      rejectionReason: status === "rejected" ? String(note).trim() : "",
    };
    await user.save();

    const io = req.app.get("io");
    await logAdminAction(req, {
      action: status === "verified" ? "identity.verified" : "identity.rejected",
      targetType: "User",
      targetId: user._id,
      targetLabel: `${user.firstName} ${user.lastName} (${user.email})`,
      details: { documentType: user.identityVerification?.documentType || "", note },
    });
    await safeNotify(io, {
      recipient: user._id,
      actor: req.user.id,
      type: status === "verified" ? "identity.verified" : "identity.rejected",
      title: status === "verified" ? "Identity verified!" : "Identity verification declined",
      message:
        status === "verified"
          ? "Your identity document has been approved by Aawash admin."
          : `Your identity verification was declined.${note ? ` Reason: ${note}` : ""}`,
      link: "/profile",
    });

    res.json({ message: `Identity ${status}`, user });
  } catch (err) {
    console.error("Verify identity admin error:", err);
    res.status(500).json({ message: "Failed to update identity verification" });
  }
});

router.delete("/users/:id", protectAdmin, async (req, res) => {
  try {
    if (req.params.id === req.user.id) {
      return res.status(400).json({ message: "You cannot delete your own admin account" });
    }
    const deleted = await User.findByIdAndDelete(req.params.id);
    if (!deleted) return res.status(404).json({ message: "User not found" });
    await logAdminAction(req, {
      action: "user.deleted",
      targetType: "User",
      targetId: deleted._id,
      targetLabel: `${deleted.firstName} ${deleted.lastName} (${deleted.email})`,
      details: { role: deleted.role },
    });
    res.json({ message: "User deleted" });
  } catch (err) {
    console.error("Delete user error:", err);
    res.status(500).json({ message: "Failed to delete user" });
  }
});

router.get("/rooms", protectAdmin, async (req, res) => {
  const rooms = await Room.find()
    .populate("owner", "firstName lastName email phone isVerified identityVerification.status")
    .sort({ createdAt: -1 })
    .lean();
  const activeTenancies = await Booking.find(ACTIVE_TENANCY_FILTER)
    .select("_id room tenant moveIn payment.paidAt createdAt updatedAt")
    .populate("tenant", "firstName lastName email")
    .sort({ updatedAt: -1 })
    .lean();
  const activeByRoom = new Map();
  activeTenancies.forEach((b) => {
    const key = String(b.room?._id || b.room);
    if (!activeByRoom.has(key)) activeByRoom.set(key, b);
  });
  res.json(rooms.map((r) => ({ ...r, activeBooking: activeByRoom.get(String(r._id)) || null })));
});

router.patch("/rooms/:id/verify", protectAdmin, async (req, res) => {
  try {
    const { status, note = "" } = req.body || {};
    if (!["approved", "rejected"].includes(status)) {
      return res.status(400).json({ message: "Status must be approved or rejected" });
    }
    const room = await Room.findById(req.params.id);
    if (!room) return res.status(404).json({ message: "Room not found" });

    room.verificationStatus = status;
    room.verificationNote = status === "rejected" ? String(note).trim() : "";
    room.verifiedAt = new Date();
    room.verifiedBy = req.user.id;
    await room.save();

    const io = req.app.get("io");
    await logAdminAction(req, {
      action: status === "approved" ? "room.approved" : "room.rejected",
      targetType: "Room",
      targetId: room._id,
      targetLabel: room.title,
      details: { locationName: room.locationName || "", note },
    });
    await safeNotify(io, {
      recipient: room.owner,
      actor: req.user.id,
      type: status === "approved" ? "property.approved" : "property.rejected",
      title: status === "approved" ? "Property verified & live!" : "Property verification rejected",
      message:
        status === "approved"
          ? `"${room.title}" is approved and now visible to tenants.`
          : `"${room.title}" needs updates before publishing.${note ? ` Note: ${note}` : ""}`,
      link: "/landlord/my-rooms",
    });

    res.json({ message: `Property ${status}`, room });
  } catch (err) {
    console.error("Verify room error:", err);
    res.status(500).json({ message: "Failed to verify property" });
  }
});

// Admin hide/show controls listing visibility (adminHidden) only — never occupancy (isAvailable)
router.patch("/rooms/:id/availability", protectAdmin, async (req, res) => {
  try {
    const { isPaused, adminHidden, isAvailable } = req.body || {};
    let hide;
    if (typeof adminHidden === "boolean") hide = adminHidden;
    else if (typeof isPaused === "boolean") hide = isPaused;
    else hide = !isAvailable;

    const room = await Room.findByIdAndUpdate(
      req.params.id,
      { $set: { adminHidden: hide } },
      { new: true }
    );
    if (!room) return res.status(404).json({ message: "Room not found" });
    await logAdminAction(req, {
      action: hide ? "room.hidden" : "room.unhidden",
      targetType: "Room",
      targetId: room._id,
      targetLabel: room.title,
      details: { adminHidden: hide },
    });
    res.json({
      message: hide
        ? "Property hidden from listings by admin"
        : room.isPaused
          ? "Admin hide removed, but landlord pause is still active"
          : "Property visible in listings (subject to occupancy)",
      room,
    });
  } catch (err) {
    console.error("Toggle visibility error:", err);
    res.status(500).json({ message: "Failed to update listing visibility" });
  }
});

router.delete("/rooms/:id", protectAdmin, async (req, res) => {
  try {
    const paidBooking = await Booking.exists({ room: req.params.id, status: "Paid" });
    if (paidBooking) {
      return res.status(409).json({
        message: "Cannot delete a room with paid booking history. Hide it instead to keep agreement, receipt, and payout records intact.",
      });
    }
    const pendingRefund = await Booking.exists({ room: req.params.id, "payment.refundRequired": true });
    if (pendingRefund) {
      return res.status(409).json({ message: "Cannot delete a room with a payment pending refund." });
    }
    const deleted = await Room.findByIdAndDelete(req.params.id);
    if (!deleted) return res.status(404).json({ message: "Room not found" });
    await logAdminAction(req, {
      action: "room.deleted",
      targetType: "Room",
      targetId: deleted._id,
      targetLabel: deleted.title,
      details: { locationName: deleted.locationName || "" },
    });
    res.json({ message: "Room deleted" });
  } catch (err) {
    console.error("Delete room error:", err);
    res.status(500).json({ message: "Failed to delete room" });
  }
});

router.get("/bookings", protectAdmin, async (req, res) => {
  const bookings = await Booking.find()
    .populate("tenant", "firstName lastName email phone")
    .populate({
      path: "room",
      select: "title price deposit owner locationName address category",
      populate: { path: "owner", select: "firstName lastName email phone payoutAccount" },
    })
    .sort({ createdAt: -1 })
    .lean();
  res.json(bookings);
});

router.patch("/bookings/:id/release-payout", protectAdmin, async (req, res) => {
  try {
    const { reference = "" } = req.body || {};
    const booking = await Booking.findById(req.params.id).populate("room", "title price deposit owner");
    if (!booking) return res.status(404).json({ message: "Booking not found" });
    if (booking.status !== "Paid") {
      return res.status(400).json({ message: "Only paid bookings can have payouts released" });
    }

    const computed = payoutBreakdown(resolveBreakdown(booking.payment?.breakdown, booking.room));
    booking.payout = {
      ...(booking.payout?.toObject ? booking.payout.toObject() : booking.payout || {}),
      ...computed,
      status: "released",
      reference: String(reference || "").trim() || `PAY-${Date.now()}`,
      releasedAt: new Date(),
    };
    await booking.save();

    const io = req.app.get("io");
    await logAdminAction(req, {
      action: "payout.released",
      targetType: "Booking",
      targetId: booking._id,
      targetLabel: booking.room?.title || String(booking._id),
      details: {
        reference: booking.payout.reference,
        netAmount: booking.payout.netAmount,
        platformFee: booking.payout.platformFee,
      },
    });
    await safeNotify(io, {
      recipient: booking.room.owner,
      actor: req.user.id,
      type: "payout.released",
      title: "Payout released!",
      message: `Rs. ${booking.payout.netAmount.toLocaleString()} for ${booking.room.title} was released (Ref: ${booking.payout.reference}).`,
      link: "/landlord/earnings",
      booking: booking._id,
    });

    res.json({ message: "Payout released", payout: booking.payout });
  } catch (err) {
    console.error("Release payout error:", err);
    res.status(500).json({ message: "Failed to release payout" });
  }
});

router.get("/visits", protectAdmin, async (req, res) => {
  try {
    const visits = await Visit.find()
      .populate("room", "title locationName price")
      .populate("tenant", "firstName lastName email phone")
      .populate("owner", "firstName lastName email phone")
      .sort({ createdAt: -1 })
      .lean();
    res.json(visits);
  } catch (err) {
    console.error("Admin visits error:", err);
    res.status(500).json({ message: "Failed to load visits" });
  }
});

router.delete("/visits/:id", protectAdmin, async (req, res) => {
  try {
    const deleted = await Visit.findByIdAndDelete(req.params.id);
    if (!deleted) return res.status(404).json({ message: "Visit not found" });
    await logAdminAction(req, {
      action: "visit.deleted",
      targetType: "Visit",
      targetId: deleted._id,
      targetLabel: `Visit ${deleted._id}`,
      details: { status: deleted.status, timeSlot: deleted.timeSlot || "" },
    });
    res.json({ message: "Visit deleted" });
  } catch (err) {
    console.error("Delete visit error:", err);
    res.status(500).json({ message: "Failed to delete visit" });
  }
});

// Admin audit log feed
router.get("/audit-logs", protectAdmin, async (req, res) => {
  try {
    const { action, targetType, limit = 100 } = req.query;
    const query = {};
    if (action && action !== "all") query.action = action;
    if (targetType && targetType !== "all") query.targetType = targetType;

    const max = Math.min(200, Math.max(1, parseInt(limit, 10) || 100));
    const logs = await AuditLog.find(query).sort({ createdAt: -1 }).limit(max).lean();
    res.json({ logs });
  } catch (err) {
    console.error("Admin audit logs error:", err);
    res.status(500).json({ message: "Failed to load audit logs" });
  }
});

module.exports = router;
