const { Server } = require("socket.io");
const Message = require("./models/messageModel");
const User = require("./models/userModel");
const notify = require("./utils/notify");

const users = {};
const setupSocket = (server) => {
  const io = new Server(server, {
    cors: {
      origin: "http://localhost:3000",
      methods: ["GET", "POST"],
    },
  });

  io.on("connection", (socket) => {
    socket.on("join", async ({ userId }) => {
      if (!userId) return;
      users[userId] = socket.id;
      socket.join(`user:${userId}`);
      io.emit("onlineUsers", Object.keys(users));

      const pendingMessages = await Message.find({
        receiverId: userId,
        status: "Sent",
      }).sort("timestamp");

      for (const msg of pendingMessages) {
        msg.status = "Delivered";
        msg.deliveredAt = new Date();
        await msg.save();

        io.to(socket.id).emit("receiveMessage", {
          senderId: msg.senderId.toString(),
          receiverId: msg.receiverId.toString(),
          message: msg.message,
          _id: msg._id.toString(),
          timestamp: msg.timestamp,
          status: msg.status,
        });
        io.to(`user:${msg.senderId}`).emit("messageDelivered", {
          messageId: msg._id.toString(),
          deliveredAt: msg.deliveredAt,
        });
      }
    });

    socket.on("sendMessage", async ({ senderId, receiverId, message }) => {
      const text = String(message || "").trim();
      if (!senderId || !receiverId || !text || String(senderId) === String(receiverId)) return;
      const isReceiverOnline = Boolean(users[receiverId]);

      const newMessage = new Message({
        senderId,
        receiverId,
        message: text,
        status: isReceiverOnline ? "Delivered" : "Sent",
        deliveredAt: isReceiverOnline ? new Date() : null,
      });

      await newMessage.save();

      const payload = {
        senderId: senderId.toString(),
        receiverId: receiverId.toString(),
        message: text,
        _id: newMessage._id.toString(),
        timestamp: newMessage.timestamp,
        status: newMessage.status,
      };

      io.to(socket.id).emit("receiveMessage", { ...payload, self: true });

      if (isReceiverOnline) {
        io.to(`user:${receiverId}`).emit("receiveMessage", payload);
      }

      try {
        const sender = await User.findById(senderId).select("firstName lastName");
        const senderName = sender ? `${sender.firstName} ${sender.lastName}` : "Someone";
        await notify(io, {
          recipient: receiverId,
          actor: senderId,
          type: "message",
          title: `New message from ${senderName}`,
          message: text.slice(0, 140),
          link: `/chat?user=${senderId}`,
        });
      } catch (err) {
        console.error("Error creating message notification:", err.message);
      }
    });

    socket.on("markAsRead", async ({ messageId }) => {
      if (!messageId) return;
      const msg = await Message.findById(messageId);
      if (msg && msg.status !== "Read") {
        msg.status = "Read";
        msg.readAt = new Date();
        await msg.save();
        io.to(`user:${msg.senderId}`).emit("messageRead", {
          messageId: msg._id.toString(),
          readAt: msg.readAt,
        });
      }
    });

    socket.on("disconnect", () => {
      const userId = Object.keys(users).find((key) => users[key] === socket.id);
      if (userId) {
        delete users[userId];
        io.emit("lastSeen", { userId, timestamp: new Date().toISOString() });
        io.emit("onlineUsers", Object.keys(users));
      }
    });
  });

  return io;
};

module.exports = setupSocket;
