const express = require("express");
const prisma = require("../lib/prisma");
const { requireAuth } = require("../middleware/auth");
const { perUserLimiter } = require("../lib/rateLimit");
const { getBlockedIds, isBlockedBetween } = require("../lib/blocks");
const { pushForMessage } = require("../lib/push");
const { withCachedCover } = require("../lib/covercache");
const { embedAlbums } = require("../lib/mixShape");
const router = express.Router();

const sendLimiter = perUserLimiter({ windowMs: 60 * 1000, max: 30, message: "You're sending messages too fast." });

// --- Shared albums & mixes -------------------------------------------------
// A message can carry one album or album mix (attachType/attachId). Its text is
// the sender's note, or when they wrote none, an auto label like
// "shared an album: Loveless — My Bloody Valentine" — so older app builds,
// conversation previews and push alerts still read sensibly. Clients that
// render the card hide the auto label.
const ATTACH_TYPES = new Set(["album", "mix"]);
const SHARE_MAX_RECIPIENTS = 15;
const isAutoLabel = (t) => /^shared (an album|a mix): /.test(t || "");

function attachLabel(type, item) {
  if (type === "album") return `shared an album: ${item.title}${item.artistName ? " — " + item.artistName : ""}`;
  return `shared a mix: ${item.title}`;
}

// Resolve the cards for a page of messages: albums and mixes in two queries.
async function resolveAttachments(messages, viewerId) {
  const albumIds = [...new Set(messages.filter((m) => m.attachType === "album").map((m) => m.attachId))];
  const mixIds = [...new Set(messages.filter((m) => m.attachType === "mix").map((m) => m.attachId))];
  const out = {};
  if (albumIds.length) {
    const rows = await prisma.album.findMany({ where: { id: { in: albumIds } }, select: { id: true, title: true, artistName: true, coverArtUrl: true, releaseYear: true } });
    for (const a of rows) out["album:" + a.id] = withCachedCover(a);
  }
  if (mixIds.length) {
    const rows = await prisma.albumMix.findMany({
      where: { id: { in: mixIds } },
      include: { items: { orderBy: { position: "asc" } }, user: { select: { username: true } } },
    });
    for (const m of rows) {
      // A mix made private since it was shared shows as unavailable, except to its owner.
      if (m.isPublic === false && m.userId !== viewerId) continue;
      out["mix:" + m.id] = { id: m.id, title: m.title, owner: m.user ? m.user.username : null, count: m.items.length, albums: await embedAlbums(m.items.slice(0, 3)) };
    }
  }
  return out;
}

function shapeMessage(m, viewerId, attachments = {}) {
  const base = { id: m.id, text: m.text, senderUsername: m.sender.username, createdAt: m.createdAt, isOwn: m.senderId === viewerId };
  if (!m.attachType) return base;
  const data = attachments[m.attachType + ":" + m.attachId] || null;
  return {
    ...base,
    text: isAutoLabel(m.text) ? "" : m.text,
    attachment: { type: m.attachType, id: m.attachId, [m.attachType]: data },
  };
}

async function findOrCreateConversation(meId, otherId) {
  const existing = await prisma.conversation.findFirst({
    where: { AND: [{ participants: { some: { userId: meId } } }, { participants: { some: { userId: otherId } } }] },
    select: { id: true },
  });
  if (existing) return existing.id;
  const conv = await prisma.conversation.create({ data: { participants: { create: [{ userId: meId }, { userId: otherId }] } } });
  return conv.id;
}

// GET /api/messages/conversations — list all conversations for current user
router.get("/conversations", requireAuth, async (req, res, next) => {
  try {
    const participants = await prisma.conversationParticipant.findMany({
      where: { userId: req.userId },
      include: {
        conversation: {
          include: {
            participants: {
              include: { user: { select: { id: true, username: true, displayName: true, avatarUrl: true } } }
            },
            messages: {
              orderBy: { createdAt: "desc" },
              take: 1,
              include: { sender: { select: { username: true } } }
            }
          }
        }
      },
      orderBy: { conversation: { updatedAt: "desc" } }
    });

    const conversations = participants.map((p) => {
      const conv = p.conversation;
      const otherParticipant = conv.participants.find((cp) => cp.userId !== req.userId);
      const lastMessage = conv.messages[0] || null;
      const unread = lastMessage && p.lastReadAt
        ? new Date(lastMessage.createdAt) > new Date(p.lastReadAt) && lastMessage.sender?.username !== undefined && conv.participants.find(cp => cp.userId === req.userId) !== undefined
        : lastMessage && lastMessage.senderId !== req.userId && !p.lastReadAt;

      return {
        id: conv.id,
        otherUser: otherParticipant?.user || null,
        lastMessage: lastMessage ? { text: lastMessage.text, senderUsername: lastMessage.sender?.username, createdAt: lastMessage.createdAt } : null,
        unread: Boolean(lastMessage && lastMessage.senderId !== req.userId && (!p.lastReadAt || new Date(lastMessage.createdAt) > new Date(p.lastReadAt))),
        updatedAt: conv.updatedAt,
      };
    });

    // Hide conversations with users blocked in either direction.
    const blockedIds = await getBlockedIds(req.userId);
    const visible = blockedIds.length
      ? conversations.filter((c) => !c.otherUser || !blockedIds.includes(c.otherUser.id))
      : conversations;
    const unreadCount = visible.filter((c) => c.unread).length;
    res.json({ conversations: visible, unreadCount });
  } catch (e) { next(e); }
});

// POST /api/messages/conversations — start or get conversation with a user
router.post("/conversations", requireAuth, async (req, res, next) => {
  try {
    const { username } = req.body;
    if (!username) return res.status(400).json({ error: "username required." });

    const otherUser = await prisma.user.findFirst({ where: { username }, select: { id: true, username: true, displayName: true, avatarUrl: true } });
    if (!otherUser) return res.status(404).json({ error: "User not found." });
    if (otherUser.id === req.userId) return res.status(400).json({ error: "Cannot message yourself." });
    if (await isBlockedBetween(req.userId, otherUser.id)) {
      return res.status(403).json({ error: "You can't message this user." });
    }

    // Check if conversation already exists
    const existing = await prisma.conversation.findFirst({
      where: {
        AND: [
          { participants: { some: { userId: req.userId } } },
          { participants: { some: { userId: otherUser.id } } },
        ]
      },
      include: { participants: { include: { user: { select: { id: true, username: true, displayName: true, avatarUrl: true } } } } }
    });

    if (existing) return res.json({ conversation: { id: existing.id, otherUser } });

    const conv = await prisma.conversation.create({
      data: {
        participants: {
          create: [{ userId: req.userId }, { userId: otherUser.id }]
        }
      }
    });

    res.status(201).json({ conversation: { id: conv.id, otherUser } });
  } catch (e) { next(e); }
});

// GET /api/messages/conversations/:id — get messages in a conversation
router.get("/conversations/:id", requireAuth, async (req, res, next) => {
  try {
    const participant = await prisma.conversationParticipant.findUnique({
      where: { conversationId_userId: { conversationId: req.params.id, userId: req.userId } }
    });
    if (!participant) return res.status(403).json({ error: "Not in this conversation." });

    // The NEWEST page of messages (oldest-first for display). It used to be the
    // first 100 ever sent, so a thread past 100 stopped showing new messages.
    // ?before=<ISO time> pages back through older ones.
    const PAGE = 150;
    const before = req.query.before ? new Date(String(req.query.before)) : null;
    const newestFirst = await prisma.directMessage.findMany({
      where: { conversationId: req.params.id, ...(before && !isNaN(before) ? { createdAt: { lt: before } } : {}) },
      include: { sender: { select: { username: true } } },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: PAGE + 1,
    });
    const hasMore = newestFirst.length > PAGE;
    const messages = newestFirst.slice(0, PAGE).reverse();

    // Get other participant
    const allParticipants = await prisma.conversationParticipant.findMany({
      where: { conversationId: req.params.id },
      include: { user: { select: { id: true, username: true, displayName: true, avatarUrl: true } } }
    });
    const otherUser = allParticipants.find((p) => p.userId !== req.userId)?.user;

    // Mark as read
    await prisma.conversationParticipant.update({
      where: { conversationId_userId: { conversationId: req.params.id, userId: req.userId } },
      data: { lastReadAt: new Date() }
    });

    const attachments = await resolveAttachments(messages, req.userId);
    res.json({ messages: messages.map((m) => shapeMessage(m, req.userId, attachments)), hasMore, otherUser });
  } catch (e) { next(e); }
});

// POST /api/messages/conversations/:id — send a message
router.post("/conversations/:id", requireAuth, sendLimiter, async (req, res, next) => {
  try {
    const { text } = req.body;
    if (!text?.trim()) return res.status(400).json({ error: "Message text required." });
    if (text.length > 5000) return res.status(400).json({ error: "That message is too long." });

    const participant = await prisma.conversationParticipant.findUnique({
      where: { conversationId_userId: { conversationId: req.params.id, userId: req.userId } }
    });
    if (!participant) return res.status(403).json({ error: "Not in this conversation." });

    const others = await prisma.conversationParticipant.findMany({ where: { conversationId: req.params.id, userId: { not: req.userId } }, select: { userId: true } });
    if (others.length && await isBlockedBetween(req.userId, others[0].userId)) {
      return res.status(403).json({ error: "You can't message this user." });
    }

    const message = await prisma.directMessage.create({
      data: { conversationId: req.params.id, senderId: req.userId, text: text.trim() },
      include: { sender: { select: { username: true } } }
    });

    // Update conversation updatedAt
    await prisma.conversation.update({ where: { id: req.params.id }, data: { updatedAt: new Date() } });

    // Push to the other participant(s); fire-and-forget, never blocks the send.
    for (const o of others) pushForMessage({ recipientId: o.userId, senderId: req.userId, conversationId: req.params.id, text: message.text });

    res.status(201).json({ message: { id: message.id, text: message.text, senderUsername: message.sender.username, createdAt: message.createdAt, isOwn: true } });
  } catch (e) { next(e); }
});

// POST /api/messages/share  { usernames: [..], type: "album"|"mix", id, text? }
// Sends an album or mix to one or more people as a DM card, each in their own
// conversation (started if needed). Blocked or unknown usernames are skipped.
router.post("/share", requireAuth, sendLimiter, async (req, res, next) => {
  try {
    const { type, id } = req.body;
    const usernames = Array.isArray(req.body.usernames) ? [...new Set(req.body.usernames.filter((u) => typeof u === "string" && u))] : [];
    const note = typeof req.body.text === "string" ? req.body.text.trim().slice(0, 2000) : "";
    if (!ATTACH_TYPES.has(type) || typeof id !== "string" || !id) return res.status(400).json({ error: "type and id required." });
    if (!usernames.length) return res.status(400).json({ error: "Pick someone to send it to." });
    if (usernames.length > SHARE_MAX_RECIPIENTS) return res.status(400).json({ error: `You can send to up to ${SHARE_MAX_RECIPIENTS} people at once.` });

    const item = type === "album"
      ? await prisma.album.findUnique({ where: { id }, select: { id: true, title: true, artistName: true } })
      : await prisma.albumMix.findUnique({ where: { id }, select: { id: true, title: true, isPublic: true, userId: true } });
    if (!item || (type === "mix" && item.isPublic === false && item.userId !== req.userId)) {
      return res.status(404).json({ error: type === "album" ? "Album not found." : "Mix not found." });
    }
    const text = note || attachLabel(type, item);

    const users = await prisma.user.findMany({ where: { username: { in: usernames } }, select: { id: true, username: true } });
    const sent = [];
    for (const u of users) {
      if (u.id === req.userId) continue;
      if (await isBlockedBetween(req.userId, u.id)) continue;
      const conversationId = await findOrCreateConversation(req.userId, u.id);
      await prisma.directMessage.create({ data: { conversationId, senderId: req.userId, text, attachType: type, attachId: id } });
      await prisma.conversation.update({ where: { id: conversationId }, data: { updatedAt: new Date() } });
      pushForMessage({ recipientId: u.id, senderId: req.userId, conversationId, text });
      sent.push({ username: u.username, conversationId });
    }
    if (!sent.length) return res.status(400).json({ error: "Couldn't send to anyone you picked." });
    res.status(201).json({ sent });
  } catch (e) { next(e); }
});

// GET /api/messages/unread — unread count for nav badge
router.get("/unread", requireAuth, async (req, res, next) => {
  try {
    const participants = await prisma.conversationParticipant.findMany({
      where: { userId: req.userId },
      include: {
        conversation: {
          include: { messages: { orderBy: { createdAt: "desc" }, take: 1 } }
        }
      }
    });

    const unreadCount = participants.filter((p) => {
      const lastMsg = p.conversation.messages[0];
      return lastMsg && lastMsg.senderId !== req.userId && (!p.lastReadAt || new Date(lastMsg.createdAt) > new Date(p.lastReadAt));
    }).length;

    res.json({ unreadCount });
  } catch (e) { next(e); }
});

module.exports = router;
