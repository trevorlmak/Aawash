/**
 * Reconciles legacy room availability flags with the occupancy vs visibility model:
 * - isAvailable reflects occupancy (vacant = true, active Paid tenancy = false).
 * - Legacy rooms manually marked unavailable (isAvailable: false) with no active Paid tenancy
 *   become vacant + paused (isPaused: true) instead of being misread as occupied or going live.
 * - Stale open applications (Applied / Approved / Confirmed) on already-occupied rooms are closed.
 *
 * Usage:
 *   npm run reconcile-rooms -- --dry-run   (preview only, no writes)
 *   npm run reconcile-rooms                (apply changes)
 */
const Room = require("../models/roomModel");
const Booking = require("../models/bookingModel");
const { ACTIVE_TENANCY_FILTER } = require("../utils/tenancy");

async function reconcileRooms({ dryRun = false } = {}) {
  const rooms = await Room.find({}).select("_id title isAvailable isPaused adminHidden").lean();
  const summary = {
    dryRun,
    totalRooms: rooms.length,
    occupied: 0,
    availableLive: 0,
    pausedOrHiddenVacant: 0,
    legacyHiddenConvertedToPaused: 0,
    roomsUpdated: 0,
    competingBookingsClosed: 0,
    warnings: [],
  };

  for (const room of rooms) {
    const activePaid = await Booking.find({ room: room._id, ...ACTIVE_TENANCY_FILTER })
      .select("_id")
      .sort({ updatedAt: -1 })
      .lean();
    const hasActiveTenancy = activePaid.length > 0;
    const wasUnavailable = room.isAvailable === false;

    const set = {};
    if (hasActiveTenancy) {
      summary.occupied += 1;
      set.isAvailable = false;
      // Leave isPaused / adminHidden untouched so explicit pauses survive move-in/occupancy.

      if (activePaid.length > 1) {
        summary.warnings.push({
          roomId: String(room._id),
          title: room.title,
          issue: `${activePaid.length} active Paid bookings found for one room — kept isAvailable: false; review manually.`,
        });
      }

      // Close leftover open applications on a room that is already occupied.
      const staleOpen = await Booking.find({
        room: room._id,
        status: { $in: ["Applied", "Approved", "Confirmed"] },
      })
        .select("_id")
        .lean();
      if (staleOpen.length) {
        summary.competingBookingsClosed += staleOpen.length;
        if (!dryRun) {
          await Booking.updateMany(
            { _id: { $in: staleOpen.map((b) => b._id) } },
            { $set: { status: "Cancelled", closeReason: "room_booked" } }
          );
        }
      }
    } else {
      // Vacant room. Preserve explicit pauses; convert legacy manual isAvailable:false to isPaused:true.
      const nextPaused = room.isPaused === true || wasUnavailable;
      set.isAvailable = true;
      set.isPaused = nextPaused;
      if (nextPaused) {
        summary.pausedOrHiddenVacant += 1;
        if (wasUnavailable && room.isPaused !== true) summary.legacyHiddenConvertedToPaused += 1;
      } else {
        summary.availableLive += 1;
      }
    }

    const changedKeys = Object.keys(set).filter((k) => room[k] !== set[k]);
    if (changedKeys.length) {
      summary.roomsUpdated += 1;
      if (!dryRun) {
        const patch = {};
        changedKeys.forEach((k) => { patch[k] = set[k]; });
        await Room.updateOne({ _id: room._id }, { $set: patch });
      }
    }
  }

  return summary;
}

if (require.main === module) {
  require("dotenv").config();
  const mongoose = require("mongoose");
  const uri = process.env.DB_URL || process.env.MONGO_URI;
  const dryRun = process.argv.includes("--dry-run");

  if (!uri) {
    console.error("Missing DB_URL in environment (Aawash/.env). Aborting.");
    process.exit(1);
  }

  (async () => {
    await mongoose.connect(uri);
    console.log(`Connected to MongoDB — running reconciliation (${dryRun ? "DRY RUN" : "LIVE"})...`);
    const summary = await reconcileRooms({ dryRun });
    console.log("Reconciliation summary:", summary);
    if (summary.warnings.length) {
      console.warn("Warnings:", summary.warnings);
    }
    await mongoose.disconnect();
    process.exit(0);
  })().catch(async (err) => {
    console.error("Reconciliation failed:", err);
    await mongoose.disconnect().catch(() => {});
    process.exit(1);
  });
}

module.exports = { reconcileRooms };
