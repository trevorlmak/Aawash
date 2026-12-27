const Notification = require("../models/notificationModel");

/** Persist a notification and push it live to the recipient if connected. */
async function notify(io, data) {
  const notification = await Notification.create(data);
  if (io && data.recipient) {
    io.to(`user:${data.recipient.toString()}`).emit("notification", notification.toObject());
  }
  return notification;
}

module.exports = notify;
