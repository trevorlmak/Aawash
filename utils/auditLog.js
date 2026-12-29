const AuditLog = require("../models/auditLogModel");
const User = require("../models/userModel");

/**
 * Persists an admin audit log entry without breaking the triggering request.
 */
async function logAdminAction(req, { action, targetType, targetId = "", targetLabel = "", details = {} }) {
  try {
    const actorId = req.user?.id;
    if (!actorId) return null;

    let actorName = "";
    let actorEmail = "";
    const actor = await User.findById(actorId).select("firstName lastName email");
    if (actor) {
      actorName = `${actor.firstName || ""} ${actor.lastName || ""}`.trim();
      actorEmail = actor.email || "";
    }

    return await AuditLog.create({
      actor: actorId,
      actorName,
      actorEmail,
      action,
      targetType,
      targetId: targetId ? String(targetId) : "",
      targetLabel: String(targetLabel || "").slice(0, 200),
      details,
    });
  } catch (err) {
    console.error("Audit log error:", err.message);
    return null;
  }
}

module.exports = { logAdminAction };
