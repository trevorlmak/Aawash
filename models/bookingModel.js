const mongoose = require("mongoose");

const paymentSchema = new mongoose.Schema({
  amount: Number,
  breakdown: {
    bookingToken: Number,
    securityDeposit: Number,
    firstMonthRent: Number,
    serviceFee: Number,
    total: Number,
  },
  method: {
    type: String,
    enum: ["khalti"],
    default: "khalti",
  },
  sandbox: { type: Boolean, default: true },
  pidx: String,
  receiptNo: String,
  transactionId: String,
  paidAt: Date,
  refundRequired: { type: Boolean, default: false },
}, { _id: false });

const agreementSchema = new mongoose.Schema({
  terms: String,
  tenantSigned: { type: Boolean, default: false },
  landlordSigned: { type: Boolean, default: false },
  tenantSignature: String,
  landlordSignature: String,
  tenantSignedAt: Date,
  landlordSignedAt: Date,
  completedAt: Date,
}, { _id: false });

const moveInSchema = new mongoose.Schema({
  date: Date,
  instructions: String,
  confirmedAt: Date,
}, { _id: false });

const moveOutSchema = new mongoose.Schema({
  moveOutDate: Date,
  endedAt: Date,
  endedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "User",
  },
  note: { type: String, default: "" },
}, { _id: false });

const payoutSchema = new mongoose.Schema({
  status: {
    type: String,
    enum: ["pending", "eligible", "released"],
    default: "pending",
  },
  grossAmount: Number,
  platformFee: Number,
  netAmount: Number,
  method: String,
  accountDetails: String,
  reference: String,
  eligibleAt: Date,
  releasedAt: Date,
}, { _id: false });

const rentPaymentSchema = new mongoose.Schema({
  month: { type: String, required: true },
  amount: { type: Number, required: true },
  method: { type: String, default: "cash" },
  status: { type: String, enum: ["paid", "pending"], default: "paid" },
  note: { type: String, default: "" },
  paidAt: { type: Date, default: Date.now },
});

const bookingSchema = new mongoose.Schema({
  tenant: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "User",
    required: true
  },
  room: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Room",
    required: true
  },
  status: {
    type: String,
    enum: ["Applied", "Approved", "Confirmed", "Paid", "Rejected", "Cancelled"],
    default: "Applied"
  },
  closeReason: {
    type: String,
    default: ""
  },
  applicationDeadline: {
    type: Date,
  },
  paymentDeadline: {
    type: Date,
  },
  expiredAt: {
    type: Date,
  },
  payment: paymentSchema,
  agreement: agreementSchema,
  moveIn: moveInSchema,
  moveOut: moveOutSchema,
  payout: payoutSchema,
  rentPayments: [rentPaymentSchema],
}, {
  timestamps: true
});

module.exports = mongoose.model("Booking", bookingSchema);
