import { readLocal, writeLocal } from '../storage.js';
import { buildRandomSalt } from '../navidrome/helpers.js';
import {
  PLEX_AUTH_URL,
  PLEX_CLIENT_ID_KEY,
  PLEX_PIN_POLL_INTERVAL_MS,
  PLEX_PIN_TIMEOUT_MS,
  PLEX_PRODUCT,
  PLEX_TV_API,
} from './constants.js';

let cachedClientId = null;

// a stable id per browser, so plex lists this as one device instead of a new one per sign in
export function getPlexClientId() {
  if (cachedClientId) {
    return cachedClientId;
  }
  let clientId = readLocal(PLEX_CLIENT_ID_KEY);
  if (!clientId || !/^[a-f0-9]{16,64}$/.test(clientId)) {
    clientId = buildRandomSalt(32);
    writeLocal(PLEX_CLIENT_ID_KEY, clientId);
  }
  cachedClientId = clientId;
  return clientId;
}

// plex reads its X-Plex-* headers from the query string too, which keeps these
// simple cors requests with no preflight
export function plexParams(params = {}, token = null) {
  const search = new URLSearchParams({
    'X-Plex-Product': PLEX_PRODUCT,
    'X-Plex-Client-Identifier': getPlexClientId(),
    ...params,
  });
  if (token) {
    search.set('X-Plex-Token', token);
  }
  return search;
}

async function plexTvJson(path, { method = 'GET', params = {}, token = null } = {}) {
  let response;
  try {
    response = await fetch(`${PLEX_TV_API}${path}?${plexParams(params, token).toString()}`, {
      method,
      headers: { Accept: 'application/json' },
    });
  } catch (error) {
    throw new Error("Couldn't reach plex.tv. Check your connection and try again.");
  }
  if (response.status === 401) {
    throw new Error('Plex sign in expired. Sign in with Plex again.');
  }
  if (!response.ok) {
    throw new Error(`Plex request failed (${response.status} - ${response.statusText})`);
  }
  try {
    return await response.json();
  } catch (error) {
    throw new Error('Plex returned an invalid response.');
  }
}

function wait(ms) {
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

function closePopup(popup) {
  try {
    if (popup && !popup.closed) {
      popup.close();
    }
  } catch (error) {
    // the popup is on plex's origin by now, nothing to do
  }
}

// popup has to be opened straight from the click handler or browsers block it,
// so the caller opens it and this points it at the plex sign in page.
// popup.closed isn't trusted to mean cancelled (cross-origin opener policies can
// make it read true while the window is still open), so polling runs until the
// token shows up, the timeout, or the caller aborts by starting a new sign in
export async function signInWithPlex(popup, { signal = null } = {}) {
  const pin = await plexTvJson('/pins', { method: 'POST', params: { strong: 'true' } });
  if (!pin || !pin.id || !pin.code) {
    throw new Error('Plex returned an invalid sign in code.');
  }
  const authParams = new URLSearchParams({
    clientID: getPlexClientId(),
    code: pin.code,
    'context[device][product]': PLEX_PRODUCT,
  });
  const authUrl = `${PLEX_AUTH_URL}?${authParams.toString()}`;
  if (!popup || popup.closed) {
    throw new Error('Your browser blocked the Plex sign in window. Allow popups for this site and try again.');
  }
  popup.location.href = authUrl;

  const deadline = Date.now() + PLEX_PIN_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await wait(PLEX_PIN_POLL_INTERVAL_MS);
    if (signal && signal.aborted) {
      closePopup(popup);
      throw new DOMException('Plex sign in was replaced.', 'AbortError');
    }
    const status = await plexTvJson(`/pins/${encodeURIComponent(pin.id)}`, { params: { code: pin.code } });
    if (status && status.authToken) {
      closePopup(popup);
      return status.authToken;
    }
  }
  closePopup(popup);
  throw new Error('Plex sign in timed out. Try again.');
}

export async function fetchPlexUser(token) {
  const user = await plexTvJson('/user', { token });
  return {
    name: (user && (user.username || user.title)) || 'plex user',
  };
}

export async function fetchPlexServers(token) {
  const resources = await plexTvJson('/resources', {
    token,
    params: { includeHttps: '1', includeRelay: '1' },
  });
  if (!Array.isArray(resources)) {
    return [];
  }
  return resources
    .filter((resource) => String(resource.provides || '').split(',').includes('server'))
    .filter((resource) => Array.isArray(resource.connections) && resource.connections.length)
    .map((resource) => ({
      id: resource.clientIdentifier,
      name: resource.name || 'Plex server',
      owned: Boolean(resource.owned),
      accessToken: resource.accessToken || token,
      connections: resource.connections,
    }))
    .sort((a, b) => Number(b.owned) - Number(a.owned) || a.name.localeCompare(b.name));
}
