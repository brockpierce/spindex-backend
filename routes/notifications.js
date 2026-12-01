const express = require("express");
const prisma = require("../lib/prisma");
const { requireAuth } = require("../middleware/auth");
const { withCachedCover } = require("../lib/covercache");
const router = express.Router();

// GET /api/notifications — list current user's notifications (newest first)
router.get("/", requireAuth, async (req, res, next) => {
  try {
    const limit = Math.min(parseInt(req.query.limit, 10) || 50, 100);
    const notifications = await prisma.notification.findMany({
      where: { recipientId: req.userId },
      include: {
        actor: { select: { id: true, username: true, displayName: true, avatarUrl: true } },
      },
      orderBy: { createdAt: "desc" },
      take: limit,
    });

    // "album_added" points at an album, not a post — attach it so the app can
    // show the cover and title.
    const albumIds = [...new Set(notifications.filter((n) => n.type === "album_added" && n.referenceId).map((n) => n.referenceId))];
    const albums = albumIds.length
      ? await prisma.album.findMany({ where: { id: { in: albumIds } }, select: { id: true, title: true, artistName: true, releaseYear: true, coverArtUrl: true, musicbrainzId: true } })
      : [];
    const albumById = Object.fromEntries(albums.map((a) => [a.id, withCachedCover(a)]));

    const shaped = notifications.map((n) => ({
      id: n.id,
      type: n.type,
      actorUsername: n.actor.username,
      actorDisplayName: n.actor.displayName,
      referenceId: n.referenceId,
      ...(n.type === "album_added" ? { album: albumById[n.referenceId] || null } : {}),
      read: n.read,
      createdAt: n.createdAt,
    }));

    const unreadCount = await prisma.notification.count({
      where: { recipientId: req.userId, read: false },
    });

    res.json({ notifications: shaped, unreadCount });
  } catch (e) { next(e); }
});

// PUT /api/notifications/read — mark all as read
router.put("/read", requireAuth, async (req, res, next) => {
  try {
    await prisma.notification.updateMany({
      where: { recipientId: req.userId, read: false },
      data: { read: true },
    });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// PUT /api/notifications/:id/read — mark one as read
router.put("/:id/read", requireAuth, async (req, res, next) => {
  try {
    await prisma.notification.updateMany({
      where: { id: req.params.id, recipientId: req.userId },
      data: { read: true },
    });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

module.exports = router;
