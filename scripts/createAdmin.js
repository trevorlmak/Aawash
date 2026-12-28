require("dotenv").config();
const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");
const User = require("../models/userModel");

function arg(name) {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return "";
  const value = process.argv[index + 1];
  if (!value || value.startsWith("--")) return "";
  return value;
}

function usage() {
  console.error(`Create an admin in the database from DB_URL.

Usage:
  npm run create-admin -- --email admin@example.com --password "your-password"

Optional:
  --firstName Admin --lastName Aawash
  --promote    make an existing account with this email an admin and set a new password

ADMIN_EMAIL and ADMIN_PASSWORD can be set in the environment instead of flags.`);
}

async function main() {
  const email = (arg("email") || process.env.ADMIN_EMAIL || "").trim();
  const password = arg("password") || process.env.ADMIN_PASSWORD || "";
  const firstName = (arg("firstName") || process.env.ADMIN_FIRST_NAME || "Admin").trim();
  const lastName = (arg("lastName") || process.env.ADMIN_LAST_NAME || "Aawash").trim();
  const promote = process.argv.includes("--promote");

  if (!process.env.DB_URL) {
    console.error("DB_URL is missing. Set it in .env to the database that should receive the admin.");
    process.exitCode = 1;
    return;
  }
  if (!email || !password) {
    usage();
    process.exitCode = 1;
    return;
  }
  if (password.length < 6) {
    console.error("Password must be at least 6 characters.");
    process.exitCode = 1;
    return;
  }

  await mongoose.connect(process.env.DB_URL);
  const dbName = mongoose.connection.name;
  console.log(`Connected to database "${dbName}".`);

  const existing = await User.findOne({
    email: new RegExp(`^${email.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i"),
  });

  if (existing && existing.role === "admin" && !promote) {
    console.log(`An admin with ${existing.email} already exists in "${dbName}". Nothing changed.`);
    return;
  }

  if (existing && !promote) {
    console.error(
      `${existing.email} already exists as a ${existing.role}. Re-run with --promote to make this account an admin and set a new password.`
    );
    process.exitCode = 1;
    return;
  }

  const hashedPassword = await bcrypt.hash(password, 10);

  if (existing) {
    existing.firstName = firstName || existing.firstName;
    existing.lastName = lastName || existing.lastName;
    existing.role = "admin";
    existing.password = hashedPassword;
    existing.isVerified = true;
    await existing.save();
    console.log(`Updated ${existing.email} to admin in "${dbName}".`);
    return;
  }

  const admin = await User.create({
    firstName,
    lastName,
    email,
    password: hashedPassword,
    role: "admin",
    isVerified: true,
  });

  console.log(`Admin ${admin.email} created in "${dbName}". Sign in with this email and the password you just set.`);
}

main()
  .catch((err) => {
    console.error(err.message || err);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (mongoose.connection.readyState !== 0) {
      await mongoose.disconnect().catch(() => {});
    }
  });
