const prisma = require("./prisma");

// Add a just-created album to the album_fts search index.
//
// Only INSERT. album_fts declares `id UNINDEXED`, so `DELETE ... WHERE id = ?`
// can't use an index and scans all ~2.8M rows — measured at 7s on a fast SSD,
// far longer on Render's disk, while holding the database write lock. Adding
// one album that way froze the whole site until a redeploy. A brand-new album
// can't already be in the index, so there's nothing to delete.
async function indexNewAlbum(album) {
  try {
    await prisma.$executeRawUnsafe(
      `INSERT INTO album_fts(id, title, artistName, aliases) VALUES (?, ?, ?, '')`,
      album.id, album.title, album.artistName
    );
  } catch (e) {
    console.error("FTS insert failed for new album:", e.message);
  }
}

module.exports = { indexNewAlbum };
