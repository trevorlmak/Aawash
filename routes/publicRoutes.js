const express = require("express");
const mongoose = require("mongoose");
const Room = require("../models/roomModel");
const { mergeSortRooms, binarySearchByPriceRange } = require("../utils/algorithms");
const { PUBLIC_ROOM_FILTER } = require("../utils/tenancy");
const router = express.Router();

const FIELDS =
  "title price deposit category bedrooms furnished houseRules videoUrl tour360Url images location locationName amenities address createdAt isAvailable isPaused fullAddress verificationStatus";

const APPROVED_FILTER = {
  $or: [{ verificationStatus: "approved" }, { verificationStatus: { $exists: false } }],
};

router.get("/public-rooms", async (req, res) => {
  try {
    const { minPrice, maxPrice, location, q, amenities, category, bedrooms, minBedrooms, furnished, sort } = req.query;
    const andConditions = [{ ...PUBLIC_ROOM_FILTER }, APPROVED_FILTER];

    const query = {};

    if (location) {
      query.locationName = { $regex: location, $options: "i" };
    }

    if (q) {
      const pattern = { $regex: q, $options: "i" };
      andConditions.push({ $or: [{ locationName: pattern }, { address: pattern }, { title: pattern }] });
    }

    if (amenities) {
      const amenityArray = amenities.split(",");
      query.amenities = { $all: amenityArray };
    }

    if (category) query.category = category;
    const minBed = minBedrooms || bedrooms;
    if (minBed) query.bedrooms = { $gte: parseInt(minBed) };
    if (furnished) query.furnished = furnished;

    andConditions.push(query);

    let rooms = await Room.find({ $and: andConditions })
      .select(FIELDS)
      .populate("owner", "_id firstName lastName email isVerified identityVerification.status profilePicture")
      .lean();

    const algorithmsUsed = [];
    const hasPriceFilter = Boolean(minPrice || maxPrice);

    // 1. Sort ascending by price with Merge Sort and locate bounds with Binary Search
    if (hasPriceFilter) {
      const sortedByPrice = mergeSortRooms(rooms, "price", "asc");
      rooms = binarySearchByPriceRange(sortedByPrice, minPrice, maxPrice);
      algorithmsUsed.push("merge-sort", "binary-search");
    }

    // 2. Apply requested listing sort order using stable Merge Sort
    const sortMap = {
      price_asc: ["price", "asc"],
      price_desc: ["price", "desc"],
      newest: ["createdAt", "desc"],
      bedrooms_desc: ["bedrooms", "desc"],
    };
    const [sortKey, sortOrder] = sortMap[sort] || ["createdAt", "desc"];
    if (!(hasPriceFilter && sortKey === "price" && sortOrder === "asc")) {
      rooms = mergeSortRooms(rooms, sortKey, sortOrder);
      if (!algorithmsUsed.includes("merge-sort")) algorithmsUsed.push("merge-sort");
    }

    res.json({
      rooms,
      meta: {
        total: rooms.length,
        sort: sort || "newest",
        algorithms: algorithmsUsed,
      },
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Error fetching rooms", error: err.message });
  }
});

router.get("/public-rooms/:id", async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(404).json({ message: "Room not found" });
    }

    // Allow direct links (from bookings, notifications, chats) to open booked rooms so the UI can
    // show a "Booked" state instead of a misleading 404. Browse/search still filters isAvailable: true.
    const room = await Room.findOne({
      _id: req.params.id,
      ...APPROVED_FILTER,
    })
      .populate("owner", "_id firstName lastName email isVerified identityVerification.status profilePicture")
      .lean();

    if (!room) {
      return res.status(404).json({ message: "Room not found" });
    }

    res.json({ room });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Error fetching room", error: err.message });
  }
});

module.exports = router;
