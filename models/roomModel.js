const mongoose = require("mongoose");

const roomSchema = new mongoose.Schema({
  owner: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "User",
    required: true
  },
  title: {
    type: String,
    required: true
  },
  description: String,
  price: {
    type: Number,
    required: true
  },
  category: {
    type: String,
    enum: ["room", "flat", "house", "apartment"],
    required: true
  },
  bedrooms: {
    type: Number,
    default: 1
  },
  furnished: {
    type: String,
    enum: ["furnished", "semi-furnished", "unfurnished"],
    default: "unfurnished"
  },
  deposit: {
    type: Number,
    default: 0
  },
  houseRules: {
    type: String,
    default: ""
  },
  videoUrl: {
    type: String,
    default: ""
  },
  tour360Url: {
    type: String,
    default: ""
  },
  location: {
    type: {
      type: String,
      enum: ["Point"],
      default: "Point"
    },
    coordinates: {
      type: [Number],
      required: true
    }
  },
  locationName: {
    type: String,
    required: true
  },
  address: {
    type: String
  },
  amenities: [String],
  images: [String],
  isAvailable: {
    type: Boolean,
    default: true
  },
  isPaused: {
    type: Boolean,
    default: false
  },
  adminHidden: {
    type: Boolean,
    default: false
  },
  verificationStatus: {
    type: String,
    enum: ["draft", "pending", "approved", "rejected"],
    default: "pending"
  },
  verificationNote: {
    type: String,
    default: ""
  },
  verifiedAt: {
    type: Date
  },
  verifiedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "User"
  }
}, {
  timestamps: true
});

roomSchema.index({ location: "2dsphere" });

module.exports = mongoose.model("Room", roomSchema);
