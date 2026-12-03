// Daily "new question of the day" push. The question rolls over at 6am
// Pacific (the frontend's qotdDay), so once a minute this checks whether a
// new QOTD day has begun and, if it hasn't been announced yet, pushes every
// iOS device once.
//
// The last announced day is stored in the AppState table and claimed with a
// conditional UPDATE, so a restart or a second instance can't send it twice.
// If the server was down at 6am, it only catches up until 9am Pacific: after
// that the day is marked done silently rather than pinging people mid-afternoon.

const prisma = require("./prisma");
const { sendPushToAll } = require("./push");

const KEY = "qotdPushDay";
const LATE_CUTOFF_HOUR = 9;

function laParts(d) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" })
      .formatToParts(d).map((x) => [x.type, x.value])
  );
  return { date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) };
}

// Same rule as the frontend: the QOTD day is the Pacific date of (now - 6h).
function qotdDay(now = new Date()) {
  return laParts(new Date(now.getTime() - 6 * 3600 * 1000)).date;
}

async function tick() {
  try {
    const now = new Date();
    const day = qotdDay(now);
    const rows = await prisma.$queryRawUnsafe('SELECT "value" FROM "AppState" WHERE "key" = ?', KEY);
    if (!rows.length) {
      // First boot with this feature: start from today without sending.
      await prisma.$executeRawUnsafe('INSERT OR IGNORE INTO "AppState" ("key", "value") VALUES (?, ?)', KEY, day);
      return;
    }
    if (rows[0].value === day) return;
    const claimed = await prisma.$executeRawUnsafe('UPDATE "AppState" SET "value" = ? WHERE "key" = ? AND "value" <> ?', day, KEY, day);
    if (!claimed) return;
    const { hour } = laParts(now);
    if (hour >= LATE_CUTOFF_HOUR) { console.log("qotd push skipped (late):", day); return; }
    const sent = await sendPushToAll({
      title: "noteblock",
      body: "New question of the day ✨ tap to answer",
      data: { nbType: "qotd", nbRef: day },
    });
    console.log("qotd push sent:", day, sent);
  } catch (e) {
    console.error("qotd push error:", e.message);
  }
}

function startQotdPush() {
  setTimeout(tick, 15 * 1000);
  setInterval(tick, 60 * 1000).unref();
}

module.exports = { startQotdPush, qotdDay };
