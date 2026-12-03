const { effectiveTheme, effectiveAccent, hasActivePro, isBeta, canUseTheme, canUseAccent, canUsePageBg, effectivePageBg, canUsePageImage, CUSTOM_MOOD_MAX, INFO_SKINS, canUseInfoSkin, canUseMood, effectiveInfoSkin, effectiveMood } = require("../lib/entitlements");
const express = require("express");
const prisma = require("../lib/prisma");
const jwt = require("jsonwebtoken");
const { JWT_SECRET, requireAuth, optionalAuth } = require("../middleware/auth");
const { validateImageDataUrl } = require("../lib/imageValidation");
const { isBlockedBetween } = require("../lib/blocks");
const { BADGES, computeLiveBadges } = require("../lib/badges");

const router = express.Router();

const PROFILE_DRAWING_MAX_BYTES = 800 * 1024; // canvas doodle; larger than an avatar
const PAGE_IMAGE_MAX_BYTES = 700 * 1024;      // page background photo (the app compresses to ~300 KB)

// Where the page background image sits: centre (x, y as fractions of the
// screen) and width (w, fraction of screen width). v busts the image cache.
const BOX_SLOTS = ["info", "top3"];
// { info: {url, layout} | null, top3: ... } for a user's web2003 box photos.
function boxImagesOut(user) {
  let all = {};
  try { all = JSON.parse(user.boxImageLayouts || "{}") || {}; } catch { all = {}; }
  const out = {};
  for (const slot of BOX_SLOTS) {
    const lay = parseLayout(all[slot]);
    out[slot] = lay ? { url: `/api/users/${user.id}/box-image/${slot}?v=${lay.v}`, layout: { x: lay.x, y: lay.y, w: lay.w } } : null;
  }
  return out;
}

function parseLayout(raw) {
  if (!raw) return null;
  try {
    const o = typeof raw === "string" ? JSON.parse(raw) : raw;
    const num = (n, lo, hi, d) => (Number.isFinite(+n) ? Math.min(hi, Math.max(lo, +n)) : d);
    return { x: num(o.x, -2, 3, 0.5), y: num(o.y, -2, 3, 0.5), w: num(o.w, 0.1, 6, 1), v: Number.isFinite(+o.v) ? +o.v : 0 };
  } catch { return null; }
}

// pageBackground/accentColor are rendered into inline CSS on every visitor's
// view of a profile. Users pick them from presets / a colour input, but the
// value is otherwise trusted — so a crafted request could inject e.g.
// `url(https://evil/x)` to load an external resource on every viewer (IP /
// tracking leak) or otherwise abuse CSS. Allow only colour + gradient syntax;
// reject url()/imports/markup and anything implausibly long.
function cssColorOrGradientOk(v, maxLen) {
  if (typeof v !== "string") return false;
  if (v.length > maxLen) return false;
  // Backslashes and quotes too: CSS escapes ("u\\72 l(" reads as "url(")
  // would otherwise slip past the keyword checks.
  if (/url\s*\(|image-set|expression|javascript:|@import|[<>{};\\"'`]/i.test(v)) return false;
  return true;
}

// Trim a free-text profile field to a sane max (defends against multi-MB blobs
// stored via a direct API call — the UI never sends anything this long).
const cap = (v, n) => (v == null || v === "" ? null : String(v).slice(0, n));

// opts.light omits the still-unbounded base64 fields — pageBackground and
// profileDrawing — from list responses, because serialising them for a list
// blocks the event loop long enough to take the whole server unresponsive.
// avatarUrl is NO LONGER gated: avatars are compressed on upload, capped at
// 200 KB server-side, and existing rows were migrated down, so they're safe in
// lists again. Lists still pass light: true to keep the two big blobs out.
function publicUser(user, followedIds = new Set(), opts = {}) {
  const light = opts.light === true;
  return {
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    bio: user.bio,
    avatarUrl: user.avatarUrl,
    // Effective values: a lapsed Pro theme/colour falls back to default here.
    profileTheme: effectiveTheme(user),
    accentColor: effectiveAccent(user),
    isPro: hasActivePro(user),
    isBeta: isBeta(user),
    verified: VERIFIED_TYPES.includes(user.verified) ? user.verified : null,
    pageBackground: light ? null : effectivePageBg(user),
    ...(() => {
      const lay = !light && canUsePageImage(user) ? parseLayout(user.pageImageLayout) : null;
      return lay
        ? { pageImageUrl: `/api/users/${user.id}/page-image?v=${lay.v}`, pageImageLayout: { x: lay.x, y: lay.y, w: lay.w } }
        : { pageImageUrl: null, pageImageLayout: null };
    })(),
    boxImages: !light && canUsePageImage(user) ? boxImagesOut(user) : null,
    profileDrawing: light ? null : (user.profileDrawing || null),
    age: user.age || null,
    town: user.town || null,
    country: user.country || null,
    mood: effectiveMood(user),
    infoSkin: effectiveInfoSkin(user),
    interests: user.interests || null,
    isFollowing: followedIds.has(user.id),
    followerCount: user._count?.followers || 0,
    followingCount: user._count?.following || 0,
  };
}

async function getFollowedIds(req) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) return new Set();
  try {
    const { userId } = jwt.verify(header.slice(7), JWT_SECRET);
    const follows = await prisma.follow.findMany({ where: { followerId: userId } });
    return new Set(follows.map((f) => f.followedId));
  } catch { return new Set(); }
}

const VERIFIED_TYPES = ["verified", "artist", "staff"];

// GET /api/users/verified — { username: type } for every badged account. The
// list is tiny, so clients load it once and draw the seal next to any name
// (posts, comments, lists) without each endpoint having to carry the flag.
router.get("/verified", async (req, res, next) => {
  try {
    const rows = await prisma.user.findMany({ where: { verified: { in: VERIFIED_TYPES } }, select: { username: true, verified: true } });
    const out = {};
    rows.forEach((r) => { out[r.username] = r.verified; });
    res.set("Cache-Control", "public, max-age=300");
    res.json({ verified: out });
  } catch (e) { next(e); }
});

router.get("/", async (req, res, next) => {
  try {
    const search = (req.query.search || "").trim();
    if (!search) return res.json({ users: [] });
    const users = await prisma.user.findMany({
      where: { OR: [{ username: { contains: search } }, { displayName: { contains: search } }] },
      take: 20,
      include: { _count: { select: { followers: true, following: true } } },
    });
    const followedIds = await getFollowedIds(req);
    res.json({ users: users.map((u) => publicUser(u, followedIds, { light: true })) });
  } catch (e) { next(e); }
});

// PUT /api/users/profile — update the logged-in user's profile + theme + info fields
router.put("/profile", requireAuth, async (req, res, next) => {
  try {
    const { profileTheme, accentColor, pageBackground, profileDrawing, age, town, country, mood, interests, bio, displayName, infoSkin } = req.body;
    const data = {};
    // Pro gating is enforced here, not just in the app's UI.
    if (profileTheme !== undefined || accentColor !== undefined || infoSkin !== undefined || mood !== undefined || pageBackground !== undefined) {
      const me = await prisma.user.findUnique({ where: { id: req.userId }, select: { id: true, createdAt: true, proExpiresAt: true } });
      if (profileTheme !== undefined && !canUseTheme(me, profileTheme || "")) {
        return res.status(403).json({ error: "That theme is part of noteblock Pro.", code: "pro_required" });
      }
      if (accentColor !== undefined && !canUseAccent(me, accentColor)) {
        return res.status(403).json({ error: "Custom colours are part of noteblock Pro.", code: "pro_required" });
      }
      if (pageBackground !== undefined && !canUsePageBg(me, pageBackground)) {
        return res.status(403).json({ error: "Custom page colours are part of noteblock Pro.", code: "pro_required" });
      }
      if (infoSkin !== undefined && !canUseInfoSkin(me, infoSkin)) {
        return res.status(403).json({ error: "Info box skins are part of noteblock Pro.", code: "pro_required" });
      }
      if (mood !== undefined && !canUseMood(me, mood)) {
        return res.status(403).json({ error: "That mood is part of noteblock Pro.", code: "pro_required" });
      }
    }
    if (profileTheme !== undefined) data.profileTheme = cap(profileTheme, 40);
    if (accentColor !== undefined) {
      if (accentColor && !cssColorOrGradientOk(accentColor, 64)) {
        return res.status(400).json({ error: "That accent colour isn't allowed." });
      }
      data.accentColor = accentColor || null;
    }
    if (pageBackground !== undefined) {
      if (pageBackground && !cssColorOrGradientOk(pageBackground, 600)) {
        return res.status(400).json({ error: "That page background isn't allowed." });
      }
      data.pageBackground = pageBackground || null;
    }
    if (profileDrawing !== undefined) {
      if (profileDrawing) {
        // Only validate a *changed* drawing, so a client re-sending an existing
        // (pre-cap) drawing on an unrelated save isn't rejected.
        const current = await prisma.user.findUnique({ where: { id: req.userId }, select: { profileDrawing: true } });
        if (!current || current.profileDrawing !== profileDrawing) {
          const err = validateImageDataUrl(profileDrawing, PROFILE_DRAWING_MAX_BYTES);
          if (err) return res.status(400).json({ error: err });
        }
      }
      data.profileDrawing = profileDrawing || null;
    }
    if (infoSkin !== undefined) {
      if (!INFO_SKINS.has(infoSkin || "")) return res.status(400).json({ error: "Unknown info box skin." });
      data.infoSkin = infoSkin && infoSkin !== "default" ? infoSkin : null;
    }
    if (age !== undefined) data.age = cap(age, 20);
    if (town !== undefined) data.town = cap(town, 100);
    if (country !== undefined) data.country = cap(country, 100);
    if (mood !== undefined) data.mood = cap(typeof mood === "string" ? mood.replace(/\s+/g, " ").trim() : mood, CUSTOM_MOOD_MAX);
    if (interests !== undefined) data.interests = cap(interests, 500);
    if (bio !== undefined) data.bio = cap(bio, 500);
    if (displayName !== undefined && displayName.trim()) data.displayName = displayName.trim().slice(0, 60);
    const user = await prisma.user.update({ where: { id: req.userId }, data });
    res.json({ user: publicUser(user) });
  } catch (e) { next(e); }
});

router.get("/:username", optionalAuth, async (req, res, next) => {
  try {
    const user = await prisma.user.findUnique({
      where: { username: req.params.username },
      include: { _count: { select: { followers: true, following: true } } },
    });
    if (!user) return res.status(404).json({ error: "User not found." });
    const followedIds = await getFollowedIds(req);
    // Profile stays reachable (so a blocked user can be found to unblock), but
    // the flag lets the client hide their content and offer unblock instead.
    const blocked = req.userId ? await isBlockedBetween(req.userId, user.id) : false;
    res.json({ user: { ...publicUser(user, followedIds), blocked } });
  } catch (e) { next(e); }
});

// GET /api/users/:id/badges -> UserBadge[] for all 11 badges, in display order.
// :id may be a user id or a username. Lazily persists newly-earned badges so
// they're permanent (a later drop below a threshold won't revoke them). Degrades
// to live-only computation if the UserBadge table hasn't been migrated yet.
// PUT /api/users/page-image  { image?: dataUrl, layout?: {x,y,w}, remove?: true }
// Upload/replace the Pro page background image and/or move it. Pro only.
router.put("/page-image", requireAuth, async (req, res, next) => {
  try {
    const me = await prisma.user.findUnique({ where: { id: req.userId }, select: { id: true, createdAt: true, proExpiresAt: true, pageImageLayout: true } });
    if (!me) return res.status(404).json({ error: "User not found." });
    if (req.body && req.body.remove) {
      await prisma.pageImage.deleteMany({ where: { userId: me.id } });
      await prisma.user.update({ where: { id: me.id }, data: { pageImageLayout: null } });
      return res.json({ pageImageUrl: null, pageImageLayout: null });
    }
    if (!canUsePageImage(me)) return res.status(403).json({ error: "Page background images are part of noteblock Pro.", code: "pro_required" });
    const { image, layout } = req.body || {};
    const prev = parseLayout(me.pageImageLayout);
    let v = prev ? prev.v : 0;
    if (image) {
      const err = validateImageDataUrl(image, PAGE_IMAGE_MAX_BYTES);
      if (err) return res.status(400).json({ error: err });
      if (/^data:image\/gif/i.test(image)) return res.status(400).json({ error: "Use a JPEG, PNG or WebP image." });
      await prisma.pageImage.upsert({ where: { userId: me.id }, create: { userId: me.id, data: image }, update: { data: image } });
      v = Date.now();
    } else if (!prev) {
      return res.status(400).json({ error: "Upload an image first." });
    }
    const lay = parseLayout({ ...(prev || {}), ...(layout || {}), v });
    await prisma.user.update({ where: { id: me.id }, data: { pageImageLayout: JSON.stringify(lay) } });
    res.json({ pageImageUrl: `/api/users/${me.id}/page-image?v=${lay.v}`, pageImageLayout: { x: lay.x, y: lay.y, w: lay.w } });
  } catch (e) { next(e); }
});

// PUT /api/users/box-image  { slot: "info"|"top3", image?, layout?, remove? }
// A background photo for one of the web2003 boxes. Pro only.
router.put("/box-image", requireAuth, async (req, res, next) => {
  try {
    const { slot, image, layout, remove } = req.body || {};
    if (!BOX_SLOTS.includes(slot)) return res.status(400).json({ error: "Unknown box." });
    const me = await prisma.user.findUnique({ where: { id: req.userId }, select: { id: true, createdAt: true, proExpiresAt: true, boxImageLayouts: true } });
    if (!me) return res.status(404).json({ error: "User not found." });
    let all = {};
    try { all = JSON.parse(me.boxImageLayouts || "{}") || {}; } catch { all = {}; }
    if (remove) {
      await prisma.boxImage.deleteMany({ where: { userId: me.id, slot } });
      delete all[slot];
    } else {
      if (!canUsePageImage(me)) return res.status(403).json({ error: "Box backgrounds are part of noteblock Pro.", code: "pro_required" });
      const prev = parseLayout(all[slot]);
      let v = prev ? prev.v : 0;
      if (image) {
        const err = validateImageDataUrl(image, PAGE_IMAGE_MAX_BYTES);
        if (err) return res.status(400).json({ error: err });
        if (/^data:image\/gif/i.test(image)) return res.status(400).json({ error: "Use a JPEG, PNG or WebP image." });
        await prisma.boxImage.upsert({ where: { userId_slot: { userId: me.id, slot } }, create: { userId: me.id, slot, data: image }, update: { data: image } });
        v = Date.now();
      } else if (!prev) {
        return res.status(400).json({ error: "Upload an image first." });
      }
      all[slot] = parseLayout({ ...(prev || {}), ...(layout || {}), v });
    }
    const updated = await prisma.user.update({ where: { id: me.id }, data: { boxImageLayouts: Object.keys(all).length ? JSON.stringify(all) : null } });
    res.json({ boxImages: boxImagesOut(updated) });
  } catch (e) { next(e); }
});

// GET /api/users/:id/box-image/:slot -> the photo itself (versioned URL, cached forever).
router.get("/:id/box-image/:slot", async (req, res, next) => {
  try {
    if (!BOX_SLOTS.includes(req.params.slot)) return res.status(404).end();
    const row = await prisma.boxImage.findUnique({ where: { userId_slot: { userId: req.params.id, slot: req.params.slot } } });
    if (!row) return res.status(404).end();
    const m = /^data:([a-z0-9/+.\-]+);base64,(.*)$/is.exec(row.data);
    if (!m) return res.status(404).end();
    res.set("Content-Type", m[1]);
    res.set("Cache-Control", "public, max-age=31536000, immutable");
    res.set("Cross-Origin-Resource-Policy", "cross-origin");
    res.send(Buffer.from(m[2], "base64"));
  } catch (e) { next(e); }
});

// GET /api/users/:id/page-image -> the image itself. URLs carry ?v=, so it caches forever.
router.get("/:id/page-image", async (req, res, next) => {
  try {
    const row = await prisma.pageImage.findUnique({ where: { userId: req.params.id } });
    if (!row) return res.status(404).end();
    const m = /^data:([a-z0-9/+.\-]+);base64,(.*)$/is.exec(row.data);
    if (!m) return res.status(404).end();
    res.set("Content-Type", m[1]);
    res.set("Cache-Control", "public, max-age=31536000, immutable");
    res.set("Cross-Origin-Resource-Policy", "cross-origin");
    res.send(Buffer.from(m[2], "base64"));
  } catch (e) { next(e); }
});

router.get("/:id/badges", optionalAuth, async (req, res, next) => {
  try {
    const key = req.params.id;
    const target = await prisma.user.findFirst({
      where: { OR: [{ id: key }, { username: key }] },
      select: { id: true },
    });
    if (!target) return res.status(404).json({ error: "User not found." });

    const live = await computeLiveBadges(target.id);

    // Load any already-earned badges. If the table isn't migrated yet this
    // throws; we swallow it and fall back to live-derived dates (no persistence).
    let storedMap = new Map();
    let canPersist = false;
    try {
      const stored = await prisma.userBadge.findMany({
        where: { userId: target.id },
        select: { badgeId: true, earnedAt: true },
      });
      storedMap = new Map(stored.map((b) => [b.badgeId, b.earnedAt]));
      canPersist = true;
    } catch (_) {
      /* UserBadge table not present yet — compute-only mode */
    }

    if (canPersist) {
      const toCreate = [];
      for (const def of BADGES) {
        const s = live[def.id];
        if (s.earned && !storedMap.has(def.id)) {
          const earnedAt = s.earnedAt || new Date();
          toCreate.push({ userId: target.id, badgeId: def.id, earnedAt });
          storedMap.set(def.id, earnedAt);
        }
      }
      if (toCreate.length) {
        await prisma.userBadge.createMany({ data: toCreate, skipDuplicates: true }).catch(() => {});
      }
    }

    const result = BADGES.map((def) => {
      const s = live[def.id];
      const earnedAt = storedMap.get(def.id) || (s.earned ? s.earnedAt : null);
      const out = { id: def.id, earnedAt: earnedAt ? new Date(earnedAt).toISOString() : null };
      if (!earnedAt && def.goal) {
        out.progress = s.progress;
        out.goal = def.goal;
      }
      return out;
    });
    res.json(result);
  } catch (e) { next(e); }
});

module.exports = router;
