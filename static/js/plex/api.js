import { plexParams } from './auth.js';
import {
  PLEX_CONNECT_TIMEOUT_MS,
  PLEX_COVER_SIZE,
  PLEX_METADATA_BATCH_SIZE,
  PLEX_METADATA_CONCURRENCY,
  PLEX_OWNER_ACCOUNT_ID,
} from './constants.js';

// lower is better: direct local, then direct remote, then plex's relay
function connectionRank(connection) {
  if (connection.relay) {
    return 2;
  }
  return connection.local ? 0 : 1;
}

async function fetchWithTimeout(url, timeoutMs) {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { headers: { Accept: 'application/json' }, signal: controller.signal });
  } finally {
    window.clearTimeout(timer);
  }
}

export class PlexServerApi {
  constructor(server, username) {
    this.server = server;
    this.user = username;
    this.token = server.accessToken;
    this.base = null;
  }

  url(path, params = {}) {
    return `${this.base}${path}?${plexParams(params, this.token).toString()}`;
  }

  // plex lists every address a server can be reached on. try them all at once
  // and keep the best one that answers
  async connect() {
    if (this.base) {
      return this.base;
    }
    const pageIsHttps = window.location.protocol === 'https:';
    const candidates = this.server.connections
      .filter((connection) => connection.uri && (!pageIsHttps || connection.protocol === 'https'))
      .sort((a, b) => connectionRank(a) - connectionRank(b));
    if (!candidates.length) {
      throw new Error(`${this.server.name} has no https address. Turn on secure connections in your Plex server settings.`);
    }
    const results = await Promise.all(candidates.map(async (connection) => {
      const uri = connection.uri.replace(/\/+$/, '');
      try {
        const response = await fetchWithTimeout(
          `${uri}/identity?${plexParams({}, this.token).toString()}`,
          PLEX_CONNECT_TIMEOUT_MS,
        );
        return response.ok ? uri : null;
      } catch (error) {
        return null;
      }
    }));
    this.base = results.find(Boolean) || null;
    if (!this.base) {
      throw new Error(`Couldn't reach ${this.server.name}. Check that it's online and remote access is on.`);
    }
    return this.base;
  }

  async requestJson(path, params = {}) {
    await this.connect();
    let response;
    try {
      response = await fetch(this.url(path, params), { headers: { Accept: 'application/json' } });
    } catch (error) {
      throw new Error(`Lost the connection to ${this.server.name}.`);
    }
    if (response.status === 401 || response.status === 403) {
      throw new Error(`${this.server.name} won't share its play history with this account. Plex may only let the server owner read it.`);
    }
    if (!response.ok) {
      throw new Error(`Plex request failed (${response.status} - ${response.statusText})`);
    }
    try {
      const payload = await response.json();
      return payload && payload.MediaContainer ? payload.MediaContainer : {};
    } catch (error) {
      throw new Error('Plex returned an invalid response.');
    }
  }

  // every play on the server, newest first
  async fetchHistoryPage(start, size) {
    const params = {
      sort: 'viewedAt:desc',
      'X-Plex-Container-Start': String(start),
      'X-Plex-Container-Size': String(size),
    };
    if (this.server.owned) {
      params.accountID = PLEX_OWNER_ACCOUNT_ID;
    }
    const container = await this.requestJson('/status/sessions/history/all', params);
    return Array.isArray(container.Metadata) ? container.Metadata : [];
  }

  // looks up tracks or albums by rating key, a batch per request
  async fetchMetadata(ratingKeys, progressCallback = () => {}) {
    const results = new Map();
    const batches = [];
    for (let i = 0; i < ratingKeys.length; i += PLEX_METADATA_BATCH_SIZE) {
      batches.push(ratingKeys.slice(i, i + PLEX_METADATA_BATCH_SIZE));
    }
    let next = 0;
    let done = 0;
    const worker = async () => {
      while (next < batches.length) {
        const batch = batches[next];
        next += 1;
        try {
          const container = await this.requestJson(`/library/metadata/${batch.map(encodeURIComponent).join(',')}`);
          (container.Metadata || []).forEach((item) => {
            if (item && item.ratingKey) {
              results.set(String(item.ratingKey), item);
            }
          });
        } catch (error) {
          // tracks deleted since they were played 404 here, the rest of the
          // stats still work without their length or genre
          console.warn('Plex metadata lookup failed', error);
        }
        done += 1;
        progressCallback(done, batches.length);
      }
    };
    await Promise.all(Array.from({ length: Math.min(PLEX_METADATA_CONCURRENCY, batches.length) }, worker));
    return results;
  }

  async fetchCoverArt(thumb) {
    if (!thumb) {
      return null;
    }
    await this.connect();
    const size = String(PLEX_COVER_SIZE);
    const response = await fetch(this.url('/photo/:/transcode', {
      width: size,
      height: size,
      minSize: '1',
      upscale: '1',
      url: thumb,
    }));
    if (!response.ok) {
      throw new Error(`Plex cover art unavailable (status ${response.status}).`);
    }
    return response.blob();
  }
}
