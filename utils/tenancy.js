/**
 * Occupancy vs listing visibility helpers.
 *
 * - room.isAvailable: whether the room is currently vacant (not occupied by a live tenancy).
 * - room.isPaused / room.adminHidden: listing visibility controlled by landlord / admin.
 *   Public browse, map, apply, visit and payment require isAvailable: true and neither pause flag.
 * - booking.status stays "Paid" after move-out so receipts, agreements, payouts and earnings
 *   remain intact. An active tenancy is a Paid booking with no moveOut.endedAt.
 */
const ACTIVE_TENANCY_FILTER = { status: "Paid", "moveOut.endedAt": { $exists: false } };

const PUBLIC_ROOM_FILTER = {
  isAvailable: true,
  isPaused: { $ne: true },
  adminHidden: { $ne: true },
};

const isActivePaidBooking = (b) => Boolean(b && b.status === "Paid" && !b.moveOut?.endedAt);

const isRoomHidden = (room) => Boolean(room?.isPaused || room?.adminHidden);

const isRoomListed = (room) => Boolean(room && room.isAvailable && !isRoomHidden(room));

module.exports = {
  ACTIVE_TENANCY_FILTER,
  PUBLIC_ROOM_FILTER,
  isActivePaidBooking,
  isRoomHidden,
  isRoomListed,
};
