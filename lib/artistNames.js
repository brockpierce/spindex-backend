/**
 * English display names for artists whose MusicBrainz name is in another
 * script ("カヒミ・カリィ" -> "Kahimi Karie", "坂本龍一" -> "Ryūichi Sakamoto").
 *
 * Album.artistName is never changed — it stays the MusicBrainz name, so search
 * by the native name keeps working and nothing that keys on artistName breaks.
 * The English name is only ADDED to responses as `artistNameEn` (see
 * lib/prisma.js), and the app shows it in place of the native name.
 *
 * Source: the ArtistAlias row MusicBrainz marks as the primary alias for
 * locale "en" (isPrimary). Filled by scripts/import-aliases.js --english-names,
 * and for albums added later by the live search, by queueEnglishName() below.
 *
 * The whole map lives in memory (one entry per non-Latin artist that has an
 * English name — a few thousand short strings) and is read synchronously, so
 * it costs nothing per album returned.
 */
let prisma = null; // set by init(); lib/prisma.js requires this file, so no top-level require
const english = new Map(); // native artistName -> English name

// Any letter that isn't Latin script (kana, kanji, hangul, Cyrillic, Greek…).
const NON_LATIN = /[^\p{Script=Latin}\P{L}]/u;
const isNonLatin = (name) => typeof name === "string" && NON_LATIN.test(name);

function englishNameFor(artistName) {
  if (!isNonLatin(artistName)) return null;
  return english.get(artistName) || null;
}

async function reload() {
  if (!prisma) return;
  try {
    const rows = await prisma.$queryRawUnsafe(
      'SELECT "artistName", "alias" FROM "ArtistAlias" WHERE "isPrimary" = 1 AND "locale" = \'en\''
    );
    english.clear();
    for (const r of rows) if (isNonLatin(r.artistName) && r.alias) english.set(r.artistName, r.alias);
    console.log(`artist English names loaded: ${english.size}`);
  } catch (e) {
    // Column missing before the schema guard ran, etc. — leave the map as is.
    console.error("artist English names load failed:", e.message);
  }
}

// English names MusicBrainz doesn't have, set by us. Applied on every boot
// (idempotent): stored as the artist's primary English alias, so it's shown,
// searchable, and opens the artist page like any MusicBrainz one.
// mbid = the MusicBrainz artist id (the alias table is keyed on it).
const MANUAL_ENGLISH_NAMES = [
  { artistName: "나의머리카락뭉치", en: "myhairball", mbid: "c3083750-67d6-40c4-8525-dca320af084c" },
];

async function applyManualNames() {
  for (const m of MANUAL_ENGLISH_NAMES) {
    try {
      await prisma.artistAlias.updateMany({
        where: { artistName: m.artistName, isPrimary: true, NOT: { alias: m.en } },
        data: { isPrimary: false },
      });
      await prisma.artistAlias.upsert({
        where: { musicbrainzArtistId_alias: { musicbrainzArtistId: m.mbid, alias: m.en } },
        create: { artistName: m.artistName, alias: m.en, locale: "en", musicbrainzArtistId: m.mbid, isPrimary: true },
        update: { artistName: m.artistName, locale: "en", isPrimary: true },
      });
      const all = await prisma.artistAlias.findMany({ where: { artistName: m.artistName }, select: { alias: true } });
      await setFtsAliases(prisma, m.artistName, all.map((a) => a.alias).join(" "));
    } catch (e) {
      console.error("manual English name failed for", m.artistName, "-", e.message);
    }
  }
}

function init(client) {
  prisma = client;
  applyManualNames().finally(reload);
  // Picks up rows the alias import script writes while the server is running.
  setInterval(reload, 30 * 60 * 1000).unref();
}

// ---- Live: fetch the English name for artists the live search just added ----
// MusicBrainz allows ~1 request/sec. These run one at a time, 1.5s apart, in
// the background, and fail soft. Each artist is tried at most once per boot.
const USER_AGENT = "noteblock/1.0 ( contact@mynoteblock.com )";
const queue = [];
const tried = new Set();
let running = false;

function queueEnglishName(artistName, artistMbid) {
  if (!isNonLatin(artistName) || !artistMbid) return;
  if (english.has(artistName) || tried.has(artistName)) return;
  tried.add(artistName);
  queue.push({ artistName, artistMbid });
  if (!running) drain();
}

async function drain() {
  running = true;
  while (queue.length) {
    const { artistName, artistMbid } = queue.shift();
    try { await fetchAndStore(artistName, artistMbid); }
    catch (e) { console.warn("English name fetch failed for", artistName, "-", e.message); }
    await new Promise((r) => setTimeout(r, 1500));
  }
  running = false;
}

async function fetchAndStore(artistName, mbid) {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), 7000);
  let data;
  try {
    const resp = await fetch(`https://musicbrainz.org/ws/2/artist/${mbid}?inc=aliases&fmt=json`, {
      signal: controller.signal,
      headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
    });
    if (!resp.ok) { try { await resp.body?.cancel(); } catch (_) {} return; }
    data = await resp.json();
  } finally { clearTimeout(t); }
  await saveAliases(prisma, artistName, mbid, data.aliases || []);
  const primary = pickEnglish(data.aliases || []);
  if (primary) english.set(artistName, primary);
}

// Set the search aliases on every album_fts row of one artist. album_fts.id is
// UNINDEXED, so "WHERE id IN (…)" scans all ~2.8M rows and holds the write lock
// long enough that other writes (the alias script, users' reviews) time out.
// A MATCH on the artistName column uses the full-text index; the equality
// check then keeps only exact-name rows.
async function setFtsAliases(db, artistName, aliasesText) {
  const phrase = 'artistName:"' + String(artistName).replace(/"/g, '""') + '"';
  try {
    await db.$executeRawUnsafe(
      'UPDATE album_fts SET aliases = ? WHERE rowid IN (SELECT rowid FROM album_fts WHERE album_fts MATCH ?) AND artistName = ?',
      aliasesText, phrase, artistName
    );
  } catch (e) {
    // e.g. a name with no searchable characters. Display still works; only
    // alias search for this artist is skipped.
    console.warn("album_fts alias update skipped for", artistName, "-", e.message);
  }
}

// The alias MusicBrainz marks primary for English, if any.
function pickEnglish(aliases) {
  const a = aliases.find((x) => x.locale === "en" && x.primary && x.name);
  return a ? a.name : null;
}

// Upsert every alias (so search matches them too) and set isPrimary on the
// English primary one. Also refreshes this artist's album_fts aliases column.
async function saveAliases(db, artistName, mbid, aliases) {
  // MusicBrainz can list the same name more than once (e.g. "Ryūichi Sakamoto"
  // as the English primary AND as a locale-less entry). One row per name, so
  // merge first: the English-primary entry wins, or a later duplicate would
  // overwrite its flag.
  const byName = new Map();
  for (const a of aliases) {
    if (!a.name) continue;
    const isPrimary = !!(a.primary && a.locale === "en");
    const prev = byName.get(a.name);
    if (!prev || (isPrimary && !prev.isPrimary) || (!prev.locale && a.locale && !prev.isPrimary)) {
      byName.set(a.name, { locale: a.locale || null, isPrimary });
    }
  }
  for (const [alias, { locale, isPrimary }] of byName) {
    await db.artistAlias.upsert({
      where: { musicbrainzArtistId_alias: { musicbrainzArtistId: mbid, alias } },
      create: { artistName, alias, locale, musicbrainzArtistId: mbid, isPrimary },
      update: { locale, isPrimary },
    });
  }
  if (aliases.length) {
    const joined = aliases.map((a) => a.name).filter(Boolean).join(" ");
    await setFtsAliases(db, artistName, joined);
  }
}

module.exports = { setFtsAliases, init, reload, englishNameFor, isNonLatin, queueEnglishName, saveAliases, pickEnglish };
