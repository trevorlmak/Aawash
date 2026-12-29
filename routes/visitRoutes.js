const express = require("express");
const Visit = require("../models/visitModel");
const Room = require("../models/roomModel");
const User = require("../models/userModel");
const Booking = require("../models/bookingModel");
const { ACTIVE_TENANCY_FILTER } = require("../utils/tenancy");
const authMiddleware = require("../middleware/authMiddleware");
const authRoleMiddleware = require("../middleware/authRoleMiddleware");
const notify = require("../utils/notify");

const router = express.Router();
const safeNotify = (io, data) =>
  notify(io, data).catch((err) => console.error("Notification error:", err.message));

const TIME_SLOTS = [
  "9:00 AM - 10:00 AM",
  "10:00 AM - 11:00 AM",
  "11:00 AM - 12:00 PM",
  "1:00 PM - 2:00 PM",
  "2:00 PM - 3:00 PM",
  "3:00 PM - 4:00 PM",
  "5:00 PM - 6:00 PM",
];

router.get("/slots", (req, res) => res.json({ slots: TIME_SLOTS }));

// Tenant: my visit requests
router.get("/my-visits", authMiddleware, authRoleMiddleware(["tenant"]), async (req, res) => {
  try {
    const visits = await Visit.find({ tenant: req.user.id })
      .populate("room", "title locationName address images price")
      .populate("owner", "firstName lastName email phone")
      .sort({ date: -1 });
    res.json({ visits });
  } catch (err) {
    console.error("Error fetching visits:", err);
    res.status(500).json({ message: "Failed to load visits" });
  }
});

// Landlord: visit requests for my rooms
router.get("/landlord", authMiddleware, authRoleMiddleware(["landlord"]), async (req, res) => {
  try {
    const visits = await Visit.find({ owner: req.user.id })
      .populate("room", "title locationName address images price")
      .populate("tenant", "firstName lastName email phone")
      .sort({ createdAt: -1 });
    res.json({ visits });
  } catch (err) {
    console.error("Error fetching landlord visits:", err);
    res.status(500).json({ message: "Failed to load visits" });
  }
});

const parseLocalDate = (value) => {
  if (!value || typeof value !== "string") return null;
  const match = value.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return null;
  const d = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return Number.isNaN(d.getTime()) ? null : d;
};

const startOfToday = () => {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d;
};

// Tenant: request a physical visit
router.post("/", authMiddleware, authRoleMiddleware(["tenant"]), async (req, res) => {
  try {
    const { roomId, date, timeSlot, notes } = req.body;
    const io = req.app.get("io");

    if (!date || !TIME_SLOTS.includes(timeSlot)) {
      return res.status(400).json({ message: "Choose a valid date and time slot" });
    }
    const visitDate = parseLocalDate(String(date));
    if (!visitDate || visitDate < startOfToday()) {
      return res.status(400).json({ message: "Choose today or a future date" });
    }

    const room = await Room.findById(roomId).lean();
    const isApproved = !room?.verificationStatus || room.verificationStatus === "approved";
    if (!room || !room.isAvailable || room.isPaused || room.adminHidden || !isApproved) {
      return res.status(404).json({ message: "Room not available" });
    }
    if (room.owner.toString() === req.user.id) {
      return res.status(400).json({ message: "You cannot schedule a visit to your own property" });
    }
    if (await Booking.exists({ room: roomId, ...ACTIVE_TENANCY_FILTER })) {
      return res.status(409).json({ message: "This room already has an active tenancy and is not accepting visits." });
    }

    const existing = await Visit.findOne({
      tenant: req.user.id,
      room: roomId,
      status: { $in: ["Requested", "Approved"] },
    });
    if (existing) {
      return res.status(400).json({ message: "You already have an active visit request for this room", visit: existing });
    }

    const visit = new Visit({
      tenant: req.user.id,
      owner: room.owner,
      room: roomId,
      date: visitDate,
      timeSlot,
      notes: notes || "",
      status: "Requested",
    });
    await visit.save();

    const tenant = await User.findById(req.user.id).select("firstName lastName");
    const tenantName = tenant ? `${tenant.firstName} ${tenant.lastName}` : "A tenant";
    const when = `${visitDate.toLocaleDateString("en-GB")}, ${timeSlot}`;

    await Promise.all([
      safeNotify(io, {
        recipient: room.owner,
        actor: req.user.id,
        type: "visit.requested",
        title: "New visit request",
        message: `${tenantName} wants to visit ${room.title} on ${when}.`,
        link: "/landlord/visits",
      }),
      safeNotify(io, {
        recipient: req.user.id,
        actor: room.owner,
        type: "visit.requested",
        title: "Visit request sent",
        message: `Your visit to ${room.title} on ${when} is awaiting the landlord's approval.`,
        link: "/tenant/visits",
      }),
    ]);

    res.status(201).json({ message: "Visit request sent!", visit });
  } catch (err) {
    console.error("Error creating visit:", err);
    res.status(500).json({ message: "Failed to request visit" });
  }
});

// Landlord: approve / reject / mark completed
router.patch("/:id/status", authMiddleware, authRoleMiddleware(["landlord"]), async (req, res) => {
  try {
    const { status } = req.body;
    const io = req.app.get("io");
    if (!["Approved", "Rejected", "Completed"].includes(status)) {
      return res.status(400).json({ message: "Invalid status" });
    }

    const visit = await Visit.findById(req.params.id).populate("room", "title");
    if (!visit) return res.status(404).json({ message: "Visit not found" });
    if (visit.owner.toString() !== req.user.id) {
      return res.status(403).json({ message: "Access denied" });
    }
    if (status === "Completed" && visit.status !== "Approved") {
      return res.status(400).json({ message: "Only approved visits can be marked completed" });
    }
    if (status !== "Completed" && visit.status !== "Requested") {
      return res.status(400).json({ message: "Only pending visit requests can be approved or rejected" });
    }

    visit.status = status;
    await visit.save();

    const when = `${visit.date.toLocaleDateString("en-GB")}, ${visit.timeSlot}`;
    const titles = {
      Approved: "Visit approved",
      Rejected: "Visit request declined",
      Completed: "Visit completed",
    };
    const messages = {
      Approved: `Your visit to ${visit.room.title} on ${when} is confirmed.`,
      Rejected: `Your visit request for ${visit.room.title} on ${when} was declined.`,
      Completed: `Thanks for visiting ${visit.room.title}. You can now request to reserve it.`,
    };

    await safeNotify(io, {
      recipient: visit.tenant,
      actor: req.user.id,
      type: `visit.${status.toLowerCase()}`,
      title: titles[status],
      message: messages[status],
      link: "/tenant/visits",
    }).catch(() => {});

    res.json({ message: `Visit ${status.toLowerCase()}!`, visit });
  } catch (err) {
    console.error("Error updating visit:", err);
    res.status(500).json({ message: "Failed to update visit" });
  }
});

// Tenant: cancel a visit request
router.patch("/:id/cancel", authMiddleware, authRoleMiddleware(["tenant"]), async (req, res) => {
  try {
    const io = req.app.get("io");
    const visit = await Visit.findById(req.params.id).populate("room", "title");
    if (!visit) return res.status(404).json({ message: "Visit not found" });
    if (visit.tenant.toString() !== req.user.id) return res.status(403).json({ message: "Access denied" });
    if (!["Requested", "Approved"].includes(visit.status)) {
      return res.status(400).json({ message: "This visit can no longer be cancelled" });
    }

    visit.status = "Cancelled";
    await visit.save();

    await safeNotify(io, {
      recipient: visit.owner,
      actor: req.user.id,
      type: "visit.cancelled",
      title: "Visit cancelled by tenant",
      message: `The visit for ${visit.room.title} on ${visit.date.toLocaleDateString("en-GB")} was cancelled.`,
      link: "/landlord/visits",
    });

    res.json({ message: "Visit cancelled", visit });
  } catch (err) {
    console.error("Error cancelling visit:", err);
    res.status(500).json({ message: "Failed to cancel visit" });
  }
});

module.exports = router;
