const express = require("express");
const prisma = require("../lib/prisma");
const { requireAuth, optionalAuth } = require("../middleware/auth");
const { getBlockedIds } = require("../lib/blocks");
const { getCoverArtUrl } = require("../lib/coverart");
const { enrichInBackground } = require("../lib/discogs");
const { makeCoverHandler, withCachedCover, isCachedAsync } = require("../lib/covercache");
const { maybeFetch } = require("../lib/mbsearch");
const { englishNameFor } = require("../lib/artistNames");

// Rewrite an album's coverArtUrl to point at our disk-cache route (absolute URL)
// when the album has a musicbrainzId. Leaves manual covers / "none" / null alone.
// The cache route 302-redirects to the origin for not-yet-cached covers, so this
// never breaks rendering -- uncached covers still load, just via a redirect.
const router = express.Router();

// Admin check, shared with album requests.
const { requireAdmin } = require("../lib/requireAdmin");
const { indexNewAlbum } = require("../lib/ftsIndex");

// Words/patterns in titles that indicate a release we want to exclude
// entirely from search results -- bootlegs, live recordings, unofficial
// releases, date-stamped recordings, etc.
const EXCLUDE_TITLE_PATTERNS = [
  /\bbootleg\b/i,
  /\blive\b/i,
  /\brehearsal\b/i,
  /\bconcert\b/i,
  /\bin concert\b/i,
  /\bat the\b/i,
  /\bat [a-z]/i,
  /\bkaraoke\b/i,
  /^\d{4}[-/.]\d{2}[-/.]\d{2}/,
  /^\d{2}[-/.]\d{2}[-/.]\d{4}/,
  /\d{4}-\d{2}-\d{2}/,
  /:\s+[A-Z][a-z]+.*,/,
  /\bunofficial\b/i,
  /\bpirate\b/i,
  /\bdemo tape\b/i,
  /\bpromo\b/i,
  /\blive recording\b/i,
  /\blive at\b/i,
  /\blive in\b/i,
  /\blive from\b/i,
  /\brecorded live\b/i,
];

const EXCLUDE_TYPES = new Set(["Live", "Bootleg"]);

function shouldExclude(album) {
  if (EXCLUDE_TYPES.has(album.releaseType)) return true;
  return EXCLUDE_TITLE_PATTERNS.some((p) => p.test(album.title));
}

// Words in titles that suggest lower quality but we still show them,
// just deprioritised below proper studio albums and EPs.
const DEPRIORITIZE_PATTERNS = [
  /\bcompilation\b/i,
  /\btribute\b/i,
  /\bsampler\b/i,
  /\bcollection\b/i,
  /\bbest of\b/i,
  /\bgreatest hits\b/i,
  /\binstrumental version\b/i,
  /\bacoustic version\b/i,
  /various artists/i,
  /\banthology\b/i,
  /\bsingles\b/i,
  /\brarities\b/i,
];

function isDeprioritized(album) {
  if (album.releaseType === "Compilation") return true;
  return DEPRIORITIZE_PATTERNS.some((p) => p.test(album.title));
}

// GET /api/albums/by-artist/:artistName
// Returns all albums by an artist, sorted by release year.
router.get("/by-artist/:artistName", async (req, res, next) => {
  try {
    // Express has already decoded the param; decoding again threw URIError on
    // names containing "%" (e.g. "100% Pure").
    let artistName = req.params.artistName;

    // Find albums matching this exact artistName (case-sensitive on SQLite)
    let albums = await prisma.album.findMany({
      where: { artistName },
      orderBy: [{ releaseYear: "asc" }, { title: "asc" }],
    });
    // Opened by the English display name ("Kahimi Karie") — the albums are
    // stored under the MusicBrainz name ("カヒミ・カリィ"). Resolve via the alias.
    if (!albums.length) {
      const hit = await prisma.artistAlias.findFirst({
        where: { alias: artistName, isPrimary: true },
        select: { artistName: true },
      });
      if (hit && hit.artistName !== artistName) {
        artistName = hit.artistName;
        albums = await prisma.album.findMany({
          where: { artistName },
          orderBy: [{ releaseYear: "asc" }, { title: "asc" }],
        });
      }
    }

    // Also fetch English aliases for this artist
    const aliases = await prisma.artistAlias.findMany({
      where: { artistName, locale: "en" },
      select: { alias: true },
      distinct: ["alias"],
      take: 5,
    });

    res.json({ albums, artistName, artistNameEn: englishNameFor(artistName), aliases: aliases.map((a) => a.alias) });
  } catch (e) { next(e); }
});

// GET /api/albums/trending -- curated list of featured albums
const CURATED_TRENDING_IDS = [
  "nirosta-my-skyscraper",      // MY SKYSCRAPER - Nirosta Steel
  "cmr6y5svsiouw4tlqfgyan220", // you seem pretty sad for a girl so in love - Olivia Rodrigo
  "cmr6y4umrhw404tlqq6pozq4m", // U - underscores
  "cmr6y6xbrjn164tlqesf4mcad", // Magazine - YHWH Nailgun
  "cmr6y6sdrjir74tlqtyutyd3g", // Terrified . - fakemink
  "cmr6y6qx5jhbn4tlqj84dicy6", // Detour - Kim Petras
  "cmr6y58qmi80s4tlq4m9v9n5s", // Beauty Land - Greg Mendez
  "cmr6y5mh2ijjz4tlql558m132", // Forever - Hekt
  "cmr6xbsbisnvr4tlqi4tegfh9", // Ricky Music - Porches
  "cmr6xjgshzgi24tlqp4ryy41b", // Warm Chris - Aldous Harding
  "cmr6wi1w50xv94tlq8plkx96h", // Transatlanticism - Death Cab for Cutie
];

router.get("/trending", async (req, res, next) => {
  try {
    // Admin-curated featured albums, newest featured first. Until an admin has
    // featured anything, fall back to the curated default list so the browse
    // showcase is never empty. `featured` tells the client which ids are truly
    // admin-featured (so the admin toggle reflects real state, not the fallback).
    const featuredRows = await prisma.featuredAlbum.findMany({
      orderBy: { createdAt: "desc" },
      include: { album: true },
    });
    const featured = featuredRows.map((f) => f.albumId);
    let albums;
    if (featuredRows.length) {
      albums = featuredRows.map((f) => f.album).filter(Boolean);
    } else {
      const rows = await prisma.album.findMany({ where: { id: { in: CURATED_TRENDING_IDS } } });
      albums = CURATED_TRENDING_IDS.map((id) => rows.find((a) => a.id === id)).filter(Boolean);
    }
    res.json({ albums: albums.map(withCachedCover), featured });
  } catch (e) { next(e); }
});


router.get("/", async (req, res) => {
  // ?search=a&search=b arrives as an array; .trim() on it used to hang the request.
  const search = typeof req.query.search === "string" ? req.query.search.trim().slice(0, 200) : "";
  // A common word ("the", "a", "love") matches tens or hundreds of thousands of
  // the ~2.8M albums, and sorting them all by popularity took 30-40s — tying up
  // the database so every other search queued behind it (typing "the beatles"
  // searches "the" first). Only the first N index matches are ranked. Measured
  // on the full catalog: "the" 29s -> 0.24s, and the top 20 results were
  // unchanged for every real search checked (radiohead, love, blue, kid a...).
  const FTS_CANDIDATE_CAP = 5000;
  const limit = Math.min(parseInt(req.query.limit, 10) || 50, 100);

  let raw = [];

  if (search) {
    try {
      // Sanitise for FTS5. Anything that isn't a letter, number or space is
      // QUERY SYNTAX to fts5 -- "Mr. Brightside" and "Hello, Goodbye" both
      // threw `fts5: syntax error near ","`. Tokens are quoted so they're
      // matched literally and never read as AND/OR/NOT/NEAR operators. Only
      // the last token gets a prefix * so partial typing still matches.
      const ftsTokens = search.replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter(Boolean);
      // A one-letter prefix after other words ("kid a"*) gathers every word
      // starting with that letter and took seconds; matched exactly it's
      // instant and still finds Kid A. A lone letter keeps its prefix.
      const ftsQuery = ftsTokens
        .map((t, i) => (i === ftsTokens.length - 1 && !(ftsTokens.length > 1 && t.length === 1) ? `"${t}"*` : `"${t}"`))
        .join(" ");
      const ftsResults = ftsTokens.length ? await prisma.$queryRawUnsafe(`
        SELECT a.id, a.title, a.artistName, a.releaseYear, a.releaseType,
               a.coverArtUrl, a.musicbrainzId, a.mbRatingCount,
               (SELECT GROUP_CONCAT(al.alias, '|||') FROM ArtistAlias al WHERE al.artistName = a.artistName) as _aliases
        FROM (SELECT id FROM album_fts WHERE album_fts MATCH ? LIMIT ${FTS_CANDIDATE_CAP}) f
        INNER JOIN Album a ON a.id = f.id
        ORDER BY a.mbRatingCount DESC
        LIMIT ?
      `, ftsQuery, limit * 3) : [];
      raw = ftsResults;
    } catch (ftsErr) {
      console.error("FTS search failed, falling back:", ftsErr.message);
      raw = [];
    }
    // Manually added albums by ID — avoids full table scan on 2.6M rows.
    // Add new IDs here when albums are manually created.
    const MANUAL_ALBUM_IDS = [
      'cmrb6ashp0000um6rlkdro0wo', // Adult Friend Finder - Adult Friend Finder
      'cmrb6cy240002um6rn0it2fw6', // This Is My Second Rodeo - Holidays in United States
      'cmrb6dsrv0003um6r3jxqqb5h', // Holidays in United States - Holidays in United States
      'cmrb6fpmk0004um6rzjbazp18', // Songs at West End Prep - Tal Castle
      'cmrbh1w3e0000bp0dkzogpqqx', // The Promontory - Eyecandy
    ];
    try {
      const manualAlbums = await prisma.album.findMany({
        where: { id: { in: MANUAL_ALBUM_IDS } },
        select: { id: true, title: true, artistName: true, releaseYear: true, releaseType: true, coverArtUrl: true, musicbrainzId: true, mbRatingCount: true },
      });
      const sl = search.toLowerCase();
      // Store matched manual albums separately — merged after scoring so they
      // always appear regardless of mbRatingCount score
      raw._manualMatches = manualAlbums.filter((a) =>
        a.title.toLowerCase().includes(sl) || a.artistName.toLowerCase().includes(sl)
      );
    } catch (e) { raw._manualMatches = []; }

    // Live MusicBrainz fallback: fire only when local has no strong title match
    // for the term (so it catches new albums even by artists already in-catalog).
    // Fails soft -- never blocks or breaks local search.
    try {
      const localRows = Array.isArray(raw) ? raw.slice() : [];
      if (raw && raw._manualMatches) localRows.push(...raw._manualMatches);
      const fetched = await maybeFetch(search, localRows);
      if (fetched && fetched.length) {
        const manual = raw._manualMatches || [];
        raw = raw.concat(fetched);
        raw._manualMatches = manual;
      }
    } catch (mbErr) {
      console.warn("MB fallback error (ignored):", mbErr.message);
    }
  } else {
    raw = await prisma.album.findMany({
      take: limit,
      orderBy: [{ mbRatingCount: "desc" }],
    });
  }

  if (!search) return res.json({ albums: raw.map(withCachedCover) });

  const s = search.toLowerCase();
  const scored = raw
    .filter((a) => !shouldExclude(a))
    .map((a) => {
      let score = 0;
      const title = (a.title || "").toLowerCase();
      const artist = (a.artistName || "").toLowerCase();
      const aliases = ((a._aliases || "").toLowerCase()).split("|||").filter(Boolean);

      // Artist name matching -- by far the strongest signal
      if (artist === s) score += 300;
      else if (artist.startsWith(s)) score += 200;
      else if (artist.includes(s)) score += 100;

      // Alias matching -- treats a strong alias hit as if the artist matched,
      // but weighted a hair lower since aliases can be fuzzier.
      let bestAliasScore = 0;
      for (const al of aliases) {
        if (al === s) { bestAliasScore = Math.max(bestAliasScore, 260); break; }
        if (al.startsWith(s)) bestAliasScore = Math.max(bestAliasScore, 170);
        else if (al.includes(s)) bestAliasScore = Math.max(bestAliasScore, 80);
      }
      score += bestAliasScore;

      // Consider the artist "matching" if either the primary name or an alias
      // includes the search string -- lets the title-scoring below fire on
      // romanized queries too.
      const artistMatches = artist.includes(s) || aliases.some((al) => al.includes(s));

      // Title matching -- only boost if artist also matches
      // This prevents "The Beatles Story" outranking Abbey Road
      if (title === s) score += artistMatches ? 80 : 20;
      else if (title.startsWith(s)) score += artistMatches ? 40 : 10;
      else if (title.includes(s)) score += artistMatches ? 20 : 5;

      // If search term is in title but artist doesn't match at all,
      // heavily penalize -- these are usually compilations or tributes
      if (!artistMatches && (title.includes(s))) score -= 60;

      if (a.releaseType === "Album") score += 20;
      else if (a.releaseType === "EP") score += 10;
      if (isDeprioritized(a)) score -= 30;
      if (a.mbRatingCount) score += Math.min(a.mbRatingCount, 200) * 0.1;
      return { ...a, _score: score };
    });

  scored.sort((a, b) => b._score - a._score);
  // Raw-SQL rows skip the Prisma extension that adds artistNameEn, so add it here.
  const sliced = scored.slice(0, limit).map(({ _score, _aliases, ...rest }) => ({
    ...rest, artistNameEn: rest.artistNameEn !== undefined ? rest.artistNameEn : englishNameFor(rest.artistName),
  }));

  // Append manual albums that matched but weren't in FTS results
  const manualMatches = (raw._manualMatches || []);
  // Dedup by id in case FTS index has duplicate entries
  const seen = new Set();
  const deduped = sliced.filter((r) => { if (seen.has(r.id)) return false; seen.add(r.id); return true; });
  const dedupdIds = new Set(deduped.map((r) => r.id));
  const extraManual = manualMatches.filter((r) => !dedupdIds.has(r.id));

  res.json({ albums: [...extraManual, ...deduped].map(withCachedCover) });
});

// GET /api/covers/:mbid  -- serve a disk-cached album cover (falls back to CAA)
const coverHandler = makeCoverHandler(async (mbid) => {
  // Use the album's already-resolved coverArtUrl (proven to work), looking it
  // up by musicbrainzId. Fall back to the deterministic release-group URL if
  // the row somehow has no stored url yet.
  try {
    const album = await prisma.album.findFirst({
      where: { musicbrainzId: mbid },
      select: { coverArtUrl: true },
    });
    if (album && album.coverArtUrl && album.coverArtUrl !== "none") {
      return album.coverArtUrl.replace("http://", "https://");
    }
    // Only albums we know about are stored on disk. Anything else still gets a
    // cover via redirect, but can't be used to fill the disk id by id.
    if (!album) return { url: `https://coverartarchive.org/release-group/${mbid}/front-500`, cache: false };
  } catch (e) { /* fall through */ }
  return `https://coverartarchive.org/release-group/${mbid}/front-500`;
});
router.get("/covers/:mbid", coverHandler);

// GET /api/albums/:id/tags -- read-only, public
// Defined BEFORE /:id so Express matches this more specific route first.
// GET /api/albums/:id/listeners — everyone who's logged this album: reviewers
// (with their score) first, newest first, then people who only marked it
// listened (rating null). One entry per person.
router.get("/:id/listeners", optionalAuth, async (req, res, next) => {
  try {
    const albumId = req.params.id;
    const blocked = req.userId ? await getBlockedIds(req.userId) : [];
    const notBlocked = blocked.length ? { userId: { notIn: blocked } } : {};
    const [reviews, listened] = await Promise.all([
      prisma.review.findMany({
        where: { albumId, ...notBlocked },
        select: { userId: true, rating: true, user: { select: { username: true } } },
        orderBy: { createdAt: "desc" },
        take: 60,
      }),
      prisma.listenStatus.findMany({
        where: { albumId, status: "listened", ...notBlocked },
        select: { userId: true, user: { select: { username: true } } },
        orderBy: { createdAt: "desc" },
        take: 60,
      }),
    ]);
    const seen = new Set();
    const listeners = [];
    for (const r of reviews) {
      if (!r.user || seen.has(r.userId)) continue;
      seen.add(r.userId);
      listeners.push({ username: r.user.username, rating: r.rating });
    }
    for (const l of listened) {
      if (!l.user || seen.has(l.userId)) continue;
      seen.add(l.userId);
      listeners.push({ username: l.user.username, rating: null });
    }
    res.json({ listeners: listeners.slice(0, 60) });
  } catch (e) { next(e); }
});

router.get("/:id/tags", async (req, res, next) => {
  try {
    const rows = await prisma.albumTag.findMany({
      where: { albumId: req.params.id },
      select: { tag: true },
      orderBy: { tag: "asc" },
    });
    res.json({ tags: rows.map((r) => r.tag) });
  } catch (e) { next(e); }
});

// PUT /api/albums/:id/tags -- replace the tag list for one album.
// Admin-only. Body: { tags: string[] }
router.put("/:id/tags", requireAuth, requireAdmin, async (req, res, next) => {
  try {
    const { id } = req.params;
    const incoming = Array.isArray(req.body.tags) ? req.body.tags : [];

    // Normalize: trim + lowercase, drop empties, cap length at 30, dedupe
    const normalized = [...new Set(
      incoming
        .filter((t) => typeof t === "string")
        .map((t) => t.trim().toLowerCase())
        .filter((t) => t.length > 0 && t.length <= 30)
    )];

    // Confirm album exists so we return 404 instead of silently doing nothing
    const album = await prisma.album.findUnique({ where: { id }, select: { id: true } });
    if (!album) return res.status(404).json({ error: "Album not found." });

    // Replace: delete existing, insert new. In a transaction so we don't
    // end up with a half-applied list on failure.
    await prisma.$transaction([
      prisma.albumTag.deleteMany({ where: { albumId: id } }),
      ...normalized.map((tag) =>
        prisma.albumTag.create({
          data: { albumId: id, tag, createdByUserId: req.userId },
        })
      ),
    ]);

    res.json({ tags: normalized });
  } catch (e) { next(e); }
});

// POST /api/albums/:id/feature -- admin only. Add an album to the browse
// "trending" showcase. Idempotent (upsert), so re-featuring is harmless.
router.post("/:id/feature", requireAuth, requireAdmin, async (req, res, next) => {
  try {
    const album = await prisma.album.findUnique({ where: { id: req.params.id }, select: { id: true } });
    if (!album) return res.status(404).json({ error: "Album not found." });
    await prisma.featuredAlbum.upsert({
      where: { albumId: album.id },
      update: {},
      create: { albumId: album.id },
    });
    res.json({ ok: true, featured: true });
  } catch (e) { next(e); }
});

// DELETE /api/albums/:id/feature -- admin only. Remove an album from the
// browse showcase. deleteMany so removing a non-featured album is a no-op.
router.delete("/:id/feature", requireAuth, requireAdmin, async (req, res, next) => {
  try {
    await prisma.featuredAlbum.deleteMany({ where: { albumId: req.params.id } });
    res.json({ ok: true, featured: false });
  } catch (e) { next(e); }
});

// GET /api/albums/:id
// Resolves cover art lazily on first view -- see lib/coverart.js for why.
// GET /api/albums/batch?ids=a,b,c
// One request for many albums. Replaces the frontend's per-album loop, which
// was firing ~30 requests per feed load. MUST stay above the "/:id" route
// below, or Express will match "batch" as an album id.
router.get("/batch", async (req, res, next) => {
  try {
    const ids = String(req.query.ids || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 100);
    if (!ids.length) return res.json({ albums: [] });
    const albums = await prisma.album.findMany({ where: { id: { in: ids } } });
    res.json({ albums });
  } catch (e) { next(e); }
});

const noneRechecked = new Map(); // albumId -> last recheck time
const NONE_RECHECK_MS = 7 * 24 * 3600 * 1000;
function shouldRecheckNone(id) {
  const last = noneRechecked.get(id);
  if (last && Date.now() - last < NONE_RECHECK_MS) return false;
  if (noneRechecked.size > 20000) noneRechecked.clear();
  noneRechecked.set(id, Date.now());
  return true;
}

router.get("/:id", async (req, res) => {
  const album = await prisma.album.findUnique({ where: { id: req.params.id } });
  if (!album) return res.status(404).json({ error: "Album not found." });

  // Lazily enrich Discogs tags + a fallback cover on first view. Fire-and-forget,
  // once-per-album, one at a time server-wide — never blocks the response or
  // storms outbound requests. No-op unless DISCOGS_TOKEN is set.
  enrichInBackground(album.id);

  // Self-heal albums wrongly stored as "none": recheck in the background, at
  // most once a week per album per server, and store the cover if found.
  if (album.coverArtUrl === "none" && album.musicbrainzId && shouldRecheckNone(album.id)) {
    getCoverArtUrl(album.musicbrainzId).then(async (r) => {
      if (r && r.confirmed && r.url) {
        await prisma.album.update({ where: { id: album.id }, data: { coverArtUrl: r.url } }).catch(() => {});
      }
    }).catch(() => {});
  }

  // Already on our disk: serve that, don't ask the archive (whose "no cover"
  // answer would hide a cover that's right here).
  if (!album.coverArtUrl && album.musicbrainzId && (await isCachedAsync(album.musicbrainzId))) {
    return res.json({ album: withCachedCover(album) });
  }

  if (!album.coverArtUrl && album.musicbrainzId) {
    // Give the archive a short window to answer. If it does, the viewer gets
    // the cover straight away. If it doesn't, respond WITHOUT it and let the
    // lookup finish in the background — blocking here for seconds is what was
    // stalling the event loop and failing Render's 5s health check.
    const lookup = getCoverArtUrl(album.musicbrainzId);

    // Only a definitive answer is stored. A transient failure leaves
    // coverArtUrl null so a later view retries. Nothing is ever deleted.
    const persist = async (result) => {
      if (!result || !result.confirmed) return null;
      try {
        return await prisma.album.update({
          where: { id: album.id },
          data: { coverArtUrl: result.url || "none" },
        });
      } catch (e) {
        console.warn("cover persist failed for", album.id, e.message);
        return null;
      }
    };

    const TIMEBOX_MS = 800;
    const raced = await Promise.race([
      lookup.then((r) => ({ done: true, result: r })).catch(() => ({ done: true, result: null })),
      new Promise((resolve) => setTimeout(() => resolve({ done: false }), TIMEBOX_MS)),
    ]);

    if (raced.done) {
      const updated = await persist(raced.result);
      return res.json({ album: updated ? withCachedCover(updated) : album });
    }

    // Too slow — respond now, finish in the background. The next viewer of
    // this album gets the cover.
    lookup.then(persist).catch(() => {});
    return res.json({ album });
  }

  res.json({ album: withCachedCover(album) });
});

// POST /api/albums/admin-add
router.post("/admin-add", requireAuth, requireAdmin, async (req, res, next) => {
  try {
    let { title, artistName, releaseYear, releaseType, coverArtUrl, musicbrainzId } = req.body;
    title = (title || "").trim();
    artistName = (artistName || "").trim();
    coverArtUrl = (coverArtUrl || "").trim() || null;
    musicbrainzId = (musicbrainzId || "").trim() || null;
    if (!title || !artistName) {
      return res.status(400).json({ error: "Title and artist name are required." });
    }
    if (musicbrainzId) {
      const existing = await prisma.album.findUnique({ where: { musicbrainzId } });
      if (existing) return res.json({ album: existing, existed: true });
    }
    if (musicbrainzId && !coverArtUrl) {
      try {
        const result = await getCoverArtUrl(musicbrainzId);
        if (result && result.confirmed && result.url) coverArtUrl = result.url;
      } catch (e) {}
    }
    const album = await prisma.album.create({
      data: {
        title, artistName,
        releaseYear: releaseYear ? parseInt(releaseYear, 10) || null : null,
        releaseType: releaseType || "Album",
        coverArtUrl: coverArtUrl || null,
        musicbrainzId: musicbrainzId || null,
        createdByUserId: req.userId,
      },
    });
    await indexNewAlbum(album);
    res.json({ album });
  } catch (e) { next(e); }
});

// POST /api/albums
// Manual album creation for anything MusicBrainz doesn't have. Admin only:
// users ask for missing albums through /api/album-requests instead.
router.post("/", requireAuth, requireAdmin, async (req, res, next) => {
  try {
    const { title, artistName, releaseYear, releaseType } = req.body;
    if (!title || !artistName) {
      return res.status(400).json({ error: "Title and artist name are required." });
    }

    const album = await prisma.album.create({
      data: {
        title,
        artistName,
        releaseYear: releaseYear || null,
        releaseType: releaseType || "Album",
        createdByUserId: req.userId,
      },
    });

    // Insert into FTS index so the album is immediately searchable.
    // Aliases are empty for manually added albums; they can be added later
    // if the artist alias import runs and finds a match.
    await indexNewAlbum(album);

    res.status(201).json({ album });
  } catch (e) { next(e); }
});

// PUT /api/albums/:id/cover -- admin only, stores a base64 data URL as cover art
router.put("/:id/cover", requireAuth, requireAdmin, async (req, res, next) => {
  try {
    const { coverDataUrl } = req.body;
    if (!coverDataUrl || !coverDataUrl.startsWith("data:image/")) {
      return res.status(400).json({ error: "Valid image data URL required." });
    }
    const album = await prisma.album.update({
      where: { id: req.params.id },
      data: { coverArtUrl: coverDataUrl },
    });
    res.json({ album });
  } catch (e) { next(e); }
});

module.exports = router;
