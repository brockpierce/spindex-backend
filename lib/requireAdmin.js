const prisma = require("./prisma");

const ADMIN_USERNAME = "brock";
const ADMIN_USER_ID = process.env.ADMIN_USER_ID || null;
async function requireAdmin(req, res, next) {
  try {
    // Prefer an immutable user id. Usernames can be changed, so gating admin on
    // a username string is fragile. Falls back to the username check only while
    // ADMIN_USER_ID is unset (set it in Render's Environment tab).
    if (ADMIN_USER_ID) {
      if (req.userId !== ADMIN_USER_ID) {
        return res.status(403).json({ error: "Admin only." });
      }
      return next();
    }
    // No ADMIN_USER_ID configured. Refuse in production rather than fall back to
    // a mutable username — otherwise a cleared env var would hand admin to whoever
    // holds the username "brock" (and usernames can be changed). The fallback is
    // only for local/dev where ADMIN_USER_ID is typically unset.
    if (process.env.NODE_ENV === "production") {
      return res.status(403).json({ error: "Admin not configured." });
    }
    const user = await prisma.user.findUnique({ where: { id: req.userId }, select: { username: true } });
    if (!user || user.username !== ADMIN_USERNAME) {
      return res.status(403).json({ error: "Admin only." });
    }
    next();
  } catch (e) {
    return res.status(500).json({ error: "Auth check failed." });
  }
}

module.exports = { requireAdmin };
