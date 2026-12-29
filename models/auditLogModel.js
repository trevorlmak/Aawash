const mongoose = require("mongoose");

const auditLogSchema = new mongoose.Schema(
  {
    actor: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    actorName: { type: String, default: "" },
    actorEmail: { type: String, default: "" },
    action: {
      type: String,
      enum: [
        "room.approved",
        "room.rejected",
        "room.hidden",
        "room.unhidden",
        "room.deleted",
        "identity.verified",
        "identity.rejected",
        "user.deleted",
        "payout.released",
        "visit.deleted",
      ],
      required: true,
      index: true,
    },
    targetType: {
      type: String,
      enum: ["Room", "User", "Booking", "Visit"],
      required: true,
      index: true,
    },
    targetId: { type: String, default: "" },
    targetLabel: { type: String, default: "" },
    details: { type: mongoose.Schema.Types.Mixed, default: {} },
  },
  { timestamps: true }
);

module.exports = mongoose.model("AuditLog", auditLogSchema);
