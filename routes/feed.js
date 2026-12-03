const express = require("express");
const { qotdVisibleTo } = require("../lib/qotdLaunch");
const prisma = require("../lib/prisma");
const { requireAuth } = require("../middleware/auth");
const { getBlockedIds } = require("../lib/blocks");
const router = express.Router();

// Cards only show the username. `user: true` loaded whole user rows, including
// avatar and profile-drawing image data, for every card.
const USERNAME = { select: { username: true } };

function cardFromReview(review) {
  return {
    itemType: "review",
    id: review.id,
    username: review.user.username,
    albumId: review.albumId,
    rating: review.rating,
    text: review.reviewText,
    favTrack: review.favTrack || null,
    leastFavTrack: review.leastFavTrack || null,
    date: review.createdAt,
  };
}

// A re-listen reposts as a review-style card so the client renders it with the
// existing review UI. Its own createdAt is the date, so re-listens surface as
// fresh activity (unlike an edited original review, which keeps its old date).
function cardFromRelisten(r) {
  return {
    itemType: "review",
    id: r.id,
    isRelisten: true,
    relistenNumber: r.number,
    username: r.user.username,
    albumId: r.albumId,
    rating: r.rating,
    text: r.review,
    favTrack: r.favoriteTrack || null,
    leastFavTrack: r.leastFavoriteTrack || null,
    date: r.createdAt,
  };
}

function cardFromTextPost(post) {
  return {
    itemType: "textpost",
    id: post.id,
    username: post.user.username,
    text: post.text,
    date: post.createdAt,
    // Metadata only — image bytes are never carried in the feed. The client
    // reserves layout space from these and fetches the actual images on open.
    imageCount: post.images ? post.images.length : 0,
    images: post.images || [],
  };
}

function cardFromMixShare(share) {
  return {
    itemType: "sharemix",
    id: share.id,
    username: share.user.username,
    mixId: share.mixId,
    mixType: share.mixType,
    caption: share.caption || "",
    date: share.createdAt,
  };
}

function cardFromQotd(r) {
  return {
    itemType: "qotd",
    id: r.id,
    username: r.user.username,
    albumId: r.albumId,
    questionText: r.questionText,
    text: r.text || "",
    date: r.createdAt,
  };
}

// GET /api/feed — personal feed (reviews + text posts from people you follow)
router.get("/", requireAuth, async (req, res, next) => {
  try {
    const userId = req.userId;
    const [follows, blockedIds] = await Promise.all([
      prisma.follow.findMany({ where: { followerId: userId } }),
      getBlockedIds(userId),
    ]);
    // Blocking severs follows, but filter defensively so a blocked user can
    // never surface in the feed even from stale state.
    const blockedSet = new Set(blockedIds);
    const followedIds = follows.map((f) => f.followedId).filter((id) => !blockedSet.has(id));

    // Your own question-of-the-day answers show in your feed too.
    const qotdIds = [...followedIds, userId];
    const [reviews, relistens, textPosts, mixShares, qotds] = await Promise.all([
      followedIds.length
        ? prisma.review.findMany({ where: { userId: { in: followedIds } }, include: { user: USERNAME }, orderBy: { createdAt: "desc" }, take: 50 })
        : [],
      followedIds.length
        ? prisma.relisten.findMany({ where: { userId: { in: followedIds } }, include: { user: USERNAME }, orderBy: { createdAt: "desc" }, take: 50 })
        : [],
      followedIds.length
        ? prisma.textPost.findMany({ where: { userId: { in: followedIds } }, include: { user: USERNAME, images: { select: { position: true, width: true, height: true }, orderBy: { position: "asc" } } }, orderBy: { createdAt: "desc" }, take: 50 })
        : [],
      followedIds.length
        ? prisma.mixShare.findMany({ where: { userId: { in: followedIds } }, include: { user: USERNAME }, orderBy: { createdAt: "desc" }, take: 20 })
        : [],
      qotdVisibleTo(userId)
        ? prisma.qotdResponse.findMany({ where: { userId: { in: qotdIds } }, include: { user: USERNAME }, orderBy: { createdAt: "desc" }, take: 30 })
        : [],
    ]);

    const feed = [
      ...reviews.map(cardFromReview),
      ...relistens.map(cardFromRelisten),
      ...textPosts.map(cardFromTextPost),
      ...mixShares.map(cardFromMixShare),
      ...qotds.map(cardFromQotd),
    ].sort((a, b) => new Date(b.date) - new Date(a.date)).slice(0, 50);

    res.json({ feed });
  } catch (e) { next(e); }
});

// GET /api/feed/public — everyone feed (reviews + text posts from anyone)
router.get("/public", requireAuth, async (req, res, next) => {
  try {
    const n = parseInt(req.query.limit, 10);
    const limit = Number.isFinite(n) && n > 0 ? Math.min(n, 100) : 25;
    // Cursor: only items strictly older than this. Ignored if unparseable, so
    // a malformed value returns the first page rather than erroring.
    const beforeRaw = req.query.before;
    const before = beforeRaw && !isNaN(new Date(beforeRaw)) ? new Date(beforeRaw) : null;
    const olderThan = before ? { createdAt: { lt: before } } : {};
    // Hide content from blocked users (both directions) from the everyone feed.
    const blockedIds = await getBlockedIds(req.userId);
    const notBlocked = blockedIds.length ? { userId: { notIn: blockedIds } } : {};

    const [reviews, relistens, textPosts, mixShares, qotds] = await Promise.all([
      prisma.review.findMany({
        // Written reviews only. `not: null` alone let empty strings through,
        // so a bare rating saved as "" still showed up in the everyone feed.
        where: { AND: [{ reviewText: { not: null } }, { reviewText: { not: "" } }, olderThan, notBlocked] },
        include: { user: USERNAME },
        orderBy: { createdAt: "desc" },
        take: limit,
      }),
      prisma.relisten.findMany({
        // Written re-listens only, same rule as reviews above.
        where: { AND: [{ review: { not: "" } }, olderThan, notBlocked] },
        include: { user: USERNAME },
        orderBy: { createdAt: "desc" },
        take: limit,
      }),
      prisma.textPost.findMany({
        where: { AND: [olderThan, notBlocked] },
        include: { user: USERNAME, images: { select: { position: true, width: true, height: true }, orderBy: { position: "asc" } } },
        orderBy: { createdAt: "desc" },
        take: limit,
      }),
      prisma.mixShare.findMany({
        where: { AND: [olderThan, notBlocked] },
        include: { user: USERNAME },
        orderBy: { createdAt: "desc" },
        take: limit,
      }),
      qotdVisibleTo(req.userId)
        ? prisma.qotdResponse.findMany({
            where: { AND: [olderThan, notBlocked] },
            include: { user: USERNAME },
            orderBy: { createdAt: "desc" },
            take: limit,
          })
        : [],
    ]);

    const merged = [
      ...reviews.map(cardFromReview),
      ...relistens.map(cardFromRelisten),
      ...textPosts.map(cardFromTextPost),
      ...mixShares.map(cardFromMixShare),
      ...qotds.map(cardFromQotd),
    ].sort((a, b) => new Date(b.date) - new Date(a.date));

    const feed = merged.slice(0, limit);
    // More may exist if the merge overflowed OR any single source came back
    // full. Checking only the merge stopped paging once older pages held only
    // reviews (reviews alone return exactly `limit`). null = end, so the client
    // stops offering "load more".
    const sourceFull = [reviews, relistens, textPosts, mixShares, qotds].some((rows) => rows.length === limit);
    const nextCursor = feed.length && (merged.length > limit || sourceFull)
      ? feed[feed.length - 1].date
      : null;

    res.json({ feed, nextCursor });
  } catch (e) { next(e); }
});

module.exports = router;
