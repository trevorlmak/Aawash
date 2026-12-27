const mongoose = require("mongoose");

const visitSchema = new mongoose.Schema({
  tenant: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  owner: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  room: { type: mongoose.Schema.Types.ObjectId, ref: "Room", required: true },
  date: { type: Date, required: true },
  timeSlot: { type: String, required: true },
  notes: { type: String, default: "" },
  status: {
    type: String,
    enum: ["Requested", "Approved", "Rejected", "Completed", "Cancelled"],
    default: "Requested",
  },
}, { timestamps: true });

module.exports = mongoose.model("Visit", visitSchema);
