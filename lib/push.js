// iOS push notifications via Apple Push Notification service (APNs).
//
// Talks to APNs directly over HTTP/2 with a token-based (.p8) key, so no
// third-party push service is involved. Configure in Render's Environment:
//
//   APNS_KEY_ID     10-char Key ID of the .p8 key (Apple Developer > Keys)
//   APNS_TEAM_ID    Apple Developer Team ID
//   APNS_KEY        full contents of the .p8 file (newlines may be written as \n)
//   APNS_BUNDLE_ID  optional, defaults to com.mynoteblock.app
//
// Without those it is a no-op, so deploying this before the key exists is safe.
// Every function here is best-effort and never throws: a push failing must never
// break the follow / comment / message that triggered it.

const http2 = require("http2");
const jwt = require("jsonwebtoken");
const prisma = require("./prisma");

const BUNDLE_ID = process.env.APNS_BUNDLE_ID || "com.mynoteblock.app";
const HOSTS = { production: "https://api.push.apple.com", sandbox: "https://api.sandbox.push.apple.com" };

function config() {
  const { APNS_KEY_ID, APNS_TEAM_ID, APNS_KEY } = process.env;
  if (!APNS_KEY_ID || !APNS_TEAM_ID || !APNS_KEY) return null;
  return { keyId: APNS_KEY_ID, teamId: APNS_TEAM_ID, key: APNS_KEY.replace(/\\n/g, "\n") };
}

// APNs provider tokens are valid for an hour and Apple throttles regenerating
// them too often, so reuse one for 50 minutes.
let cachedToken = null;
function providerToken(cfg) {
  const now = Math.floor(Date.now() / 1000);
  if (cachedToken && now - cachedToken.iat < 50 * 60) return cachedToken.token;
  const token = jwt.sign({ iss: cfg.teamId, iat: now }, cfg.key, { algorithm: "ES256", header: { alg: "ES256", kid: cfg.keyId } });
  cachedToken = { token, iat: now };
  return token;
}

// One HTTP/2 session per APNs host, reopened if it closes.
const sessions = {};
function session(host) {
  const s = sessions[host];
  if (s && !s.closed && !s.destroyed) return s;
  const ns = http2.connect(host);
  ns.on("error", () => { delete sessions[host]; });
  ns.on("close", () => { delete sessions[host]; });
  // Close the connection after 5 idle minutes; the next push reopens it.
  ns.setTimeout(5 * 60 * 1000, () => ns.close());
  sessions[host] = ns;
  return ns;
}

function sendOne(host, deviceToken, payload, cfg) {
  return new Promise((resolve) => {
    let req;
    try {
      req = session(host).request({
        ":method": "POST",
        ":path": `/3/device/${deviceToken}`,
        authorization: `bearer ${providerToken(cfg)}`,
        "apns-topic": BUNDLE_ID,
        "apns-push-type": "alert",
        "apns-priority": "10",
        "content-type": "application/json",
      });
    } catch (e) {
      return resolve({ status: 0, reason: e.message });
    }
    let status = 0;
    let body = "";
    req.setTimeout(10000, () => { req.close(); resolve({ status: 0, reason: "timeout" }); });
    req.on("response", (h) => { status = h[":status"]; });
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      let reason = "";
      try { reason = body ? JSON.parse(body).reason || "" : ""; } catch (_) {}
      resolve({ status, reason });
    });
    req.on("error", (e) => resolve({ status: 0, reason: e.message }));
    req.end(JSON.stringify(payload));
  });
}

// Send an alert to every iOS device registered to the user.
async function sendPushToUser(userId, { title, body, data = {}, threadId }) {
  const cfg = config();
  if (!cfg || !userId) return;
  try {
    const devices = await prisma.device.findMany({ where: { userId, platform: "ios" }, select: { id: true, token: true } });
    if (!devices.length) return;
    const payload = {
      aps: { alert: { title, body }, sound: "default", ...(threadId ? { "thread-id": threadId } : {}) },
      ...data,
    };
    await Promise.all(devices.map((d) => deliver(d, payload, cfg)));
  } catch (e) {
    console.error("push error:", e.message);
  }
}

// Send one payload to one device row, falling back to sandbox and pruning dead tokens.
async function deliver(d, payload, cfg) {
  // TestFlight / App Store builds use production APNs; a build run straight
  // from Xcode uses the sandbox, so fall back to it for those tokens.
  let r = await sendOne(HOSTS.production, d.token, payload, cfg);
  if (r.status === 400 && r.reason === "BadDeviceToken") r = await sendOne(HOSTS.sandbox, d.token, payload, cfg);
  // The app was deleted or the token is otherwise dead: stop sending to it.
  if (r.status === 410 || (r.status === 400 && (r.reason === "BadDeviceToken" || r.reason === "DeviceTokenNotForTopic"))) {
    await prisma.device.deleteMany({ where: { id: d.id } }).catch(() => {});
  } else if (r.status !== 200) {
    console.error("push failed:", r.status, r.reason);
  }
  return r.status === 200;
}

// Send the same alert to every registered iOS device, a batch at a time so a
// big broadcast doesn't open thousands of streams at once. Returns how many landed.
async function sendPushToAll({ title, body, data = {} }) {
  const cfg = config();
  if (!cfg) return 0;
  let sent = 0;
  try {
    const devices = await prisma.device.findMany({ where: { platform: "ios" }, select: { id: true, token: true } });
    const payload = { aps: { alert: { title, body }, sound: "default" }, ...data };
    for (let i = 0; i < devices.length; i += 50) {
      const results = await Promise.all(devices.slice(i, i + 50).map((d) => deliver(d, payload, cfg)));
      sent += results.filter(Boolean).length;
    }
  } catch (e) {
    console.error("push broadcast error:", e.message);
  }
  return sent;
}

const clip = (s, n = 140) => {
  const t = String(s || "").replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
};

async function actorName(actorId) {
  const u = await prisma.user.findUnique({ where: { id: actorId }, select: { username: true } }).catch(() => null);
  return u ? "@" + u.username : "someone";
}

// Push for an in-app notification. Only these types push. "like" is a heart on
// one of your posts; hearts on comments and frowns deliberately don't push.
// "album_added": an album you requested was approved (`text` is "Title by Artist").
async function pushForNotification({ recipientId, actorId, type, referenceId, text }) {
  if (!config() || !recipientId || recipientId === actorId) return;
  const PUSH_TYPES = ["follow", "comment", "reply", "mention", "like", "album_added"];
  if (!PUSH_TYPES.includes(type)) return;
  const who = await actorName(actorId);
  const lines = {
    follow: `${who} followed you`,
    comment: `${who} commented${text ? ": " + clip(text) : " on your post"}`,
    reply: `${who} replied${text ? ": " + clip(text) : " to your comment"}`,
    mention: `${who} mentioned you${text ? ": " + clip(text) : ""}`,
    like: `${who} liked your post`,
    album_added: `${text ? clip(text) : "An album you requested"} was added — rate it now`,
  };
  const username = who.startsWith("@") ? who.slice(1) : "";
  await sendPushToUser(recipientId, {
    title: "noteblock",
    body: lines[type],
    data: { nbType: type, nbRef: referenceId || "", nbUser: username },
  });
}

// Push for a direct message: one per message, grouped by conversation.
async function pushForMessage({ recipientId, senderId, conversationId, text }) {
  if (!config() || !recipientId || recipientId === senderId) return;
  const who = await actorName(senderId);
  await sendPushToUser(recipientId, {
    title: who,
    body: clip(text, 180),
    threadId: "dm-" + conversationId,
    data: { nbType: "dm", nbRef: conversationId, nbUser: who.startsWith("@") ? who.slice(1) : "" },
  });
}

module.exports = { sendPushToUser, sendPushToAll, pushForNotification, pushForMessage };
