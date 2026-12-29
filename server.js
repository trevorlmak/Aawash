const express = require('express');
const connectDB = require('./config/db');
const dotenv = require('dotenv');
const http = require("http");
const cors = require('cors');
const authRoutes = require('./routes/authRoutes');  
const adminRoutes = require('./routes/adminRoutes');
const landlordRoutes = require('./routes/landlordRoutes');
const tenantRoutes = require('./routes/tenantRoutes');
const setupSocket = require("./socket");
const chatRoutes = require("./routes/chatRoutes");
const publicRoutes = require('./routes/publicRoutes');
const mapRoutes = require("./routes/mapRoutes");
const notificationRoutes = require("./routes/notificationRoutes");
const visitRoutes = require("./routes/visitRoutes");
const bookingRoutes = require("./routes/bookingRoutes");
const favoriteRoutes = require("./routes/favoriteRoutes");
const notify = require("./utils/notify");
const { startExpiryScheduler } = require("./utils/bookingExpiry");



dotenv.config();
connectDB();


const app = express();
const server = http.createServer(app);

// Middleware setup
app.use(express.json());
app.use(cors({ origin: "http://localhost:3000", credentials: true }));
const io = setupSocket(server);
app.set("io", io);

// Routes
app.get('/', (req, res) => {
    res.send('Hello World!');
});

// Authentication routes
app.use("/api/auth", authRoutes);
app.use("/api", mapRoutes);

app.use("/api/admin", adminRoutes);
app.use("/api/landlord", landlordRoutes);
app.use("/api", publicRoutes);
app.use("/api/tenant", tenantRoutes);
app.use("/api/messages", chatRoutes);
app.use("/api/notifications", notificationRoutes);
app.use("/api/visits", visitRoutes);
app.use("/api/bookings", bookingRoutes);
app.use("/api/favorites", favoriteRoutes);

startExpiryScheduler(io, notify);

// Global JSON error handler (catches multer / Cloudinary upload errors cleanly)
app.use((err, req, res, next) => {
    console.error("Unhandled server error:", err);
    const status = err.status || err.statusCode || err.http_code || err.error?.http_code || 500;
    const message = err.message || err.error?.message || "Internal server error";
    res.status(status >= 400 && status < 600 ? status : 500).json({ message });
});

server.listen(process.env.PORT, () => {
    console.log(`Server is running on port ${process.env.PORT}`);
});
