const mongoose = require('mongoose');
const bcrypt = require("bcryptjs");

const userSchema = new mongoose.Schema(
    {
        firstName: {
            type: String,
            required: true
        },
        lastName: {
            type: String,
            required: true
        },
        email: {
            type: String,
            required: true,
            unique: true
        },
        phone: {
            type: String,
            unique: true,
            sparse: true
        },
        password: {
            type: String,
            required: true
        },
        profilePicture: { type: String, default: null },
        role: {
            type: String,
            enum: ["tenant", "landlord", "admin"],
            default: "tenant"
        },
        verifyOtp: {
            type: String
        },
        verifyOtpExpires: { type: Number },
        isVerified: { type: Boolean, default: false },
        identityVerification: {
            status: {
                type: String,
                enum: ["unverified", "pending", "verified", "rejected"],
                default: "unverified"
            },
            documentType: {
                type: String,
                enum: ["citizenship", "passport", "license", "national_id"],
            },
            documentNumber: { type: String, default: "" },
            documentUrl: { type: String, default: "" },
            submittedAt: { type: Date },
            reviewedAt: { type: Date },
            rejectionReason: { type: String, default: "" }
        },
        payoutAccount: {
            method: {
                type: String,
                enum: ["khalti"],
                default: "khalti"
            },
            accountName: { type: String, default: "" },
            accountNumber: { type: String, default: "" },
            bankName: { type: String, default: "" }
        },
        resetOtp: {
            type: String,
            default: null
        },
        resetOtpExpires: {
            type: Number,
            default: 0
        },
        favorites: [
            {
                type: mongoose.Schema.Types.ObjectId,
                ref: "Room"
            }
        ]
    },
    {
        timestamps: true
    });

module.exports = mongoose.model("User", userSchema);