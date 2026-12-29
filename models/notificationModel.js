const mongoose = require("mongoose");

const notificationSchema = new mongoose.Schema({
  recipient: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "User",
    required: true,
    index: true
  },
  actor: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "User"
  },
  type: {
    type: String,
    enum: [
      "booking.applied",
      "booking.approved",
      "booking.rejected",
      "booking.cancelled",
      "booking.expired",
      "booking.paid",
      "visit.requested",
      "visit.approved",
      "visit.rejected",
      "visit.completed",
      "visit.cancelled",
      "payment.recorded",
      "agreement.signed",
      "agreement.completed",
      "movein.ready",
      "tenancy.ended",
      "property.submitted",
      "property.approved",
      "property.rejected",
      "identity.submitted",
      "identity.verified",
      "identity.rejected",
      "payout.eligible",
      "payout.released",
      "rent.recorded",
      "message"
    ],
    default: "booking.applied"
  },
  title: { type: String, required: true },
  message: { type: String, required: true },
  link: { type: String },
  booking: { type: mongoose.Schema.Types.ObjectId, ref: "Booking" },
  read: { type: Boolean, default: false }
}, { timestamps: true });

module.exports = mongoose.model("Notification", notificationSchema);
