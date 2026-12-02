// noteblock Pro — who can use which profile themes and accent colours.
//
//   free  default + web2003 themes, preset accent colours only
//   beta  accounts created before Pro launched: keep what they had at launch
//         (terminal, netscape, custom colours) for free, forever
//   pro   active subscription (or the admin): every theme, any colour, Pro badge
//
// Nothing is gated until PRO_LAUNCH_AT (an ISO date) is set in the environment —
// that's the launch switch, so this can ship ahead of the App Store release.
// Beta is derived from the signup date, so no one has to be tagged by hand.

const ADMIN_USER_ID = process.env.ADMIN_USER_ID || null;

function launchDate() {
  const raw = process.env.PRO_LAUNCH_AT;
  if (!raw) return null;
  const d = new Date(raw);
  return isNaN(d) ? null : d;
}
function proLaunched() {
  const d = launchDate();
  return !!d && d <= new Date();
}

const FREE_THEMES = new Set(["", "web2003"]);
const BETA_THEMES = new Set(["", "web2003", "terminal", "geocities"]);
// Must match ACCENTS in the app (lowercased).
const PRESET_ACCENTS = new Set(["#1e3a8a", "#3676c2", "#1e8e5a", "#1a8a8a", "#e0537a"]);

function isAdmin(user) { return !!ADMIN_USER_ID && user && user.id === ADMIN_USER_ID; }
// A real, active subscription (drives the Pro badge).
function hasActivePro(user) {
  return !!(user && user.proExpiresAt && new Date(user.proExpiresAt) > new Date());
}
function isBeta(user) {
  const d = launchDate();
  return !!(d && user && user.createdAt && new Date(user.createdAt) < d);
}
function tier(user) {
  if (isAdmin(user) || hasActivePro(user)) return "pro";
  if (isBeta(user)) return "beta";
  return "free";
}

function canUseTheme(user, theme) {
  if (!proLaunched()) return true; // before launch: everything works as it always has
  const t = tier(user);
  if (t === "pro") return true;
  return (t === "beta" ? BETA_THEMES : FREE_THEMES).has(theme || "");
}
function canUseAccent(user, accent) {
  if (!accent || !proLaunched()) return true;
  if (tier(user) !== "free") return true;
  return PRESET_ACCENTS.has(String(accent).toLowerCase());
}

// What visitors (and the owner) actually see: a lapsed subscriber's saved Pro
// theme/colour stays stored, falls back to default here, and comes back if they resubscribe.
function effectiveTheme(user) { return canUseTheme(user, user.profileTheme) ? (user.profileTheme || null) : null; }
function effectiveAccent(user) { return canUseAccent(user, user.accentColor) ? (user.accentColor || null) : null; }

function summary(user) {
  return {
    tier: tier(user),
    isPro: hasActivePro(user),
    isBeta: isBeta(user),
    proExpiresAt: user && user.proExpiresAt ? new Date(user.proExpiresAt).toISOString() : null,
    proLaunched: proLaunched(),
  };
}

module.exports = { proLaunched, hasActivePro, isBeta, tier, canUseTheme, canUseAccent, effectiveTheme, effectiveAccent, summary };
