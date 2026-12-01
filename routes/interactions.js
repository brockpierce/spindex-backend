const express = require("express");
const prisma = require("../lib/prisma");
const { notifyMentions } = require("../lib/notifyMentions");
const { pushForNotification } = require("../lib/push");
const { requireAuth, optionalAuth } = require("../middleware/auth");
const { perUserLimiter } = require("../lib/rateLimit");
const { getBlockedIds, isBlockedBetween } = require("../lib/blocks");

const reactLimiter = perUserLimiter({ windowMs: 60 * 1000, max: 120, message: "You're reacting too fast." });
const commentLimiter = perUserLimiter({ windowMs: 60 * 1000, max: 30, message: "You're commenting too fast." });
const router = express.Router();

// Resolve the owner of a reactable/commentable target. `reviewId` is polymorphic
// (Review, TextPost, MixShare, SongReview, QotdResponse, Relisten, or a
// ReviewComment when liking a comment/reply), so check each.
async function resolveOwnerId(id) {
  const review = await prisma.review.findUnique({ where: { id }, select: { userId: true } }).catch(() => null);
  if (review) return review.userId;
  const tp = await prisma.textPost.findUnique({ where: { id }, select: { userId: true } }).catch(() => null);
  if (tp) return tp.userId;
  const ms = await prisma.mixShare.findUnique({ where: { id }, select: { userId: true } }).catch(() => null);
  if (ms) return ms.userId;
  const sr = await prisma.songReview.findUnique({ where: { id }, select: { userId: true } }).catch(() => null);
  if (sr) return sr.userId;
  const qr = await prisma.qotdResponse.findUnique({ where: { id }, select: { userId: true } }).catch(() => null);
  if (qr) return qr.userId;
  const rl = await prisma.relisten.findUnique({ where: { id }, select: { userId: true } }).catch(() => null);
  if (rl) return rl.userId;
  const cm = await prisma.reviewComment.findUnique({ where: { id }, select: { userId: true } }).catch(() => null);
  if (cm) return cm.userId;
  return null;
}

// ============================================================
// REACTIONS
// ============================================================

router.get("/reactions/:reviewId", async (req, res, next) => {
  try {
    const reactions = await prisma.reviewReaction.findMany({
      where: { reviewId: req.params.reviewId },
      include: { user: { select: { username: true } } },
    });
    const heart = reactions.filter((r) => r.kind === "heart").map((r) => r.user.username);
    const frown = reactions.filter((r) => r.kind === "frown").map((r) => r.user.username);
    res.json({ heart, frown });
  } catch (e) { next(e); }
});

router.put("/reactions/:reviewId", requireAuth, reactLimiter, async (req, res, next) => {
  try {
    const { reviewId } = req.params;
    const { kind } = req.body;
    if (!["heart", "frown"].includes(kind)) {
      return res.status(400).json({ error: "kind must be 'heart' or 'frown'" });
    }

    const ownerId = await resolveOwnerId(reviewId);
    if (!ownerId) return res.status(404).json({ error: "Post not found." });
    // A block (either direction) forbids reacting to that person's content.
    if (ownerId !== req.userId && await isBlockedBetween(req.userId, ownerId)) {
      return res.status(403).json({ error: "You can't react to this." });
    }

    const existing = await prisma.reviewReaction.findUnique({
      where: { reviewId_userId: { reviewId, userId: req.userId } },
    });

    if (existing) {
      if (existing.kind === kind) {
        await prisma.reviewReaction.delete({ where: { id: existing.id } });
      } else {
        await prisma.reviewReaction.update({ where: { id: existing.id }, data: { kind } });
      }
    } else {
      let created = true;
      try {
        await prisma.reviewReaction.create({ data: { reviewId, userId: req.userId, kind } });
      } catch (err) {
        // A double-tap races two creates; the loser hits the unique index.
        if (err.code !== "P2002") throw err;
        created = false;
      }

      // Notify the owner of whatever was reacted to (review, post, mix share,
      // song review or QOTD answer) — once per person per item, so toggling a
      // heart off and on doesn't send a fresh notification each time.
      try {
        // Liking a comment: point the notification at the post it's on, so
        // tapping it opens that thread (a bare comment id can't be opened).
        const comment = await prisma.reviewComment.findUnique({ where: { id: reviewId }, select: { reviewId: true } }).catch(() => null);
        const refId = comment ? comment.reviewId : reviewId;
        const notified = created && ownerId !== req.userId && await prisma.notification.findFirst({
          where: { recipientId: ownerId, actorId: req.userId, type: "reaction", referenceId: refId },
          select: { id: true },
        });
        if (created && ownerId !== req.userId && !notified) {
          await prisma.notification.create({
            data: {
              recipientId: ownerId,
              actorId: req.userId,
              type: "reaction",
              referenceId: refId,
            },
          });
          // Push only for a heart on a post — not on a comment, not a frown.
          if (!comment && kind === "heart") {
            pushForNotification({ recipientId: ownerId, actorId: req.userId, type: "like", referenceId: refId });
          }
        }
      } catch (notifErr) {
        console.error("reaction notification error:", notifErr.message);
      }
    }

    const reactions = await prisma.reviewReaction.findMany({
      where: { reviewId },
      include: { user: { select: { username: true } } },
    });
    const heart = reactions.filter((r) => r.kind === "heart").map((r) => r.user.username);
    const frown = reactions.filter((r) => r.kind === "frown").map((r) => r.user.username);
    res.json({ heart, frown });
  } catch (e) { next(e); }
});

// ============================================================
// COMMENTS
// ============================================================

function buildCommentTree(comments) {
  const map = {};
  const roots = [];
  comments.forEach((c) => {
    map[c.id] = {
      id: c.id,
      username: c.user.username,
      text: c.text,
      date: c.createdAt,
      parentId: c.parentId,
      replies: [],
    };
  });
  comments.forEach((c) => {
    if (c.parentId && map[c.parentId]) {
      map[c.parentId].replies.push(map[c.id]);
    } else {
      roots.push(map[c.id]);
    }
  });
  return roots;
}

router.get("/comments/:reviewId", optionalAuth, async (req, res, next) => {
  try {
    const comments = await prisma.reviewComment.findMany({
      where: { reviewId: req.params.reviewId },
      include: { user: { select: { username: true } } },
      orderBy: { createdAt: "asc" },
      take: 2000,
    });
    // Hide comments from users blocked in either direction.
    const blockedIds = await getBlockedIds(req.userId);
    const visible = blockedIds.length ? comments.filter((c) => !blockedIds.includes(c.userId)) : comments;
    res.json({ comments: buildCommentTree(visible) });
  } catch (e) { next(e); }
});

router.post("/comments/:reviewId", requireAuth, commentLimiter, async (req, res, next) => {
  try {
    const { reviewId } = req.params;
    const { text, parentId } = req.body;
    if (typeof text !== "string" || !text.trim()) {
      return res.status(400).json({ error: "Comment text required." });
    }
    if (text.length > 2000) {
      return res.status(400).json({ error: "Comments can be at most 2000 characters." });
    }

    // Allow comments on Review, TextPost, MixShare, SongReview, QotdResponse, and Relisten — look up all
    const review = await prisma.review.findUnique({ where: { id: reviewId } });
    const textPost = !review ? await prisma.textPost.findUnique({ where: { id: reviewId }, select: { id: true, userId: true } }) : null;
    const mixShare = !review && !textPost ? await prisma.mixShare.findUnique({ where: { id: reviewId }, select: { id: true, userId: true } }) : null;
    const songReview = !review && !textPost && !mixShare ? await prisma.songReview.findUnique({ where: { id: reviewId }, select: { id: true, userId: true } }).catch(() => null) : null;
    const qotdResponse = !review && !textPost && !mixShare && !songReview ? await prisma.qotdResponse.findUnique({ where: { id: reviewId }, select: { id: true, userId: true } }).catch(() => null) : null;
    const relisten = !review && !textPost && !mixShare && !songReview && !qotdResponse ? await prisma.relisten.findUnique({ where: { id: reviewId }, select: { id: true, userId: true } }).catch(() => null) : null;
    if (!review && !textPost && !mixShare && !songReview && !qotdResponse && !relisten) return res.status(404).json({ error: "Post not found." });
    const ownerId = review ? review.userId : (textPost ? textPost.userId : (mixShare ? mixShare.userId : (songReview ? songReview.userId : (qotdResponse ? qotdResponse.userId : relisten.userId))));

    // A block (either direction) forbids commenting on that person's content.
    if (ownerId && ownerId !== req.userId && await isBlockedBetween(req.userId, ownerId)) {
      return res.status(403).json({ error: "You can't comment on this." });
    }

    if (parentId) {
      const parent = await prisma.reviewComment.findUnique({ where: { id: parentId } });
      if (!parent || parent.reviewId !== reviewId) {
        return res.status(400).json({ error: "Invalid parent comment." });
      }
    }

    const comment = await prisma.reviewComment.create({
      data: {
        reviewId,
        userId: req.userId,
        text: text.trim(),
        parentId: parentId || null,
      },
      include: { user: { select: { username: true } } },
    });
    await notifyMentions(text, req.userId, reviewId);

    // Notify post owner
    try {
      if (ownerId !== req.userId) {
        await prisma.notification.create({
          data: {
            recipientId: ownerId,
            actorId: req.userId,
            type: parentId ? "reply" : "comment",
            referenceId: reviewId,
          },
        });
        pushForNotification({ recipientId: ownerId, actorId: req.userId, type: parentId ? "reply" : "comment", referenceId: reviewId, text: comment.text });
      }
      if (parentId) {
        const parentComment = await prisma.reviewComment.findUnique({ where: { id: parentId } });
        if (parentComment && parentComment.userId !== req.userId && parentComment.userId !== ownerId
            && !(await isBlockedBetween(req.userId, parentComment.userId))) {
          await prisma.notification.create({
            data: {
              recipientId: parentComment.userId,
              actorId: req.userId,
              type: "reply",
              referenceId: reviewId,
            },
          });
          pushForNotification({ recipientId: parentComment.userId, actorId: req.userId, type: "reply", referenceId: reviewId, text: comment.text });
        }
      }
    } catch (notifErr) {
      console.error("comment notification error:", notifErr.message);
    }

    res.status(201).json({
      comment: {
        id: comment.id,
        username: comment.user.username,
        text: comment.text,
        date: comment.createdAt,
        parentId: comment.parentId,
        replies: [],
      },
    });
  } catch (e) { next(e); }
});

// DELETE /api/interactions/comments/:commentId -- delete your own comment
router.delete("/comments/:commentId", requireAuth, async (req, res, next) => {
  try {
    const comment = await prisma.reviewComment.findUnique({ where: { id: req.params.commentId } });
    if (!comment) return res.status(404).json({ error: "Comment not found." });
    if (comment.userId !== req.userId) return res.status(403).json({ error: "Not your comment." });
    await prisma.$transaction([
      // Likes on a comment key off its id (no FK), so clear them with it.
      prisma.reviewReaction.deleteMany({ where: { reviewId: req.params.commentId } }),
      prisma.reviewComment.deleteMany({ where: { id: req.params.commentId } }),
    ]);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

module.exports = router;
