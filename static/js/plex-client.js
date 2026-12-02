import { PlexServerApi } from './plex/api.js';
import { collectPlexStats } from './plex/stats.js';

export class PlexClient {
  constructor(server, username) {
    this.api = new PlexServerApi(server, username);
  }

  async ping() {
    await this.api.connect();
    return true;
  }

  async fetchCoverArt(thumb) {
    return this.api.fetchCoverArt(thumb);
  }

  async stats(progressCallback = () => {}, range = null) {
    return collectPlexStats(this.api, progressCallback, range);
  }
}
