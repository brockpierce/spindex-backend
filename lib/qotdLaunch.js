// Question of the day stays hidden until QOTD_LAUNCH_AT (an ISO date, set in
// Render's Environment) has passed — the switch to flip once the iOS update
// that has it is live. Until then only the admin sees or posts QOTD, so it can
// be tested without anyone else seeing it. Unset means "not launched".

const ADMIN_USER_ID = process.env.ADMIN_USER_ID || null;

function laDate(d) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit" })
      .formatToParts(d).map((x) => [x.type, x.value])
  );
  return `${p.year}-${p.month}-${p.day}`;
}

// The QOTD day rolls over at 6am Pacific: it's the Pacific date of (now - 6h).
// Must match qotdDay() in the frontend.
function qotdDay(now = new Date()) {
  return laDate(new Date(now.getTime() - 6 * 3600 * 1000));
}

function qotdLaunchAt() {
  const raw = process.env.QOTD_LAUNCH_AT;
  if (!raw) return null;
  const d = new Date(raw);
  return isNaN(d) ? null : d;
}
function qotdLaunched() {
  const d = qotdLaunchAt();
  return !!d && d <= new Date();
}
function qotdVisibleTo(userId) {
  return qotdLaunched() || (!!ADMIN_USER_ID && userId === ADMIN_USER_ID);
}
// The QOTD day the launch falls in: day 1 of the first-week picks.
function qotdLaunchDay() {
  const d = qotdLaunchAt();
  return d ? qotdDay(d) : null;
}

module.exports = { qotdDay, qotdLaunchAt, qotdLaunched, qotdVisibleTo, qotdLaunchDay };
