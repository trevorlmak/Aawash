# Aawash — Backend API

Express + MongoDB + Socket.IO backend for the **Aawash** rental platform, connecting tenants, property owners (landlords), and administrators.

Frontend repository: https://github.com/trevorlmak/aawash_client

---

## Features

- **Authentication & Accounts**: JWT login, email OTP verification & password reset (Nodemailer/Gmail), separate `tenant`, `landlord`, and `admin` roles, and optional phone contact info.
- **Identity Verification**: Landlords upload government ID documents (`citizenship`, `passport`, `license`, `national_id`) to Cloudinary for admin review.
- **Property Listings & Media**: Rooms, flats, apartments, and houses with rent, deposit, bedrooms, furnishing, house rules, amenities, GeoJSON map location (`2dsphere`), up to 5 photos, uploaded video (up to 50 MB) or video URL, and optional 360° virtual tour URL.
- **Algorithms (`utils/algorithms.js`)**:
  - **Merge Sort (`mergeSortRooms`)** — stable `O(n log n)` sorting by `price_asc`, `price_desc`, `newest`, or `bedrooms_desc`.
  - **Binary Search (`binarySearchByPriceRange`)** — `O(log n)` lower/upper bound lookups to slice `[minPrice, maxPrice]` on price-sorted rooms.
- **Visit Scheduling**: Request, approve, reject, complete, and cancel property visits with real-time notifications.
- **Bookings & Digital Agreements**: Booking lifecycle (`Applied` → `Approved` → `Paid` / `Rejected` / `Cancelled`), dual-signed rental agreement snapshot, printable receipts, and landlord move-in instructions.
- **Khalti Sandbox Payment (v2)**: Server-side initiate (`/epayment/initiate/`) and lookup verification (`/epayment/lookup/`) in paisa, plus authoritative backend price breakdown (10% booking token, deposit, first month's rent, 5% service fee).
- **Real-time Chat & Notifications**: Authenticated Socket.IO messaging with unread counts, Sent/Delivered/Read receipts, online indicators, and instant in-app notifications.
- **Admin Control Center API**: Full platform overview metrics, property verification, listing visibility toggle, identity review, user management, bookings/visits oversight, and Khalti payout release.

---

## Prerequisites

- **Node.js** 18+ (tested with Node 26; `patches/buffer-equal-constant-time` is auto-applied via `overrides` in `package.json`)
- **npm** 9+
- **MongoDB** (local MongoDB or MongoDB Atlas connection string)
- **Cloudinary** account (for profile pictures, room photos/videos, and ID documents)
- **Gmail account + App Password** (for OTP emails)
- **Khalti Sandbox Merchant Account** (optional until testing checkout — https://test-admin.khalti.com)

---

## Setup on a New Machine

1. **Clone the repository**
   ```bash
   git clone https://github.com/trevorlmak/Aawash.git
   cd Aawash
   ```

2. **Install dependencies**
   ```bash
   npm install
   ```

3. **Create `.env` from `.env.example`**
   - Windows (PowerShell):
     ```powershell
     Copy-Item .env.example .env
     ```
   - macOS / Linux:
     ```bash
     cp .env.example .env
     ```

4. **Fill in `.env`**

   | Variable | Description | Example |
   | --- | --- | --- |
   | `PORT` | Backend server port (must match frontend `api.js`) | `5000` |
   | `DB_URL` | MongoDB connection URI | `mongodb://127.0.0.1:27017/aawash` |
   | `JWT_SECRET` | Long random secret for signing JWTs | `replace_with_long_random_secret` |
   | `JWT_EXPIRES` | Token lifetime | `30d` |
   | `CLOUD_NAME` | Cloudinary **Cloud name** (must match API key/secret) | `your_cloud_name` |
   | `CLOUD_API_KEY` | Cloudinary API Key | `your_api_key` |
   | `CLOUD_API_SECRET` | Cloudinary API Secret | `your_api_secret` |
   | `EMAIL_USER` | Gmail address for OTP emails | `you@gmail.com` |
   | `EMAIL_PASS` | Gmail 16-character App Password | `your_app_password` |
   | `KHALTI_SECRET_KEY` | Khalti Sandbox secret key | `your_khalti_sandbox_secret_key` |
   | `KHALTI_BASE_URL` | Khalti ePayment v2 base URL | `https://dev.khalti.com/api/v2` |
   | `CLIENT_URL` | Frontend origin for Khalti return URL | `http://localhost:3000` |

5. **Start the server**
   ```bash
   npm start
   ```
   The API and Socket.IO server run at `http://localhost:5000`.

6. **Create an admin after pointing `DB_URL` at a new database**

   Registration cannot create an admin. From this folder, with `DB_URL` already set to the new database:

   ```bash
   npm run create-admin -- --email admin@example.com --password "your-password"
   ```

   The account is marked verified, so it can sign in immediately. If that email already belongs to a tenant or landlord, add `--promote` to turn it into an admin.

> **Note**: This repo uses `node server.js` (no auto-reload). Whenever you edit backend files or `.env`, stop the server (`Ctrl+C`) and run `npm start` again.

---

## Project Structure

```text
Aawash/
├── config/          # MongoDB & Cloudinary configuration
├── middleware/      # JWT auth, role guard, Multer + Cloudinary uploaders
├── models/          # User, Room, Booking, Visit, Message, Notification schemas
├── patches/         # Compatibility patch for Node 20+ (buffer-equal-constant-time)
├── scripts/         # One-off tools, including createAdmin.js
├── routes/          # auth, public, map, visit, booking, tenant, landlord, admin, chat, notification
├── utils/           # algorithms (Merge Sort + Binary Search), pricing, agreement, finalizeBooking, notify, otpService
├── server.js        # Express + HTTP + Socket.IO entry point & JSON error handler
└── socket.js        # Real-time chat & notification socket handlers
```

---

## Key API Route Groups

| Prefix | Purpose |
| --- | --- |
| `/api/auth` | Register, OTP verify/resend, login, password reset, profile, ID verification |
| `/api/public-rooms` | Browse/filter/sort public approved listings (Merge Sort + Binary Search) |
| `/api/map-rooms` | Map marker listing data |
| `/api/visits` | Visit slots, request, landlord status updates, cancel |
| `/api/tenant` | Tenant bookings, apply to book, cancel |
| `/api/landlord` | Room CRUD, verification submission, bookings, tenants, rent ledger, Khalti payouts & earnings |
| `/api/bookings` | Shared booking details, breakdown, Khalti initiate/verify, agreement sign, move-in details |
| `/api/messages` | Authenticated chat history, conversations, unread count, mark read, delete |
| `/api/notifications` | List and mark notifications as read |
| `/api/admin` | Overview stats, properties, identities, users, bookings, visits, payout release |

---

## Troubleshooting

- **`401 cloud_name mismatch` on uploads**: Double-check `CLOUD_NAME`, `CLOUD_API_KEY`, and `CLOUD_API_SECRET` belong to the exact same Cloudinary account, then restart `npm start`.
- **`Khalti sandbox secret key is not configured`**: Replace `KHALTI_SECRET_KEY` in `.env` with a valid sandbox key from https://test-admin.khalti.com and restart the server.
- **MongoDB connection error**: Verify `DB_URL` is valid and (for Atlas) your current machine's IP address is allowed under Network Access.
- **CORS error**: Ensure the frontend runs on `http://localhost:3000` (matching `server.js` and `socket.js`).
