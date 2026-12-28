const express = require("express");
const authMiddleware = require("../middleware/authMiddleware");
const authRoleMiddleware = require("../middleware/authRoleMiddleware");
const Room = require("../models/roomModel");
const Booking = require("../models/bookingModel");
const User = require("../models/userModel");
const upload = require("../middleware/multer");
const notify = require("../utils/notify");
const { PAYOUT_POLICY, settledPayout } = require("../utils/pricing");

const router = express.Router();
const safeNotify = (io, data) =>
  notify(io, data).catch((err) => console.error("Notification error:", err.message));

async function notifyAdmins(io, payload) {
  const admins = await User.find({ role: "admin" }).select("_id");
  await Promise.all(admins.map((a) => safeNotify(io, { ...payload, recipient: a._id })));
}

// Get landlord's rooms
router.get("/my-rooms", authMiddleware, authRoleMiddleware(["landlord"]), async (req, res) => {
  try {
    const rooms = await Room.find({ owner: req.user.id }).sort({ createdAt: -1 }).lean();
    res.json({ rooms });
  } catch (err) {
    console.error("Error fetching landlord rooms:", err);
    res.status(500).json({ message: "Failed to fetch rooms", error: err });
  }
});

// Add a new room
router.post(
  "/add-room",
  authMiddleware,
  authRoleMiddleware(["landlord"]),
  upload.media.fields([
    { name: "images", maxCount: 5 },
    { name: "video", maxCount: 1 },
  ]),
  async (req, res) => {
    try {
      const {
        title,
        description,
        price,
        location,
        category,
        amenities,
        locationName,
        address,
        bedrooms,
        furnished,
        deposit,
        houseRules,
        videoUrl,
        tour360Url,
        submitForVerification,
      } = req.body;

      if (!title || !price || !location || !locationName || !category) {
        return res.status(400).json({
          message: "Title, price, location, category and locationName are required.",
        });
      }

      const parsedLocation = JSON.parse(location);
      const imageFiles = req.files?.images || [];
      const videoFile = req.files?.video?.[0];
      const imageUrls = imageFiles.map((file) => file.path);
      const finalVideoUrl = videoFile?.path || videoUrl || "";
      const verificationStatus = submitForVerification === "false" ? "draft" : "pending";

      const newRoom = new Room({
        owner: req.user.id,
        title,
        description,
        price,
        location: parsedLocation,
        locationName,
        address: address || "",
        category,
        bedrooms: bedrooms ? parseInt(bedrooms) : 1,
        furnished: furnished || "unfurnished",
        deposit: deposit ? Number(deposit) : 0,
        houseRules: houseRules || "",
        videoUrl: finalVideoUrl,
        tour360Url: tour360Url || "",
        amenities: Array.isArray(amenities) ? amenities : amenities ? [amenities] : [],
        images: imageUrls,
        verificationStatus,
      });

      await newRoom.save();

      if (verificationStatus === "pending") {
        const io = req.app.get("io");
        await notifyAdmins(io, {
          actor: req.user.id,
          type: "property.submitted",
          title: "New property awaiting verification",
          message: `"${newRoom.title}" in ${newRoom.locationName} was submitted for admin verification.`,
          link: "/admin/dashboard",
        });
      }

      res.status(201).json({
        message:
          verificationStatus === "pending"
            ? "Property submitted for admin verification!"
            : "Property saved as draft!",
        room: newRoom,
      });
    } catch (error) {
      console.error("Error adding room:", error);
      res.status(500).json({
        message: "Room validation or upload failed",
        error: error.message,
      });
    }
  }
);

// Submit a draft or rejected property for admin verification
router.post(
  "/rooms/:id/submit-verification",
  authMiddleware,
  authRoleMiddleware(["landlord"]),
  async (req, res) => {
    try {
      const room = await Room.findOne({ _id: req.params.id, owner: req.user.id });
      if (!room) return res.status(404).json({ message: "Room not found or unauthorized" });
      if (!["draft", "rejected"].includes(room.verificationStatus || "draft")) {
        return res.status(400).json({ message: "Only draft or rejected properties can be submitted for verification" });
      }

      room.verificationStatus = "pending";
      room.verificationNote = "";
      await room.save();

      const io = req.app.get("io");
      await notifyAdmins(io, {
        actor: req.user.id,
        type: "property.submitted",
        title: "Property resubmitted for verification",
        message: `"${room.title}" in ${room.locationName} is ready for admin review.`,
        link: "/admin/dashboard",
      });

      res.json({ message: "Property submitted for admin verification!", room });
    } catch (err) {
      console.error("Submit verification error:", err);
      res.status(500).json({ message: "Failed to submit property for verification" });
    }
  }
);

// View bookings made on landlord’s rooms
router.get("/bookings", authMiddleware, authRoleMiddleware(["landlord"]), async (req, res) => {
  try {
    const rooms = await Room.find({ owner: req.user.id }).select("_id");
    const roomIds = rooms.map((room) => room._id);

    const bookings = await Booking.find({ room: { $in: roomIds } })
      .populate("room", "title price location locationName images")
      .populate("tenant", "firstName lastName email phone")
      .sort({ createdAt: -1 });

    res.json({ bookings });
  } catch (error) {
    console.error("Error fetching landlord bookings:", error);
    res.status(500).json({ message: "Error fetching bookings", error });
  }
});

router.patch(
  "/edit-room/:id",
  authMiddleware,
  authRoleMiddleware(["landlord"]),
  async (req, res) => {
    try {
      const room = await Room.findOne({ _id: req.params.id, owner: req.user.id });
      if (!room) return res.status(404).json({ message: "Room not found or unauthorized" });

      const allowed = [
        "title", "description", "price", "category", "locationName", "address",
        "bedrooms", "furnished", "deposit", "houseRules", "videoUrl", "tour360Url",
        "amenities", "isAvailable",
      ];
      allowed.forEach((field) => {
        if (req.body[field] !== undefined) room[field] = req.body[field];
      });
      await room.save();
      res.json({ message: "Room updated successfully", room });
    } catch (err) {
      console.error("Error updating room:", err);
      res.status(500).json({ message: "Failed to update room", error: err.message });
    }
  }
);

router.delete("/delete-room/:id", authMiddleware, authRoleMiddleware(["landlord"]), async (req, res) => {
  try {
    const { id } = req.params;
    const room = await Room.findOne({ _id: id, owner: req.user.id });
    if (!room) {
      return res.status(404).json({ message: "Room not found or unauthorized" });
    }

    await room.deleteOne();
    res.json({ message: "Room deleted successfully" });
  } catch (error) {
    res.status(500).json({ message: "Error deleting room", error });
  }
});

router.patch(
  "/bookings/:bookingId",
  authMiddleware,
  authRoleMiddleware(["landlord"]),
  async (req, res) => {
    try {
      const { bookingId } = req.params;
      const { status } = req.body;
      const io = req.app.get("io");

      if (!["Approved", "Rejected"].includes(status)) {
        return res.status(400).json({ message: "Invalid status" });
      }

      const booking = await Booking.findById(bookingId).populate("room", "title owner");
      if (!booking) return res.status(404).json({ message: "Booking not found" });

      if (booking.room.owner.toString() !== req.user.id) {
        return res.status(403).json({ message: "Access denied" });
      }

      if (booking.status !== "Applied") {
        return res.status(400).json({ message: "Only pending applications can be approved or rejected" });
      }

      booking.status = status;
      await booking.save();

      const landlord = await User.findById(req.user.id).select("firstName lastName");
      const landlordName = landlord ? `${landlord.firstName} ${landlord.lastName}` : "The landlord";

      await notify(io, {
        recipient: booking.tenant,
        actor: req.user.id,
        type: status === "Approved" ? "booking.approved" : "booking.rejected",
        title: status === "Approved" ? "Booking approved!" : "Booking request rejected",
        message:
          status === "Approved"
            ? `${landlordName} approved your request for ${booking.room.title}. Check your bookings for next steps.`
            : `${landlordName} declined your request for ${booking.room.title}.`,
        link: "/tenant/bookings",
        booking: booking._id,
      }).catch((err) => console.error("Notification error:", err.message));

      res.json({ message: `Booking ${status.toLowerCase()}!`, booking });
    } catch (err) {
      console.error("Update booking error:", err);
      res.status(500).json({ message: "Server error", error: err.message });
    }
  }
);

// Save payout account details
router.patch(
  "/payout-account",
  authMiddleware,
  authRoleMiddleware(["landlord"]),
  async (req, res) => {
    try {
      const { method = "khalti", accountName, accountNumber } = req.body || {};
      if (method !== "khalti") {
        return res.status(400).json({ message: "Only Khalti payout accounts are supported" });
      }
      if (!accountName || !accountNumber) {
        return res.status(400).json({ message: "Account holder name and Khalti mobile number are required" });
      }

      const user = await User.findById(req.user.id);
      if (!user) return res.status(404).json({ message: "User not found" });

      user.payoutAccount = {
        method: "khalti",
        accountName: String(accountName).trim(),
        accountNumber: String(accountNumber).trim(),
        bankName: "",
      };
      await user.save();

      res.json({ message: "Payout account saved", payoutAccount: user.payoutAccount });
    } catch (err) {
      console.error("Payout account error:", err);
      res.status(500).json({ message: "Failed to save payout account" });
    }
  }
);

// Earnings & payouts ledger
router.get(
  "/earnings",
  authMiddleware,
  authRoleMiddleware(["landlord"]),
  async (req, res) => {
    try {
      const [user, rooms] = await Promise.all([
        User.findById(req.user.id).select("payoutAccount"),
        Room.find({ owner: req.user.id }).select("_id"),
      ]);
      const roomIds = rooms.map((r) => r._id);
      const bookings = await Booking.find({ room: { $in: roomIds }, status: "Paid" })
        .populate("room", "title price deposit locationName images")
        .populate("tenant", "firstName lastName email phone")
        .sort({ updatedAt: -1 });

      let grossCollected = 0;
      let platformFees = 0;
      let netPending = 0;
      let netEligible = 0;
      let netReleased = 0;
      let recurringRentCollected = 0;

      const entries = bookings.map((b) => {
        const { grossAmount: gross, platformFee: fee, netAmount: net } = settledPayout(b);
        const status = b.payout?.status || (b.agreement?.completedAt || b.moveIn?.confirmedAt ? "eligible" : "pending");

        grossCollected += gross;
        platformFees += fee;
        if (status === "released") netReleased += net;
        else if (status === "eligible") netEligible += net;
        else netPending += net;

        const rentTotal = (b.rentPayments || [])
          .filter((rp) => rp.status === "paid")
          .reduce((sum, rp) => sum + (Number(rp.amount) || 0), 0);
        recurringRentCollected += rentTotal;

        return {
          bookingId: b._id,
          room: b.room,
          tenant: b.tenant,
          receiptNo: b.payment?.receiptNo || "",
          paymentMethod: b.payment?.method || "",
          sandbox: Boolean(b.payment?.sandbox),
          paidAt: b.payment?.paidAt,
          payout: {
            status,
            grossAmount: gross,
            platformFee: fee,
            netAmount: net,
            reference: b.payout?.reference || "",
            releasedAt: b.payout?.releasedAt,
          },
          agreementCompleted: Boolean(b.agreement?.completedAt),
          moveInConfirmed: Boolean(b.moveIn?.confirmedAt),
          recurringRentCollected: rentTotal,
        };
      });

      res.json({
        policy: PAYOUT_POLICY,
        payoutAccount: user?.payoutAccount || null,
        summary: {
          grossCollected,
          platformFees,
          netPending,
          netEligible,
          netReleased,
          recurringRentCollected,
        },
        entries,
      });
    } catch (err) {
      console.error("Earnings error:", err);
      res.status(500).json({ message: "Failed to load earnings" });
    }
  }
);

// Active tenants, agreements & monthly rent ledger
router.get(
  "/tenants",
  authMiddleware,
  authRoleMiddleware(["landlord"]),
  async (req, res) => {
    try {
      const rooms = await Room.find({ owner: req.user.id }).select("_id");
      const roomIds = rooms.map((r) => r._id);
      const tenants = await Booking.find({ room: { $in: roomIds }, status: "Paid" })
        .populate("room", "title price deposit locationName address images")
        .populate("tenant", "firstName lastName email phone profilePicture")
        .sort({ updatedAt: -1 });
      res.json({ tenants });
    } catch (err) {
      console.error("Tenants list error:", err);
      res.status(500).json({ message: "Failed to load tenants" });
    }
  }
);

// Record a monthly rent payment for an active tenant
router.post(
  "/bookings/:bookingId/rent-payments",
  authMiddleware,
  authRoleMiddleware(["landlord"]),
  async (req, res) => {
    try {
      const { month, amount, method = "cash", status = "paid", note = "" } = req.body || {};
      if (!month || !amount || Number(amount) <= 0) {
        return res.status(400).json({ message: "Month and a positive amount are required" });
      }
      const booking = await Booking.findById(req.params.bookingId).populate("room", "title owner");
      if (!booking) return res.status(404).json({ message: "Booking not found" });
      if (booking.room.owner.toString() !== req.user.id) {
        return res.status(403).json({ message: "Access denied" });
      }
      if (booking.status !== "Paid") {
        return res.status(400).json({ message: "Rent payments can only be recorded for active paid bookings" });
      }

      const monthLabel = String(month).trim().replace(/\s+/g, " ");
      const monthKey = monthLabel.toLowerCase();
      const alreadyRecorded = (booking.rentPayments || []).some(
        (rp) => String(rp.month || "").trim().replace(/\s+/g, " ").toLowerCase() === monthKey
      );
      if (alreadyRecorded) {
        return res.status(409).json({ message: `Rent for ${monthLabel} is already recorded` });
      }

      if (!booking.rentPayments) booking.rentPayments = [];
      booking.rentPayments.push({
        month: monthLabel,
        amount: Number(amount),
        method,
        status: status === "pending" ? "pending" : "paid",
        note: String(note || "").trim(),
        paidAt: new Date(),
      });
      await booking.save();

      const io = req.app.get("io");
      await safeNotify(io, {
        recipient: booking.tenant,
        actor: req.user.id,
        type: "rent.recorded",
        title: status === "pending" ? "Rent due recorded" : "Rent payment recorded",
        message: `${booking.room.title} · ${month}: Rs. ${Number(amount).toLocaleString()} (${status}).`,
        link: `/move-in/${booking._id}`,
        booking: booking._id,
      });

      res.status(201).json({ message: "Rent payment recorded", rentPayments: booking.rentPayments });
    } catch (err) {
      console.error("Record rent payment error:", err);
      res.status(500).json({ message: "Failed to record rent payment" });
    }
  }
);

module.exports = router;
