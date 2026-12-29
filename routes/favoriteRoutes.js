const express = require("express");
const mongoose = require("mongoose");
const User = require("../models/userModel");
const Room = require("../models/roomModel");
const authMiddleware = require("../middleware/authMiddleware");

const router = express.Router();

const isValidId = (id) => mongoose.Types.ObjectId.isValid(id);

// Lightweight ID list for heart toggles on browse / map / detail pages
router.get("/ids", authMiddleware, async (req, res) => {
  try {
    const user = await User.findById(req.user.id).select("favorites").lean();
    if (!user) return res.status(404).json({ message: "User not found" });
    const ids = (user.favorites || []).map((id) => String(id));
    res.json({ ids });
  } catch (err) {
    console.error("Error fetching favorite IDs:", err);
    res.status(500).json({ message: "Failed to load favorites" });
  }
});

// Full saved rooms wishlist
router.get("/", authMiddleware, async (req, res) => {
  try {
    const user = await User.findById(req.user.id)
      .select("favorites")
      .populate({
        path: "favorites",
        select:
          "title price deposit category bedrooms furnished images location locationName amenities address createdAt isAvailable isPaused adminHidden verificationStatus owner",
        populate: {
          path: "owner",
          select: "_id firstName lastName email isVerified identityVerification.status profilePicture",
        },
      })
      .lean();
    if (!user) return res.status(404).json({ message: "User not found" });

    const rooms = (user.favorites || []).filter(Boolean);
    res.json({ rooms, ids: rooms.map((r) => String(r._id)) });
  } catch (err) {
    console.error("Error fetching favorites:", err);
    res.status(500).json({ message: "Failed to load wishlist" });
  }
});

// Add room to favorites
router.post("/:roomId", authMiddleware, async (req, res) => {
  try {
    const { roomId } = req.params;
    if (!isValidId(roomId)) {
      return res.status(400).json({ message: "Invalid room ID" });
    }
    const room = await Room.findById(roomId).select("_id verificationStatus").lean();
    if (!room) return res.status(404).json({ message: "Room not found" });

    const user = await User.findByIdAndUpdate(
      req.user.id,
      { $addToSet: { favorites: room._id } },
      { new: true }
    ).select("favorites");

    res.status(201).json({
      message: "Added to wishlist",
      ids: (user?.favorites || []).map((id) => String(id)),
    });
  } catch (err) {
    console.error("Error adding favorite:", err);
    res.status(500).json({ message: "Failed to save room" });
  }
});

// Remove room from favorites
router.delete("/:roomId", authMiddleware, async (req, res) => {
  try {
    const { roomId } = req.params;
    if (!isValidId(roomId)) {
      return res.status(400).json({ message: "Invalid room ID" });
    }

    const user = await User.findByIdAndUpdate(
      req.user.id,
      { $pull: { favorites: roomId } },
      { new: true }
    ).select("favorites");

    res.json({
      message: "Removed from wishlist",
      ids: (user?.favorites || []).map((id) => String(id)),
    });
  } catch (err) {
    console.error("Error removing favorite:", err);
    res.status(500).json({ message: "Failed to remove saved room" });
  }
});

module.exports = router;
