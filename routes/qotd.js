const express = require("express");
const prisma = require("../lib/prisma");
const { requireAuth, optionalAuth } = require("../middleware/auth");
const { qotdLaunched, qotdVisibleTo, qotdLaunchDay } = require("../lib/qotdLaunch");
const { itemTraceDeletes } = require("../lib/itemCleanup");
const { notifyMentions } = require("../lib/notifyMentions");

const TEXT_MAX = 1000;
const router = express.Router();

// Shape a row the way the feed expects it.
function shape(r) {
  return {
    id: r.id,
    username: r.user ? r.user.username : null,
    albumId: r.albumId,
    questionText: r.questionText,
    text: r.text || "",
    date: r.createdAt,
    album: r.album || null,
  };
}

// GET /api/qotd?question=...  — answers, newest first.
// Without ?question returns the most recent across all questions.
// GET /api/qotd/status — whether QOTD is live (or visible to this caller, the
// admin before launch) and which day is day 1 of the first-week questions.
router.get("/status", optionalAuth, (req, res) => {
  res.json({ launched: qotdLaunched(), visible: qotdVisibleTo(req.userId), launchDay: qotdLaunchDay() });
});

router.get("/", optionalAuth, async (req, res, next) => {
  try {
    if (!qotdVisibleTo(req.userId)) return res.json({ items: [] });
    const question = req.query.question;
    const items = await prisma.qotdResponse.findMany({
      where: question ? { questionText: question } : {},
      orderBy: { createdAt: "desc" },
      take: 200,
      include: { user: { select: { username: true } }, album: true },
    });
    res.json({ items: items.map(shape) });
  } catch (e) { next(e); }
});

// GET /api/qotd/item/:id — one answer, for opening it from a push notification.
router.get("/item/:id", optionalAuth, async (req, res, next) => {
  try {
    if (!qotdVisibleTo(req.userId)) return res.status(404).json({ error: "Not found." });
    const row = await prisma.qotdResponse.findUnique({
      where: { id: req.params.id },
      include: { user: { select: { username: true } }, album: true },
    });
    if (!row) return res.status(404).json({ error: "Not found." });
    res.json({ item: shape(row) });
  } catch (e) { next(e); }
});

// POST /api/qotd  { albumId, questionText }
// One answer per user per question: answering again replaces the album
// rather than stacking duplicates, matching the unique index.
router.post("/", requireAuth, async (req, res, next) => {
  try {
    if (!qotdVisibleTo(req.userId)) return res.status(403).json({ error: "Question of the day isn't live yet." });
    const { albumId, questionText } = req.body;
    // Optional "say why" note.
    const text = typeof req.body.text === "string" ? req.body.text.trim().slice(0, TEXT_MAX) : "";
    if (typeof albumId !== "string" || typeof questionText !== "string" || !albumId || !questionText || questionText.length > 300) {
      return res.status(400).json({ error: "albumId and questionText required." });
    }
    const album = await prisma.album.findUnique({ where: { id: albumId } });
    if (!album) return res.status(404).json({ error: "Album not found." });

    // upsert, not find-then-create: a double-tap raced two creates into the
    // unique index and returned a 500.
    const row = await prisma.qotdResponse.upsert({
      where: { userId_questionText: { userId: req.userId, questionText } },
      update: { albumId, text: text || null },
      create: { userId: req.userId, albumId, questionText, text: text || null },
      include: { user: { select: { username: true } }, album: true },
    });

    if (text) notifyMentions(text, req.userId, row.id, { once: true });
    res.status(201).json({ item: shape(row) });
  } catch (e) { next(e); }
});

// DELETE /api/qotd/:id — own answers only.
router.delete("/:id", requireAuth, async (req, res, next) => {
  try {
    const row = await prisma.qotdResponse.findUnique({ where: { id: req.params.id } });
    if (!row) return res.status(404).json({ error: "Not found." });
    if (row.userId !== req.userId) return res.status(403).json({ error: "Not yours." });
    await prisma.$transaction([
      ...itemTraceDeletes([req.params.id]),
      prisma.qotdResponse.deleteMany({ where: { id: req.params.id } }),
    ]);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

module.exports = router;
