// Daily "new question of the day" push. The question rolls over at 6am
// Pacific (the frontend's qotdDay), so once a minute this checks whether a
// new QOTD day has begun and, if it hasn't been announced yet, pushes every
// iOS device once.
//
// The last announced day is stored in the AppState table and claimed with a
// conditional UPDATE, so a restart or a second instance can't send it twice.
// If the server was down at 6am, it only catches up until 9am Pacific: after
// that the day is marked done silently rather than pinging people mid-afternoon.
//
// Launch: the moment QOTD_LAUNCH_AT passes, one alert goes out right away
// (whatever the hour), and that day counts as announced. From then on it's the
// daily 6am alert. The launch alert is recorded under its own key with the
// launch time, so it's sent once per launch date, never again on restarts.

const prisma = require("./prisma");
const { sendPushToAll } = require("./push");
const { qotdDay, qotdLaunchAt, qotdLaunched } = require("./qotdLaunch");

const KEY = "qotdPushDay";
const LAUNCH_KEY = "qotdLaunchPushed";
// A launch date further back than this (say, set long ago and the server was
// only now redeployed) is recorded without an alert.
const LAUNCH_GRACE_MS = 12 * 3600 * 1000;

const ALERT = { title: "noteblock", body: "New question of the day ✨ tap to answer" };

// Returns true if it handled (sent or recorded) the launch alert this tick.
async function launchTick(now, day) {
  const at = qotdLaunchAt();
  if (!at || at > now) return false;
  const stamp = at.toISOString();
  const rows = await prisma.$queryRawUnsafe('SELECT "value" FROM "AppState" WHERE "key" = ?', LAUNCH_KEY);
  if (rows.length && rows[0].value === stamp) return false;
  // Claim it: insert, or move an older launch stamp to this one.
  const claimed = rows.length
    ? await prisma.$executeRawUnsafe('UPDATE "AppState" SET "value" = ? WHERE "key" = ? AND "value" <> ?', stamp, LAUNCH_KEY, stamp)
    : await prisma.$executeRawUnsafe('INSERT OR IGNORE INTO "AppState" ("key", "value") VALUES (?, ?)', LAUNCH_KEY, stamp);
  if (!claimed) return false;
  // Today is now announced, so the daily check doesn't send a second alert.
  await prisma.$executeRawUnsafe('INSERT INTO "AppState" ("key", "value") VALUES (?, ?) ON CONFLICT("key") DO UPDATE SET "value" = excluded."value"', KEY, day);
  if (now - at > LAUNCH_GRACE_MS) { console.log("qotd launch alert skipped (launch date is old):", stamp); return true; }
  const sent = await sendPushToAll({ ...ALERT, data: { nbType: "qotd", nbRef: day } });
  console.log("qotd launch push sent:", day, sent);
  return true;
}
const LATE_CUTOFF_HOUR = 9;

function laHour(d) {
  return Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", hour: "2-digit", hourCycle: "h23" }).format(d));
}

async function tick() {
  try {
    const now = new Date();
    const day = qotdDay(now);
    if (await launchTick(now, day)) return;
    const rows = await prisma.$queryRawUnsafe('SELECT "value" FROM "AppState" WHERE "key" = ?', KEY);
    if (!rows.length) {
      // First boot with this feature: start from today without sending.
      await prisma.$executeRawUnsafe('INSERT OR IGNORE INTO "AppState" ("key", "value") VALUES (?, ?)', KEY, day);
      return;
    }
    if (rows[0].value === day) return;
    const claimed = await prisma.$executeRawUnsafe('UPDATE "AppState" SET "value" = ? WHERE "key" = ? AND "value" <> ?', day, KEY, day);
    if (!claimed) return;
    // Before QOTD launches the day is still marked, just never announced.
    if (!qotdLaunched()) return;
    if (laHour(now) >= LATE_CUTOFF_HOUR) { console.log("qotd push skipped (late):", day); return; }
    const sent = await sendPushToAll({ ...ALERT, data: { nbType: "qotd", nbRef: day } });
    console.log("qotd push sent:", day, sent);
  } catch (e) {
    console.error("qotd push error:", e.message);
  }
}

function startQotdPush() {
  setTimeout(tick, 15 * 1000);
  setInterval(tick, 60 * 1000).unref();
}

module.exports = { startQotdPush };
