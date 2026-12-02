import { PLEX_HISTORY_PAGE_SIZE } from './constants.js';

function getRangeWindow(range) {
  if (!range || !Number.isFinite(range.startTs) || !Number.isFinite(range.endTs)) {
    const year = new Date().getUTCFullYear();
    return { start: Date.UTC(year, 0, 1) / 1000, end: Date.UTC(year + 1, 0, 1) / 1000 };
  }
  return { start: range.startTs, end: range.endTs };
}

function firstGenre(item) {
  const genres = item && Array.isArray(item.Genre) ? item.Genre : [];
  const tag = genres.length ? genres[0].tag : '';
  return typeof tag === 'string' ? tag.trim() : '';
}

// pulls play history newest first and stops once it's past the start of the range
async function collectPlays(api, startTs, endTs, progressCallback) {
  const plays = [];
  let start = 0;
  let scanned = 0;
  for (;;) {
    const page = await api.fetchHistoryPage(start, PLEX_HISTORY_PAGE_SIZE);
    let reachedStart = false;
    for (const entry of page) {
      const viewedAt = Number(entry.viewedAt);
      if (!Number.isFinite(viewedAt)) {
        continue;
      }
      if (viewedAt < startTs) {
        reachedStart = true;
        break;
      }
      if (viewedAt < endTs && entry.type === 'track' && entry.ratingKey) {
        plays.push(entry);
      }
    }
    scanned += page.length;
    progressCallback(Math.min(50, 5 + (scanned / 20000) * 45), `Read ${scanned} plays`, 'history');
    if (reachedStart || page.length < PLEX_HISTORY_PAGE_SIZE) {
      return plays;
    }
    start += PLEX_HISTORY_PAGE_SIZE;
  }
}

export async function collectPlexStats(api, progressCallback = () => {}, range = null) {
  const { start: startTs, end: endTs } = getRangeWindow(range);

  progressCallback(2, `Connecting to ${api.server.name}`, 'connect');
  await api.connect();

  const plays = await collectPlays(api, startTs, endTs, progressCallback);

  const tracks = new Map();
  for (const entry of plays) {
    const key = String(entry.ratingKey);
    const track = tracks.get(key);
    if (track) {
      track.plays += 1;
    } else {
      tracks.set(key, { entry, plays: 1 });
    }
  }
  const albumKeys = [...new Set(plays.map((entry) => entry.parentRatingKey).filter(Boolean).map(String))];

  progressCallback(50, `Looking up ${tracks.size} tracks`, 'metadata');
  const trackMeta = await api.fetchMetadata([...tracks.keys()], (done, total) => {
    progressCallback(50 + (done / total) * 25, `Looked up ${done} of ${total} track batches`, 'metadata');
  });
  progressCallback(75, `Looking up ${albumKeys.length} albums`, 'metadata');
  const albumMeta = await api.fetchMetadata(albumKeys, (done, total) => {
    progressCallback(75 + (done / total) * 15, `Looked up ${done} of ${total} album batches`, 'metadata');
  });

  const artistPlays = new Map();
  const artistNames = new Map();
  const genrePlayCounts = Object.create(null);
  const albumPlayCounts = new Map();
  const topSongs = [];
  let totalSec = 0;

  for (const [key, { entry, plays: count }] of tracks) {
    const meta = trackMeta.get(key) || {};
    const albumKey = entry.parentRatingKey ? String(entry.parentRatingKey) : null;
    const album = albumKey ? albumMeta.get(albumKey) : null;
    const coverArtId = (album && album.thumb) || entry.parentThumb || meta.parentThumb || entry.thumb || null;

    // originalTitle holds the track artist when it differs from the album artist
    const trackArtist = entry.originalTitle || meta.originalTitle || '';
    const artistName = trackArtist || entry.grandparentTitle || '';
    const artistKey = trackArtist || entry.grandparentRatingKey || artistName;
    if (artistKey && artistName) {
      artistNames.set(artistKey, artistName);
      artistPlays.set(artistKey, (artistPlays.get(artistKey) || 0) + count);
    }

    topSongs.push({ title: entry.title || '', plays: count, albumId: albumKey, coverArtId });

    if (albumKey) {
      const albumEntry = albumPlayCounts.get(albumKey) || {
        plays: 0,
        name: entry.parentTitle || '',
        coverArtId,
      };
      albumEntry.plays += count;
      albumPlayCounts.set(albumKey, albumEntry);
    }

    const genre = firstGenre(album) || firstGenre(meta);
    if (genre) {
      genrePlayCounts[genre] = (genrePlayCounts[genre] || 0) + count;
    }

    const durationMs = Number(meta.duration || entry.duration) || 0;
    totalSec += (durationMs / 1000) * count;
  }

  progressCallback(92, 'Building final objects', 'wrap');

  const sortedArtists = [...artistPlays.entries()]
    .filter(([key]) => (artistNames.get(key) || key).toLowerCase() !== 'various artists')
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([key, count]) => [artistNames.get(key) || key, count]);

  const sortedSongs = topSongs
    .sort((a, b) => b.plays - a.plays)
    .slice(0, 10)
    .map((song) => ({
      title: song.title || 'Unknown track',
      coverArtId: song.coverArtId || null,
      albumId: song.albumId || null,
    }));

  const sortedAlbums = [...albumPlayCounts.entries()]
    .sort((a, b) => b[1].plays - a[1].plays)
    .slice(0, 10)
    .map(([id, entry]) => ({
      name: entry.name || 'Unknown album',
      id,
      coverArtId: entry.coverArtId || null,
    }));

  const topGenresByPlays = Object.entries(genrePlayCounts).sort((a, b) => b[1] - a[1]).slice(0, 5);

  progressCallback(100, 'Done', 'complete');

  return {
    username: api.user,
    scrobbleCount: plays.length,
    listeningTime: totalSec,
    topArtistsByPlays: sortedArtists,
    topSongsByPlaycount: sortedSongs,
    topAlbumsByPlaycount: sortedAlbums,
    albumBasedStats: {
      topGenresByPlays,
    },
    period: range || null,
  };
}
