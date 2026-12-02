const express = require("express");
const prisma = require("../lib/prisma");
const { requireAuth } = require("../middleware/auth");
const { requireAdmin } = require("../lib/requireAdmin");
const { perUserLimiter } = require("../lib/rateLimit");
const { indexNewAlbum } = require("../lib/ftsIndex");
const { pushForNotification } = require("../lib/push");
const router = express.Router();

// Missing-album requests: a user submits artist + title, the admin reviews it
// (and can fix either field), and approving adds the album to the catalog.

const requestLimiter = perUserLimiter({ windowMs: 60 * 60 * 1000, max: 15, message: "That's a lot of requests — try again in a bit." });
const MAX_PENDING_PER_USER = 25;
// Comparison key: ignores case, curly vs straight quotes/apostrophes and all
// punctuation, so "Let's Start Here." matches "Let’s Start Here" (a duplicate
// slipped through on exactly that).
const sameKey = (v) => String(v || "").normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
// A plausible release year, or null.
function cleanYear(v) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) && n >= 1900 && n <= new Date().getFullYear() + 1 ? n : null;
}
const clean = (v) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, 200) : "");

// Case-insensitive exact match on title + artist. Album has ~2.8M rows and
// lower(title) can't use an index (a full scan took ~20s), so narrow with the
// album_fts search index first — every word of both must match — then compare
// exactly in JS.
async function findExistingAlbum(title, artistName) {
  const tokens = `${title} ${artistName}`.replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter(Boolean);
  if (!tokens.length) return null;
  const ftsQuery = tokens.map((t) => `"${t}"`).join(" ");
  try {
    const rows = await prisma.$queryRawUnsafe(
      `SELECT a.id, a.title, a."artistName" FROM album_fts f INNER JOIN "Album" a ON a.id = f.id WHERE album_fts MATCH ? LIMIT 500`,
      ftsQuery
    );
    const t = sameKey(title), ar = sameKey(artistName);
    const hit = rows.find((r) => sameKey(r.title) === t && sameKey(r.artistName) === ar);
    return hit ? hit.id : null;
  } catch (e) {
    console.error("album request existence check failed:", e.message);
    return null; // fail open: worst case the admin sees a request for an album we have
  }
}


// POST /api/album-requests { title, artistName } — any signed-in user.
router.post("/", requireAuth, requestLimiter, async (req, res, next) => {
  try {
    const title = clean(req.body.title);
    const artistName = clean(req.body.artistName);
    if (!title || !artistName) return res.status(400).json({ error: "Artist and album title are both required." });

    const existingId = await findExistingAlbum(title, artistName);
    if (existingId) return res.status(409).json({ error: "That album is already on noteblock.", albumId: existingId });

    // One row per person per album: the same person asking twice is a no-op, but
    // a second person's request is kept so they're notified when it's added.
    // The admin queue shows the album once with everyone who asked.
    const same = await prisma.$queryRaw`SELECT "userId" FROM "AlbumRequest" WHERE lower(title) = lower(${title}) AND lower("artistName") = lower(${artistName})`;
    if (same.some((r) => r.userId === req.userId)) return res.status(201).json({ ok: true, alreadyRequested: true, mine: true });

    const pending = await prisma.albumRequest.count({ where: { userId: req.userId } });
    if (pending >= MAX_PENDING_PER_USER) {
      return res.status(429).json({ error: "You have a lot of requests waiting already. Give us a moment to catch up." });
    }

    await prisma.albumRequest.create({ data: { userId: req.userId, title, artistName } });
    res.status(201).json({ ok: true, alreadyRequested: same.length > 0 });
  } catch (e) { next(e); }
});

// GET /api/album-requests — admin: the queue, oldest first.
router.get("/", requireAuth, requireAdmin, async (req, res, next) => {
  try {
    const rows = await prisma.albumRequest.findMany({ orderBy: { createdAt: "asc" }, take: 300 });
    const ids = [...new Set(rows.map((r) => r.userId))];
    const users = ids.length ? await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, username: true } }) : [];
    const names = Object.fromEntries(users.map((u) => [u.id, u.username]));
    // Group requests for the same album (case-insensitive) into one entry,
    // keyed by the oldest row, listing everyone who asked.
    const groups = new Map();
    for (const r of rows) {
      const key = r.title.toLowerCase() + "\u0000" + r.artistName.toLowerCase();
      const g = groups.get(key);
      if (g) g.requesters.push(names[r.userId] || null);
      else groups.set(key, { id: r.id, title: r.title, artistName: r.artistName, createdAt: r.createdAt, requester: names[r.userId] || null, requesters: [names[r.userId] || null] });
    }
    res.json({ requests: [...groups.values()] });
  } catch (e) { next(e); }
});

// POST /api/album-requests/:id/approve { title, artistName } — admin. Uses the
// (possibly corrected) fields from the body, adds the album, clears the request
// and any duplicates of it. Returns the album so the admin can add its cover.
router.post("/:id/approve", requireAuth, requireAdmin, async (req, res, next) => {
  try {
    const request = await prisma.albumRequest.findUnique({ where: { id: req.params.id } });
    if (!request) return res.status(404).json({ error: "Request not found." });
    const title = clean(req.body.title) || request.title;
    const artistName = clean(req.body.artistName) || request.artistName;
    const releaseYear = cleanYear(req.body.releaseYear);

    // This request plus any duplicates of it — matched on the corrected title
    // and on the original wording (duplicates were merged under that).
    const matching = await prisma.$queryRaw`SELECT id, "userId" FROM "AlbumRequest" WHERE id = ${request.id}
      OR (lower(title) = lower(${title}) AND lower("artistName") = lower(${artistName}))
      OR (lower(title) = lower(${request.title}) AND lower("artistName") = lower(${request.artistName}))`;

    // Finish: clear those requests and tell each requester it's ready to rate.
    const finish = async (album) => {
      const ids = matching.map((m) => m.id);
      if (ids.length) await prisma.albumRequest.deleteMany({ where: { id: { in: ids } } });
      const requesters = [...new Set(matching.map((m) => m.userId))].filter((u) => u !== req.userId);
      for (const recipientId of requesters) {
        try {
          await prisma.notification.create({ data: { recipientId, actorId: req.userId, type: "album_added", referenceId: album.id } });
          pushForNotification({ recipientId, actorId: req.userId, type: "album_added", referenceId: album.id, text: `${album.title} by ${album.artistName}` });
        } catch (e) {
          console.error("album request notification failed:", e.message);
        }
      }
    };

    const existingId = await findExistingAlbum(title, artistName);
    if (existingId) {
      let album = await prisma.album.findUnique({ where: { id: existingId } });
      // Fill in a missing year, never overwrite one.
      if (releaseYear && album && !album.releaseYear) album = await prisma.album.update({ where: { id: existingId }, data: { releaseYear } });
      await finish(album);
      return res.json({ album, existed: true });
    }

    const album = await prisma.album.create({
      data: { title, artistName, releaseYear, releaseType: "Album", createdByUserId: request.userId },
    });
    await indexNewAlbum(album);
    await finish(album);
    res.status(201).json({ album });
  } catch (e) { next(e); }
});

// DELETE /api/album-requests/:id — admin: reject. Clears everyone's request
// for that album, since the queue shows them as one entry.
router.delete("/:id", requireAuth, requireAdmin, async (req, res, next) => {
  try {
    const r = await prisma.albumRequest.findUnique({ where: { id: req.params.id } });
    if (r) await prisma.$executeRaw`DELETE FROM "AlbumRequest" WHERE id = ${r.id} OR (lower(title) = lower(${r.title}) AND lower("artistName") = lower(${r.artistName}))`;
    res.json({ ok: true });
  } catch (e) { next(e); }
});

module.exports = router;
