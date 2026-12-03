const prisma = require("./prisma");
const { withCachedCover } = require("./covercache");

// Attach each item's album (with a disk-cached cover URL) so clients can render
// cover art in one request instead of fetching every album separately. One bulk
// query, not one per album. `album` is null for an album row that no longer
// exists. Fields are trimmed to what the cover stack and detail views need.
async function embedAlbums(items) {
  const base = items.map((i) => ({ albumId: i.albumId, note: i.note || "" }));
  const ids = [...new Set(items.map((i) => i.albumId).filter(Boolean))];
  if (!ids.length) return base.map((b) => ({ ...b, album: null }));
  const rows = await prisma.album.findMany({
    where: { id: { in: ids } },
    select: {
      id: true, title: true, artistName: true, coverArtUrl: true,
      musicbrainzId: true, releaseYear: true, releaseType: true,
    },
  });
  const byId = {};
  for (const a of rows) byId[a.id] = withCachedCover(a);
  return base.map((b) => ({ ...b, album: byId[b.albumId] || null }));
}

const MIX_TAG_MAX = 8;

// A mix's tags are the tags on its albums: add an electronic album and the mix
// is tagged electronic too. Most common first, then alphabetical. One query for
// any number of mixes. Returns { [mixId]: [tag, ...] }.
async function tagsForMixes(mixes) {
  const albumIds = [...new Set(mixes.flatMap((m) => (m.items || []).map((i) => i.albumId)).filter(Boolean))];
  const out = {};
  if (!albumIds.length) return out;
  const rows = await prisma.albumTag.findMany({ where: { albumId: { in: albumIds } }, select: { albumId: true, tag: true } });
  const byAlbum = {};
  for (const r of rows) (byAlbum[r.albumId] = byAlbum[r.albumId] || []).push(r.tag);
  for (const m of mixes) {
    const counts = {};
    for (const i of m.items || []) for (const t of byAlbum[i.albumId] || []) counts[t] = (counts[t] || 0) + 1;
    out[m.id] = Object.keys(counts).sort((a, b) => counts[b] - counts[a] || a.localeCompare(b)).slice(0, MIX_TAG_MAX);
  }
  return out;
}

module.exports = { embedAlbums, tagsForMixes };
