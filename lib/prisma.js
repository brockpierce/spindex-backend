const { PrismaClient } = require("@prisma/client");

const prisma = new PrismaClient();

// Set WAL mode for concurrent read/write support
async function init() {
  try {
    await prisma.$queryRawUnsafe("PRAGMA journal_mode=WAL;");
    await prisma.$queryRawUnsafe("PRAGMA busy_timeout=5000;");
    console.log("SQLite WAL mode enabled");
  } catch (e) {
    console.error("SQLite pragma error:", e.message);
  }
}
init();

// Every Album read also carries `artistNameEn`: the artist's official English
// name when artistName is in another script (カヒミ・カリィ -> Kahimi Karie),
// else null. Computed from an in-memory map, so it adds no queries. Applies to
// albums included through relations too (review.album, etc.). Raw SQL results
// don't go through this — add it by hand there (see routes/albums.js search).
const { englishNameFor } = require("./artistNames");
const extended = prisma.$extends({
  result: {
    album: {
      artistNameEn: {
        needs: { artistName: true },
        compute: (album) => englishNameFor(album.artistName),
      },
    },
  },
});

module.exports = extended;
