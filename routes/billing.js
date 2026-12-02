const express = require("express");
const prisma = require("../lib/prisma");
const { requireAuth } = require("../middleware/auth");
const { summary } = require("../lib/entitlements");
const router = express.Router();

// noteblock Pro billing, via RevenueCat. The app identifies each buyer to
// RevenueCat by their noteblock user id, so app_user_id === User.id.
//
// Env (Render): REVENUECAT_WEBHOOK_AUTH — the Authorization value set on the
// webhook in RevenueCat; REVENUECAT_SECRET_KEY — secret API key, for /sync.
// The entitlement RevenueCat created for the app ("pro" accepted too).
const ENTITLEMENTS = ["noteblock_rate_review_music_pro", "pro"];

async function setProExpiry(userId, expiresAt) {
  // updateMany: no throw if the id isn't one of ours (RevenueCat anonymous ids).
  await prisma.user.updateMany({ where: { id: userId }, data: { proExpiresAt: expiresAt } });
}

// POST /api/billing/revenuecat — RevenueCat webhook. Every purchase, renewal,
// cancellation, refund and expiry lands here; we only store when Pro ends.
router.post("/revenuecat", async (req, res) => {
  const expected = process.env.REVENUECAT_WEBHOOK_AUTH;
  if (!expected || req.headers.authorization !== expected) return res.status(401).json({ error: "unauthorized" });
  const ev = (req.body && req.body.event) || {};
  try {
    if (Array.isArray(ev.entitlement_ids) && !ev.entitlement_ids.some((e) => ENTITLEMENTS.includes(e))) return res.json({ ok: true, ignored: "entitlement" });
    const ids = [...new Set([ev.app_user_id, ev.original_app_user_id, ...(ev.aliases || [])].filter((x) => typeof x === "string" && !x.startsWith("$RCAnonymousID")))];
    let expiresAt;
    if (ev.type === "CANCELLATION" && ev.cancel_reason === "CUSTOMER_SUPPORT") {
      expiresAt = new Date(); // refunded: Pro ends now
    } else if (ev.expiration_at_ms) {
      expiresAt = new Date(Number(ev.expiration_at_ms));
    } else {
      return res.json({ ok: true, ignored: ev.type || "no expiry" }); // e.g. TRANSFER, TEST
    }
    for (const id of ids) await setProExpiry(id, expiresAt);
    res.json({ ok: true });
  } catch (e) {
    console.error("revenuecat webhook failed:", e.message);
    res.status(500).json({ error: "retry" }); // RevenueCat retries on 5xx
  }
});

// POST /api/billing/sync — the app calls this right after a purchase or
// restore so Pro shows immediately instead of waiting for the webhook.
router.post("/sync", requireAuth, async (req, res, next) => {
  try {
    const key = process.env.REVENUECAT_SECRET_KEY;
    if (key) {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 8000);
      try {
        const r = await fetch(`https://api.revenuecat.com/v1/subscribers/${encodeURIComponent(req.userId)}`, {
          headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
          signal: ctrl.signal,
        });
        if (r.ok) {
          const d = await r.json();
          const ents = (d && d.subscriber && d.subscriber.entitlements) || {};
          const ent = ENTITLEMENTS.map((k) => ents[k]).find(Boolean);
          const exp = ent && ent.expires_date ? new Date(ent.expires_date) : null;
          await setProExpiry(req.userId, exp);
        } else {
          try { await r.body?.cancel(); } catch (_) {}
          console.warn("revenuecat sync status", r.status);
        }
      } finally { clearTimeout(t); }
    }
    const user = await prisma.user.findUnique({ where: { id: req.userId } });
    res.json(summary(user));
  } catch (e) { next(e); }
});

// GET /api/billing/status — the signed-in user's tier.
router.get("/status", requireAuth, async (req, res, next) => {
  try {
    const user = await prisma.user.findUnique({ where: { id: req.userId } });
    res.json(summary(user));
  } catch (e) { next(e); }
});

module.exports = router;
