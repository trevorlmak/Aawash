const express = require("express");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { body, validationResult } = require("express-validator");
const User = require("../models/userModel");
const { generateOtp, sendOtpEmail } = require("../utils/otpService");
const authMiddleware = require("../middleware/authMiddleware");
const upload = require("../middleware/multer");
const notify = require("../utils/notify");

const router = express.Router();

router.post(
    "/register",
    [
      body("firstName").notEmpty(),
      body("lastName").notEmpty(),
      body("email").isEmail(),
      body("password").isLength({ min: 6 }),
      body("role").isIn(["tenant", "landlord"]).withMessage("Role must be either tenant or landlord"),
      body("phone").optional({ values: "falsy" }).isLength({ min: 7, max: 20 }).withMessage("Invalid phone number")
    ],
    async (req, res) => {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({ errors: errors.array() });
      }
  
      try {
        const { firstName, lastName, email, password, role, phone } = req.body;
  
        await User.deleteOne({ email, isVerified: false });
  
        let user = await User.findOne({ email });
        if (user) return res.status(400).json({ message: "Email already exists" });
        if (phone && (await User.findOne({ phone }))) {
          return res.status(400).json({ message: "Phone number already registered" });
        }
  
        const hashedPassword = await bcrypt.hash(password, 10);
  
        user = new User({
          firstName,
          lastName,
          email,
          password: hashedPassword,
          role,
          phone: phone || undefined
        });
  
        const otp = generateOtp();
        user.verifyOtp = otp;
        user.verifyOtpExpires = Date.now() + 60 * 1000;
        await user.save();
  
        await sendOtpEmail(email, otp, "register");
  
        res.status(201).json({ message: "User registered! Verify your email with OTP." });
      } catch (error) {
        console.error("Registration Error:", error);
        res.status(500).json({ message: "Error registering user", error });
      }
    }
  );

router.post("/verify-otp", async (req, res) => {
    const { email, otp } = req.body;

    const user = await User.findOne({ email });
    if (!user) return res.status(400).json({ message: "Invalid email" });

    if (user.verifyOtp !== otp || user.verifyOtpExpires < Date.now()) {
        return res.status(400).json({ message: "Invalid or expired OTP" });
    }

    user.isVerified = true;
    user.verifyOtp = null;
    user.verifyOtpExpires = null;
    await user.save();

    res.json({ message: "Email verified successfully!" });
});

router.post("/resend-otp", async (req, res) => {
    const { email } = req.body;

    const user = await User.findOne({ email });
    if (!user) return res.status(400).json({ message: "Invalid email" });

    if (user.isVerified) {
        return res.status(400).json({ message: "Email already verified" });
    }

    if (user.verifyOtpExpires && Date.now() - user.verifyOtpExpires < 60 * 1000) {
        return res.status(400).json({ message: "Please wait for 1 minute before requesting OTP again" });
    }

    const otp = generateOtp();
    user.verifyOtp = otp;
    user.verifyOtpExpires = Date.now() + 60 * 1000;
    await user.save();

    await sendOtpEmail(email, otp);

    res.json({ message: "OTP Resent Successfully!" });
});

router.post("/login", [
    body("email").isEmail(),
    body("password").notEmpty()
], async (req, res) => {
    const { email, password } = req.body;

    const user = await User.findOne({ email });
    if (!user) return res.status(400).json({ message: "Invalid credentials" });

    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) return res.status(400).json({ message: "Invalid credentials" });

    if (!user.isVerified) return res.status(400).json({ message: "Verify your email first" });

    const token = jwt.sign(
        { id: user._id, role: user.role },
        process.env.JWT_SECRET,
        { expiresIn: process.env.JWT_EXPIRES }
    );
    
    res.json({ message: "Login successful", token, role: user.role });
});

router.post("/forgot-password", async (req, res) => {
    try {
        const { email } = req.body;
        if (!email) return res.status(400).json({ message: "Email is required" });

        const user = await User.findOne({ email });
        if (!user) return res.status(400).json({ message: "Invalid email" });

        const otp = generateOtp();
        user.resetOtp = otp;
        user.resetOtpExpires = Date.now() + 5 * 60 * 1000;
        await user.save();

        await sendOtpEmail(email, otp, "reset");

        res.json({ message: "Password reset OTP sent to your email!" });
    } catch (error) {
        console.error("Forgot password error:", error);
        res.status(500).json({ message: "Failed to send reset code. Please try again later." });
    }
});

router.post("/reset-password", async (req, res) => {
    try {
        const { email, otp, newPassword } = req.body;

        if (!newPassword || newPassword.length < 6) {
            return res.status(400).json({ message: "Password must be at least 6 characters" });
        }

        const user = await User.findOne({ email });
        if (!user) return res.status(400).json({ message: "Invalid email" });

        if (!otp || !user.resetOtp || user.resetOtp !== otp || !user.resetOtpExpires || user.resetOtpExpires < Date.now()) {
            return res.status(400).json({ message: "Invalid or expired OTP" });
        }

        user.password = await bcrypt.hash(newPassword, 10);
        user.resetOtp = null;
        user.resetOtpExpires = null;
        await user.save();

        res.json({ message: "Password reset successful!" });
    } catch (error) {
        console.error("Reset password error:", error);
        res.status(500).json({ message: "Failed to reset password" });
    }
});

router.get("/profile", authMiddleware, async (req, res) => {
    const user = await User.findById(req.user.id).select("-password");
    res.json(user);
});

router.post("/upload-profile", authMiddleware, upload.single('profilePicture'), async (req, res) => {
    const user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ message: "User not found" });

    user.profilePicture = req.file.path;
    await user.save();

    res.json({ message: "Profile picture uploaded successfully", imageUrl: req.file.path });
});

router.put(
  "/update-profile",
  authMiddleware,
  upload.single("profilePicture"),
  async (req, res) => {
    try {
      const user = await User.findById(req.user.id);
      if (!user) return res.status(404).json({ message: "User not found" });

      const { firstName, lastName, phone } = req.body;

      if (firstName) user.firstName = firstName;
      if (lastName) user.lastName = lastName;
      if (phone !== undefined) {
        const trimmed = String(phone).trim();
        if (trimmed && trimmed !== user.phone) {
          const exists = await User.findOne({ phone: trimmed, _id: { $ne: user._id } });
          if (exists) {
            return res.status(400).json({ message: "Phone number already registered" });
          }
          user.phone = trimmed;
        } else if (!trimmed) {
          user.phone = undefined;
        }
      }

      if (req.file && req.file.path) {
        user.profilePicture = req.file.path; // cloudinary URL
      }

      await user.save();
      res.json({ message: "Profile updated successfully!" });
    } catch (err) {
      console.error("Update profile error:", err);
      res.status(500).json({ message: "Failed to update profile", error: err.message });
    }
  }
);

router.post(
  "/verify-identity",
  authMiddleware,
  upload.document.single("document"),
  async (req, res) => {
    try {
      const { documentType, documentNumber } = req.body;
      if (!["citizenship", "passport", "license", "national_id"].includes(documentType)) {
        return res.status(400).json({ message: "Select a valid document type" });
      }
      if (!documentNumber || !String(documentNumber).trim()) {
        return res.status(400).json({ message: "Enter your document number" });
      }
      if (!req.file?.path) {
        return res.status(400).json({ message: "Upload a clear image or PDF of your ID document" });
      }

      const user = await User.findById(req.user.id);
      if (!user) return res.status(404).json({ message: "User not found" });

      user.identityVerification = {
        status: "pending",
        documentType,
        documentNumber: String(documentNumber).trim(),
        documentUrl: req.file.path,
        submittedAt: new Date(),
        rejectionReason: "",
      };
      await user.save();

      const io = req.app.get("io");
      const admins = await User.find({ role: "admin" }).select("_id");
      await Promise.all(
        admins.map((admin) =>
          notify(io, {
            recipient: admin._id,
            actor: user._id,
            type: "identity.submitted",
            title: "Identity verification submitted",
            message: `${user.firstName} ${user.lastName} submitted a ${documentType} document for verification.`,
            link: "/admin/dashboard",
          }).catch(() => {})
        )
      );

      res.json({
        message: "Identity verification submitted for admin review",
        identityVerification: user.identityVerification,
      });
    } catch (err) {
      console.error("Verify identity error:", err);
      res.status(500).json({ message: "Failed to submit identity document", error: err.message });
    }
  }
);

router.get("/user/:id", async (req, res) => {
  try {
    const user = await User.findById(req.params.id).select(
      "_id firstName lastName email profilePicture"
    );

    if (!user) return res.status(404).json({ message: "User not found" });

    res.json(user);
  } catch (err) {
    console.error("Get user by ID failed:", err);
    res.status(500).json({ message: "Failed to fetch user", error: err.message });
  }
});
module.exports = router;
