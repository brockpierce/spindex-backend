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

// Pro-only extras that beta users don't inherit (they're new, so nobody had them).
const INFO_SKINS = new Set(["", "default", "menu", "hearts", "window", "sparkle"]);
// Free users pick from the classic seven. Anything else (the Pro moods, or a
// mood a Pro user typed themselves) needs Pro.
const FREE_MOODS = new Set(["chill", "flirty", "happy", "angry", "sad", "bored", "hyper"]);
const CUSTOM_MOOD_MAX = 40;
function canUseProExtra(user) { return !proLaunched() || tier(user) === "pro"; }
function canUseInfoSkin(user, skin) { return !skin || skin === "default" || canUseProExtra(user); }
function canUseMood(user, mood) { return !mood || FREE_MOODS.has(mood) || canUseProExtra(user); }
function effectiveInfoSkin(user) { return canUseInfoSkin(user, user.infoSkin) ? (user.infoSkin || null) : null; }
function effectiveMood(user) { return canUseMood(user, user.mood) ? (user.mood || null) : null; }

// Page background: the four preset colours are free; any other colour and an
// uploaded background image are Pro.
const PRESET_PAGE_BGS = new Set(["", "#f7f4ee", "#eceef1", "#fbeef2"]);
function canUsePageBg(user, bg) { return !bg || PRESET_PAGE_BGS.has(String(bg).toLowerCase()) || canUseProExtra(user); }
function effectivePageBg(user) { return canUsePageBg(user, user.pageBackground) ? (user.pageBackground || null) : null; }
function canUsePageImage(user) { return canUseProExtra(user); }

function summary(user) {
  return {
    tier: tier(user),
    isPro: hasActivePro(user),
    isBeta: isBeta(user),
    proExpiresAt: user && user.proExpiresAt ? new Date(user.proExpiresAt).toISOString() : null,
    proLaunched: proLaunched(),
  };
}

module.exports = { canUsePageBg, effectivePageBg, canUsePageImage, CUSTOM_MOOD_MAX, INFO_SKINS, canUseInfoSkin, canUseMood, effectiveInfoSkin, effectiveMood, proLaunched, hasActivePro, isBeta, tier, canUseTheme, canUseAccent, effectiveTheme, effectiveAccent, summary };
