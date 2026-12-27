const express = require("express");
const mongoose = require("mongoose");
const Message = require("../models/messageModel");
const User = require("../models/userModel");
const authMiddleware = require("../middleware/authMiddleware");

const router = express.Router();

const isValidId = (id) => mongoose.Types.ObjectId.isValid(id);

router.get("/conversations/:userId", authMiddleware, async (req, res) => {
  try {
    if (req.params.userId !== req.user.id) {
      return res.status(403).json({ message: "Access denied" });
    }
    if (!isValidId(req.params.userId)) {
      return res.status(400).json({ message: "Invalid user ID" });
    }
    const userId = new mongoose.Types.ObjectId(req.params.userId);

    const [recent, unreadAgg] = await Promise.all([
      Message.aggregate([
        {
          $match: {
            $or: [{ senderId: userId }, { receiverId: userId }],
          },
        },
        { $sort: { timestamp: -1 } },
        {
          $group: {
            _id: {
              $cond: [{ $eq: ["$senderId", userId] }, "$receiverId", "$senderId"],
            },
            lastMessage: { $first: "$message" },
            lastTime: { $first: "$timestamp" },
          },
        },
        { $sort: { lastTime: -1 } },
      ]),
      Message.aggregate([
        { $match: { receiverId: userId, status: { $in: ["Sent", "Delivered"] } } },
        { $group: { _id: "$senderId", count: { $sum: 1 } } },
      ]),
    ]);

    const userIds = recent.map((r) => r._id);
    const users = await User.find({ _id: { $in: userIds } }).select(
      "_id firstName lastName email profilePicture"
    );
    const unreadMap = new Map(unreadAgg.map((u) => [u._id.toString(), u.count]));

    const conversations = recent
      .map((item) => {
        const user = users.find((u) => u._id.toString() === item._id.toString());
        return user
          ? {
              ...user._doc,
              lastMessage: item.lastMessage,
              lastTime: item.lastTime,
              unreadCount: unreadMap.get(item._id.toString()) || 0,
            }
          : null;
      })
      .filter(Boolean);

    res.json(conversations);
  } catch (error) {
    console.error("Error fetching conversations:", error);
    res.status(500).json({ message: "Failed to fetch conversations", error: error.message });
  }
});

router.get("/recent/:userId", authMiddleware, async (req, res) => {
  try {
    if (req.params.userId !== req.user.id) {
      return res.status(403).json({ message: "Access denied" });
    }
    if (!isValidId(req.params.userId)) {
      return res.status(400).json({ message: "Invalid user ID" });
    }
    const userId = new mongoose.Types.ObjectId(req.params.userId);

    const recent = await Message.aggregate([
      {
        $match: {
          $or: [{ senderId: userId }, { receiverId: userId }],
        },
      },
      { $sort: { timestamp: -1 } },
      {
        $group: {
          _id: {
            $cond: [{ $eq: ["$senderId", userId] }, "$receiverId", "$senderId"],
          },
          lastMessage: { $first: "$message" },
          lastTime: { $first: "$timestamp" },
        },
      },
      { $sort: { lastTime: -1 } },
    ]);

    res.json({ conversations: recent });
  } catch (error) {
    res.status(500).json({ message: "Error fetching recent chats", error: error.message });
  }
});

router.get("/unread/count", authMiddleware, async (req, res) => {
  try {
    const count = await Message.countDocuments({
      receiverId: req.user.id,
      status: { $in: ["Sent", "Delivered"] },
    });

    res.json({ count });
  } catch (error) {
    res.status(500).json({ message: "Error fetching unread count", error: error.message });
  }
});

router.get("/unread", authMiddleware, async (req, res) => {
  try {
    const messages = await Message.find({
      receiverId: req.user.id,
      status: { $in: ["Sent", "Delivered"] },
    }).sort({ timestamp: -1 });

    res.json({ messages });
  } catch (error) {
    res.status(500).json({ message: "Error fetching unread messages", error: error.message });
  }
});

router.get("/unread/:userId", authMiddleware, async (req, res) => {
  try {
    if (req.params.userId !== req.user.id) {
      return res.status(403).json({ message: "Access denied" });
    }
    if (!isValidId(req.params.userId)) {
      return res.status(400).json({ message: "Invalid user ID" });
    }
    const userId = new mongoose.Types.ObjectId(req.params.userId);
    const unread = await Message.aggregate([
      { $match: { receiverId: userId, status: { $in: ["Sent", "Delivered"] } } },
      {
        $group: {
          _id: "$senderId",
          count: { $sum: 1 },
        },
      },
    ]);
    res.json(unread);
  } catch (err) {
    res.status(500).json({ message: "Failed to count unread", error: err.message });
  }
});

router.patch("/mark-read/:user1/:user2", authMiddleware, async (req, res) => {
  try {
    const { user1, user2 } = req.params;
    if (user1 !== req.user.id) {
      return res.status(403).json({ message: "Access denied" });
    }
    if (!isValidId(user1) || !isValidId(user2)) {
      return res.status(400).json({ message: "Invalid user ID" });
    }
    const now = new Date();
    const result = await Message.updateMany(
      {
        senderId: user2,
        receiverId: user1,
        status: { $in: ["Sent", "Delivered"] },
      },
      {
        $set: { status: "Read", readAt: now },
      }
    );
    const io = req.app.get("io");
    if (io && result.modifiedCount > 0) {
      io.to(`user:${user2}`).emit("threadRead", { readerId: user1, readAt: now });
    }
    res.json({ message: "Messages marked as read", count: result.modifiedCount });
  } catch (err) {
    res.status(500).json({ message: "Error updating read status", error: err.message });
  }
});

router.patch("/:id/read", authMiddleware, async (req, res) => {
  try {
    if (!isValidId(req.params.id)) {
      return res.status(400).json({ message: "Invalid message ID" });
    }
    const message = await Message.findById(req.params.id);
    if (!message || message.receiverId.toString() !== req.user.id) {
      return res.status(404).json({ message: "Message not found or access denied" });
    }

    message.status = "Read";
    message.readAt = new Date();
    await message.save();

    const io = req.app.get("io");
    if (io) {
      io.to(`user:${message.senderId}`).emit("messageRead", {
        messageId: message._id,
        readAt: message.readAt,
      });
    }

    res.json({ message: "Message marked as read", data: message });
  } catch (error) {
    res.status(500).json({ message: "Error updating message status", error: error.message });
  }
});

router.get("/:user1/:user2", authMiddleware, async (req, res) => {
  try {
    const { user1, user2 } = req.params;
    if (user1 !== req.user.id && user2 !== req.user.id) {
      return res.status(403).json({ message: "Access denied" });
    }
    if (!isValidId(user1) || !isValidId(user2)) {
      return res.status(400).json({ message: "Invalid user ID" });
    }
    const messages = await Message.find({
      $or: [
        { senderId: user1, receiverId: user2 },
        { senderId: user2, receiverId: user1 },
      ],
    }).sort("timestamp");

    res.json(messages);
  } catch (error) {
    res.status(500).json({ message: "Error fetching messages", error: error.message });
  }
});

router.delete("/:user1/:user2", authMiddleware, async (req, res) => {
  try {
    const { user1, user2 } = req.params;
    if (user1 !== req.user.id && user2 !== req.user.id) {
      return res.status(403).json({ message: "Access denied" });
    }
    if (!isValidId(user1) || !isValidId(user2)) {
      return res.status(400).json({ message: "Invalid user ID" });
    }
    await Message.deleteMany({
      $or: [
        { senderId: user1, receiverId: user2 },
        { senderId: user2, receiverId: user1 },
      ],
    });
    res.json({ message: "Chat deleted" });
  } catch (err) {
    res.status(500).json({ message: "Failed to delete chat", error: err.message });
  }
});

module.exports = router;
