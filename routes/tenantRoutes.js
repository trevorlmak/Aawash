const express = require("express");
const authMiddleware = require("../middleware/authMiddleware");
const authRoleMiddleware = require("../middleware/authRoleMiddleware");
const Room = require("../models/roomModel");
const Booking = require("../models/bookingModel");
const User = require("../models/userModel");
const notify = require("../utils/notify");
const { ACTIVE_TENANCY_FILTER } = require("../utils/tenancy");
const { getApplicationDeadline, getApplicationExpiryHours } = require("../utils/bookingExpiry");

require("dotenv").config();

const router = express.Router();

const OPEN_APPLICATION_STATUSES = ["Applied", "Approved", "Confirmed"];

const safeNotify = (io, data) =>
  notify(io, data).catch((err) => console.error("Notification error:", err.message));

// Get my bookings
router.get("/my-bookings", authMiddleware, authRoleMiddleware(["tenant"]), async (req, res) => {
  try {
    const bookings = await Booking.find({ tenant: req.user.id })
      .populate("room", "title price location locationName images isAvailable isPaused adminHidden owner")
      .sort({ createdAt: -1 });
    res.json({ bookings });
  } catch (error) {
    console.error("Error fetching bookings:", error);
    res.status(500).json({ message: "Error fetching bookings", error });
  }
});

// Apply for a room
router.post("/apply-booking/:roomId", authMiddleware, authRoleMiddleware(["tenant"]), async (req, res) => {
  try {
    const { roomId } = req.params;
    const io = req.app.get("io");

    const room = await Room.findById(roomId).lean();
    const isApproved = !room?.verificationStatus || room.verificationStatus === "approved";
    if (!room || !room.isAvailable || room.isPaused || room.adminHidden || !isApproved) {
      return res.status(404).json({ message: "Room not available" });
    }
    if (room.owner.toString() === req.user.id) {
      return res.status(400).json({ message: "You cannot book your own property" });
    }
    if (await Booking.exists({ room: roomId, ...ACTIVE_TENANCY_FILTER })) {
      return res.status(409).json({ message: "This room already has an active paid tenancy." });
    }

    // Open applications block re-applying; ended Paid tenancies do not.
    const existing = await Booking.findOne({
      tenant: req.user.id,
      room: roomId,
      $or: [
        { status: { $in: OPEN_APPLICATION_STATUSES } },
        ACTIVE_TENANCY_FILTER,
      ],
    });

    if (existing) {
      return res.status(400).json({
        message: "You already have an active booking for this room.",
        booking: existing,
      });
    }

    const applicationDeadline = getApplicationDeadline();
    const booking = new Booking({
      tenant: req.user.id,
      room: roomId,
      status: "Applied",
      applicationDeadline,
    });

    await booking.save();

    const tenant = await User.findById(req.user.id).select("firstName lastName");
    const tenantName = tenant ? `${tenant.firstName} ${tenant.lastName}` : "A tenant";
    const expiryHours = getApplicationExpiryHours();

    await Promise.all([
      safeNotify(io, {
        recipient: room.owner,
        actor: req.user.id,
        type: "booking.applied",
        title: "New booking request",
        message: `${tenantName} applied for ${room.title}. Review within ${expiryHours} hours before it expires.`,
        link: "/landlord/bookings",
        booking: booking._id,
      }),
      safeNotify(io, {
        recipient: req.user.id,
        actor: room.owner,
        type: "booking.applied",
        title: "Application sent",
        message: `Your request for ${room.title} was sent. It expires in ${expiryHours} hours if not reviewed.`,
        link: "/tenant/bookings",
        booking: booking._id,
      }),
    ]);

    res.status(201).json({ message: "Booking request sent!", booking });
  } catch (error) {
    console.error("Apply booking error:", error);
    res.status(500).json({ message: "Error applying for booking", error });
  }
});

// Cancel an application / unconfirmed booking
router.patch("/bookings/:bookingId/cancel", authMiddleware, authRoleMiddleware(["tenant"]), async (req, res) => {
  try {
    const io = req.app.get("io");
    const booking = await Booking.findById(req.params.bookingId).populate("room", "title owner");
    if (!booking) return res.status(404).json({ message: "Booking not found" });
    if (booking.tenant.toString() !== req.user.id) return res.status(403).json({ message: "Forbidden" });
    if (!["Applied", "Approved", "Confirmed"].includes(booking.status)) {
      return res.status(400).json({ message: "Only pending or approved bookings can be cancelled" });
    }

    booking.status = "Cancelled";
    booking.closeReason = "tenant_cancelled";
    await booking.save();

    await Promise.all([
      safeNotify(io, {
        recipient: booking.room.owner,
        actor: req.user.id,
        type: "booking.cancelled",
        title: "Booking cancelled by tenant",
        message: `The booking request for ${booking.room.title} was cancelled.`,
        link: "/landlord/bookings",
        booking: booking._id,
      }),
      safeNotify(io, {
        recipient: req.user.id,
        actor: booking.room.owner,
        type: "booking.cancelled",
        title: "Booking cancelled",
        message: `Your booking for ${booking.room.title} was cancelled.`,
        link: "/tenant/bookings",
        booking: booking._id,
      }),
    ]);

    res.json({ message: "Booking cancelled successfully", booking });
  } catch (error) {
    console.error("Error cancelling booking:", error);
    res.status(500).json({ message: "Error cancelling booking", error });
  }
});

module.exports = router;
