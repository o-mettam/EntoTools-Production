/**
 * EntoTools Dashboard — Cloudflare Pages Worker (_worker.js)
 *
 * KV bindings required:
 *   GEOCODE_CACHE  – runtime cache for Nominatim geocode responses, normals,
 *                    and per-IP rate-limit counters
 * D1 binding required:
 *   DB             – accounts/credentials/sessions/admin audit log/feature
 *                    flags (#35, #36, #37), plus single-use WebAuthn
 *                    challenges and re-registration tokens (migration 0011)
 *                    — see README "Account system setup"
 * Secret recommended:
 *   IP_HASH_KEY    – HMAC key for rate-limit keys (src/lib/ratelimit.js)
 *
 * Station data loaded from public/stations.json via env.ASSETS
 * Static assets served by Cloudflare Pages from public/
 *
 * NOTE: this file now has npm dependencies (@simplewebauthn/server) and is no
 * longer copied verbatim into public/_worker.js — scripts/build-public.sh
 * bundles it with esbuild instead. Run `npm install` before `npm run
 * build-public` for the first time.
 */
import {
  handleRegisterOptions, handleRegisterVerify,
  handleLoginOptions, handleLoginVerify,
  handleSession, handleLogout,
  handleListCredentials, handleDeleteCredential, handleRenameCredential,
  handleGetCollection, handlePutCollection,
  handleReauthOptions, handleReauthVerify,
  handleListSessions, handleRevokeOtherSessions,
  handleExport, handleDeleteAccount,
} from './routes/account.js';
import { handleMyFlags, hasFlag } from './routes/flags.js';
import { handleAdminRoute } from './routes/admin.js';
import { cspForPage } from './lib/csp.js';
import { readJsonBody, fetchWithTimeout } from './lib/crypto.js';
import { rateLimited, maskIp, LIMITS } from './lib/ratelimit.js';
import { STATUS_SERVICES, checkService } from './lib/status.js';

const NCEI_BASE_URL = 'https://www.ncei.noaa.gov/access/services/data/v1';
const NOMINATIM_URL = 'https://nominatim.openstreetmap.org/search';
const NOMINATIM_REVERSE_URL = 'https://nominatim.openstreetmap.org/reverse';
const OPEN_METEO_ARCHIVE_URL = 'https://archive-api.open-meteo.com/v1/archive';
const OPEN_METEO_FORECAST_URL = 'https://api.open-meteo.com/v1/forecast';
const USER_AGENT = 'EntoTools/1.0 (educational-project)';

const NCEI_MAX_RETRIES = 3;
const OPEN_METEO_MAX_RETRIES = 3;
const RETRYABLE_STATUS_CODES = new Set([429, 500, 502, 503, 504]);

// ── Request limits (abuse / DoS protection) ──────────────────────
const MAX_DATE_RANGES = 10;          // max number of date ranges per request
const MAX_RANGE_DAYS = 366 * 5;      // max span of a single range (~5 years)
const MAX_TOTAL_DAYS = 366 * 10;     // max combined span across all ranges (~10 years)
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/; // the only date format accepted from clients
const MAX_PLACE_LEN = 100;           // city / state / country, each
const MAX_LABEL_LEN = 60;            // a date range's label (same cap as share links)

// ── CORS / abuse protection ──────────────────────────────────────
// Browser submissions to state-changing endpoints (feedback) must come from
// one of these origins. NOTE: the Origin header is trivially spoofable by
// non-browser clients (curl, scripts), so this check is NOT an authentication
// boundary — it only stops opportunistic cross-site browser abuse. The real
// protection against automated abuse is the per-IP rate limiting below.
const ALLOWED_ORIGINS = new Set([
  'https://entotools.com',
  'https://www.entotools.com',
  // Second custom domain on the same Pages deployment (see issue #33) — also
  // live and publicly reachable, so it needs the same allowance as .com.
  'https://entotools.org',
  'https://www.entotools.org',
  // Cloudflare Pages' default *.pages.dev domain stays live and publicly
  // reachable alongside the custom domain — visitors landing there (bookmarks,
  // shared links, before DNS propagates) were getting 403'd on feedback.
  'https://entotools-production.pages.dev',
]);
// The wrangler dev origin is only honoured when the worker itself is being
// served from localhost, so it can never widen the allowlist in production.
const DEV_ORIGIN = 'http://localhost:8788';

// Resolve the effective set of allowed origins for the given request. Adds the
// dev origin only when the request is actually hitting a local host.
function allowedOriginsFor(requestUrl) {
  const host = requestUrl.hostname;
  if (host === 'localhost' || host === '127.0.0.1' || host === '[::1]') {
    return new Set([...ALLOWED_ORIGINS, DEV_ORIGIN]);
  }
  return ALLOWED_ORIGINS;
}

// Account and /api/normals routes only accept the canonical account origin
// (www/com redirect to entotools.org, and WebAuthn rpID is entotools.org).
const ACCOUNT_ORIGINS = new Set(['https://entotools.org']);
function allowedAccountOriginsFor(requestUrl) {
  const host = requestUrl.hostname;
  if (host === 'localhost' || host === '127.0.0.1' || host === '[::1]') {
    return new Set([...ACCOUNT_ORIGINS, DEV_ORIGIN]);
  }
  return ACCOUNT_ORIGINS;
}
// Per-IP limits are defined once in src/lib/ratelimit.js (LIMITS) so the
// admin Status tab can display exactly what is enforced.

// ── Country → data-provider mapping ──────────────────────────────
// Each key is a 2-letter ISO country code (lowercase).
// Value is the provider key used in DATA_PROVIDERS below.
const COUNTRY_PROVIDER_MAP = {
  'us': 'ncei',
  // Add country-specific providers here, e.g.:
  // 'ca': 'eccc',
  // 'gb': 'met-office',
};
const DEFAULT_PROVIDER = 'open-meteo';

function getProviderForCountry(countryCode) {
  if (!countryCode) return DEFAULT_PROVIDER;
  return COUNTRY_PROVIDER_MAP[countryCode.toLowerCase()] || DEFAULT_PROVIDER;
}

// ── In-memory cache (persists across requests on same isolate) ─────
let _stationsCache = null;
let _stationsById = null; // upper-cased station id → station, built on first manual-station lookup

// ── Utility helpers ────────────────────────────────────────────────

// For the PUBLIC, unauthenticated endpoints (/api/search, /api/status/*):
// readable cross-origin by design.
function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
      ...extraHeaders,
    },
  });
}

// For everything that is same-origin only (account, flags, generic /api 404s):
// no CORS grant at all, so a cross-origin page can't even read an error body.
function privateJson(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
}

function toRad(deg) {
  return (deg * Math.PI) / 180;
}

function haversine(lat1, lon1, lat2, lon2) {
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * 3958.8 * Math.asin(Math.sqrt(a)); // miles
}

/** Case-insensitive field access for NCEI JSON records. */
function _get(record, key) {
  let val = record[key];
  if (val !== undefined && val !== null) return val;
  val = record[key.toLowerCase()];
  if (val !== undefined && val !== null) return val;
  return record[key.toUpperCase()] ?? null;
}

function formatDate(d) {
  return d.toISOString().slice(0, 10);
}

function addDays(date, days) {
  const d = new Date(date);
  d.setUTCDate(d.getUTCDate() + days);
  return d;
}

// ── Geocoding (Nominatim + KV cache) ──────────────────────────────

async function nominatimGet(params, env) {
  const cacheKey = JSON.stringify(Object.entries(params).sort());
  // Never log the params themselves — they carry the user's searched location.
  console.log('[Worker:nominatimGet] lookup (' + Object.keys(params).length + ' params)');

  // Check KV cache
  const cached = await env.GEOCODE_CACHE.get(cacheKey, { type: 'json' });
  if (cached) {
    console.log('[Worker:nominatimGet] KV cache HIT');
    return cached;
  }
  console.log('[Worker:nominatimGet] KV cache MISS — fetching from Nominatim');

  // Build URL
  const url = new URL(NOMINATIM_URL);
  for (const [k, v] of Object.entries(params)) {
    url.searchParams.set(k, v);
  }

  const resp = await fetchWithTimeout(url.toString(), {
    headers: { 'User-Agent': USER_AGENT },
  }, 10_000);

  if (!resp.ok) {
    console.error('[Worker:nominatimGet] Nominatim error:', resp.status);
    throw new Error(`Nominatim returned ${resp.status}`);
  }

  const data = await resp.json();
  console.log('[Worker:nominatimGet] Nominatim returned', data.length, 'results');

  // Cache for 24 hours
  await env.GEOCODE_CACHE.put(cacheKey, JSON.stringify(data), {
    expirationTtl: 86400,
  });

  return data;
}

async function geocodeCityState(city, state, country, env) {
  // Don't log city/state — that's the user's searched location.
  console.log('[Worker:geocodeCityState] geocoding city/state input');
  const params = { city, state, format: 'json', limit: '1', addressdetails: '1' };
  if (country) params.country = country;
  const data = await nominatimGet(
    params,
    env,
  );
  if (data && data.length) {
    const cc = (data[0].address && data[0].address.country_code) || null;
    const result = {
      lat: parseFloat(data[0].lat),
      lon: parseFloat(data[0].lon),
      label: data[0].display_name || '',
      country_code: cc ? cc.toLowerCase() : null,
    };
    // Log only the resolved country — never the coordinates or display label.
    console.log('[Worker:geocodeCityState] resolved (country:', result.country_code, ')');
    return result;
  }
  console.warn('[Worker:geocodeCityState] no results for the requested city/state');
  return null;
}

async function reverseGeocode(lat, lon, env) {
  // Don't log the coordinates — they are the user's searched location.
  console.log('[Worker:reverseGeocode] reverse-geocoding coordinates');
  const cacheKey = JSON.stringify(['reverse', lat, lon]);
  const cached = await env.GEOCODE_CACHE.get(cacheKey, { type: 'json' });
  if (cached) {
    console.log('[Worker:reverseGeocode] KV cache HIT — country:', cached.country_code);
    return cached;
  }

  const url = new URL(NOMINATIM_REVERSE_URL);
  url.searchParams.set('lat', lat);
  url.searchParams.set('lon', lon);
  url.searchParams.set('format', 'json');
  url.searchParams.set('addressdetails', '1');

  const resp = await fetchWithTimeout(url.toString(), {
    headers: { 'User-Agent': USER_AGENT },
  }, 10_000);
  if (!resp.ok) {
    console.error('[Worker:reverseGeocode] Nominatim reverse error:', resp.status);
    return { country_code: null };
  }

  const data = await resp.json();
  const cc = (data.address && data.address.country_code) || null;
  const result = { country_code: cc ? cc.toLowerCase() : null };
  console.log('[Worker:reverseGeocode] resolved country:', result.country_code);

  await env.GEOCODE_CACHE.put(cacheKey, JSON.stringify(result), {
    expirationTtl: 86400,
  });
  return result;
}

// ── NCEI fetch with retry ─────────────────────────────────────────

async function nceiFetch(url) {
  console.log('[Worker:nceiFetch] requesting:', url.toString().slice(0, 200));
  let lastErr = null;
  for (let attempt = 0; attempt < NCEI_MAX_RETRIES; attempt++) {
    try {
      if (attempt > 0) console.log('[Worker:nceiFetch] retry attempt', attempt + 1, '/', NCEI_MAX_RETRIES);
      const resp = await fetchWithTimeout(url.toString(), { headers: { 'User-Agent': USER_AGENT } }, 15_000);
      if (RETRYABLE_STATUS_CODES.has(resp.status)) {
        if (attempt < NCEI_MAX_RETRIES - 1) {
          console.warn('[Worker:nceiFetch] NCEI returned', resp.status, '— backing off', 2 ** attempt, 's');
          await new Promise((r) => setTimeout(r, 2 ** attempt * 1000));
          continue;
        }
        console.warn('[Worker:nceiFetch] NCEI returned', resp.status, 'on final attempt — giving up');
      }
      console.log('[Worker:nceiFetch] response status:', resp.status);
      return resp;
    } catch (err) {
      lastErr = err;
      console.error('[Worker:nceiFetch] fetch error on attempt', attempt + 1, ':', err.message);
      if (attempt < NCEI_MAX_RETRIES - 1) {
        await new Promise((r) => setTimeout(r, 2 ** attempt * 1000));
      }
    }
  }
  console.error('[Worker:nceiFetch] all retries exhausted');
  throw lastErr || new Error('NCEI request failed after retries');
}

// ── Station lookup ────────────────────────────────────────────────

async function getStations(env) {
  if (_stationsCache) {
    console.log('[Worker:getStations] using in-memory cache (' + _stationsCache.length + ' stations)');
    return _stationsCache;
  }
  console.log('[Worker:getStations] loading stations.json from static assets');
  const resp = await env.ASSETS.fetch(new Request('https://dummy/stations.json'));
  if (!resp.ok) throw new Error('Failed to load stations.json from static assets');
  const data = await resp.json();
  _stationsCache = data;
  console.log('[Worker:getStations] loaded', data.length, 'stations');
  return data;
}

// Manual station choice (issue #40, flag: station-override). Accepts the bare
// GHCND id or the "GHCND:" form NCEI's own tools display. Ids are matched
// case-insensitively — stations.json has some mixed-case ids (US10adam001).
const STATION_ID_RE = /^(?:GHCND:)?([A-Za-z0-9]{11})$/i;

function normalizeStationId(raw) {
  const m = typeof raw === 'string' ? raw.trim().match(STATION_ID_RE) : null;
  return m ? m[1] : null;
}

async function getStationById(id, env) {
  if (!_stationsById) {
    const stations = await getStations(env);
    _stationsById = new Map(stations.map((s) => [s.id.toUpperCase(), s]));
  }
  return _stationsById.get(id.toUpperCase()) || null;
}

function stationResult(s, lat, lon, selection) {
  return {
    station_id: s.id,
    station_name: s.name,
    station_lat: s.lat,
    station_lon: s.lon,
    distance_miles: Math.round(haversine(lat, lon, s.lat, s.lon) * 10) / 10,
    selection,
  };
}

const NEARBY_STATIONS_MAX = 6;

// Returns { station, nearby } — `station` is the recommended station: the
// first candidate (temperature-likely networks first, then by distance) that
// reported temperatures in the last 30 days, or null if none did. `nearby` is
// the closest of those stations, recommended one included, so the client can
// offer them as alternatives.
async function findNearestStation(lat, lon, env, maxCandidates = 50) {
  console.log('[Worker:findNearestStation] searching (maxCandidates:', maxCandidates, ')');
  const stations = await getStations(env);

  // Pre-filter by bounding box, expanding progressively (2°→4°→8°→16°) so we
  // avoid an O(n) scan of the full station set unless absolutely necessary.
  const cosLat = Math.max(Math.cos(toRad(lat)), 0.1);
  let nearby = [];
  for (let margin = 2.0; margin <= 16.0; margin *= 2) {
    const latMargin = margin;
    const lonMargin = margin / cosLat;
    nearby = stations.filter(
      (s) => Math.abs(s.lat - lat) <= latMargin && Math.abs(s.lon - lon) <= lonMargin,
    );
    if (nearby.length >= maxCandidates) break;
  }
  if (nearby.length === 0) nearby = stations; // last resort: very remote location

  // Rank by distance
  const ranked = nearby
    .map((s) => ({ dist: haversine(lat, lon, s.lat, s.lon), station: s }))
    .sort((a, b) => a.dist - b.dist);

  // Prefer stations with temperature data (USW, USC, USR)
  const tempLikely = ranked.filter((r) =>
    /^(USW|USC|USR)/.test(r.station.id),
  );
  const tempUnlikely = ranked.filter(
    (r) => !/^(USW|USC|USR)/.test(r.station.id),
  );
  const candidates = [...tempLikely, ...tempUnlikely].slice(0, maxCandidates);
  const stationIds = candidates.map((c) => c.station.id).join(',');

  const now = new Date();
  const endDate = formatDate(now);
  const startDate = formatDate(addDays(now, -30));

  const url = new URL(NCEI_BASE_URL);
  url.searchParams.set('dataset', 'daily-summaries');
  url.searchParams.set('dataTypes', 'TMIN,TMAX,PRCP');
  url.searchParams.set('stations', stationIds);
  url.searchParams.set('startDate', startDate);
  url.searchParams.set('endDate', endDate);
  url.searchParams.set('format', 'json');
  url.searchParams.set('units', 'standard');

  const resp = await nceiFetch(url);
  if (!resp.ok) return { station: null, nearby: [] };

  const data = await resp.json();
  if (!data || !data.length) return { station: null, nearby: [] };

  // Which stations reported temperatures? GDD needs TMIN/TMAX, so a
  // precipitation-only station (most CoCoRaHS sites) never qualifies.
  const has = (rec, k) => _get(rec, k) != null && _get(rec, k) !== '';
  const idsWithTemps = new Set();
  for (const rec of data) {
    const sid = _get(rec, 'station');
    if (sid && (has(rec, 'TMIN') || has(rec, 'TMAX'))) idsWithTemps.add(sid);
  }
  const withTemps = candidates
    .filter((c) => idsWithTemps.has(c.station.id))
    .sort((a, b) => a.dist - b.dist)
    .slice(0, NEARBY_STATIONS_MAX)
    .map((c) => stationResult(c.station, lat, lon, 'auto'));

  console.log('[Worker:findNearestStation]', idsWithTemps.size, 'stations have temperature data out of', candidates.length, 'candidates');
  for (const c of candidates) {
    if (idsWithTemps.has(c.station.id)) {
      const result = stationResult(c.station, lat, lon, 'auto');
      console.log('[Worker:findNearestStation] best station:', result.station_id, result.station_name, '(' + result.distance_miles + ' mi) |', withTemps.length, 'nearby');
      return { station: result, nearby: withTemps };
    }
  }

  console.warn('[Worker:findNearestStation] no station with temperature data found near the requested location');
  return { station: null, nearby: withTemps };
}

// ── NCEI weather data ─────────────────────────────────────────────

async function getWeatherData(stationId, startDate, endDate) {
  console.log('[Worker:getWeatherData] station:', stationId, 'range:', startDate, 'to', endDate);
  const url = new URL(NCEI_BASE_URL);
  url.searchParams.set('dataset', 'daily-summaries');
  url.searchParams.set('dataTypes', 'TMIN,TMAX,PRCP');
  url.searchParams.set('stations', stationId);
  url.searchParams.set('startDate', startDate);
  url.searchParams.set('endDate', endDate);
  url.searchParams.set('format', 'json');
  url.searchParams.set('includeStationName', 'true');
  url.searchParams.set('includeStationLocation', 'true');
  url.searchParams.set('units', 'standard');

  const resp = await nceiFetch(url);
  if (!resp.ok) throw new Error(`NCEI returned ${resp.status}`);
  const raw = await resp.json();

  const byDate = {};
  for (const rec of raw) {
    const d = (_get(rec, 'date') || '').slice(0, 10);
    if (!d) continue;
    if (!byDate[d]) byDate[d] = { date: d, TMIN: null, TMAX: null, PRCP: null };
    const tmin = _get(rec, 'TMIN');
    const tmax = _get(rec, 'TMAX');
    const prcp = _get(rec, 'PRCP');
    if (tmin != null && tmin !== '') byDate[d].TMIN = Math.round(parseFloat(tmin) * 10) / 10;
    if (tmax != null && tmax !== '') byDate[d].TMAX = Math.round(parseFloat(tmax) * 10) / 10;
    if (prcp != null && prcp !== '') byDate[d].PRCP = Math.round(parseFloat(prcp) * 100) / 100;
  }

  // Fill in any missing dates in the requested range so no gaps appear
  const all = [];
  const cur = new Date(startDate + 'T00:00:00Z');
  const end = new Date(endDate + 'T00:00:00Z');
  if (isNaN(cur.getTime()) || isNaN(end.getTime())) {
    throw new Error(`Unparseable date range: ${startDate} to ${endDate}`);
  }
  while (cur <= end) {
    const d = cur.toISOString().slice(0, 10);
    all.push(byDate[d] || { date: d, TMIN: null, TMAX: null, PRCP: null });
    cur.setUTCDate(cur.getUTCDate() + 1);
  }

  console.log('[Worker:getWeatherData] returned', all.length, 'daily records');
  return all;
}

function calculatePrecipAccumulation(weatherData) {
  let accum = 0;
  return weatherData.map((rec) => {
    const prcp = rec.PRCP || 0;
    accum += prcp;
    return { ...rec, PRCP_ACCUM: Math.round(accum * 100) / 100 };
  });
}

// ── Retry helper for transient HTTP errors ────────────────────────

async function fetchWithRetry(url, options = {}, { maxRetries = 3, label = 'fetchWithRetry' } = {}) {
  let lastErr = null;
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      if (attempt > 0) console.log(`[Worker:${label}] retry attempt ${attempt + 1}/${maxRetries}`);
      const resp = await fetchWithTimeout(url.toString(), options, 15_000);
      if (RETRYABLE_STATUS_CODES.has(resp.status)) {
        const delay = 2 ** attempt * 1000;
        console.warn(`[Worker:${label}] received ${resp.status} — backing off ${delay}ms (attempt ${attempt + 1}/${maxRetries})`);
        if (attempt < maxRetries - 1) {
          await new Promise((r) => setTimeout(r, delay));
          continue;
        }
        // Last attempt still returned a retryable error — throw with status info
        throw new Error(`${label} returned ${resp.status} after ${maxRetries} attempts`);
      }
      return resp;
    } catch (err) {
      lastErr = err;
      if (attempt < maxRetries - 1) {
        const delay = 2 ** attempt * 1000;
        console.error(`[Worker:${label}] fetch error on attempt ${attempt + 1}:`, err.message, `— retrying in ${delay}ms`);
        await new Promise((r) => setTimeout(r, delay));
      }
    }
  }
  console.error(`[Worker:${label}] all ${maxRetries} retries exhausted`);
  throw lastErr || new Error(`${label} failed after ${maxRetries} retries`);
}

// ── Open-Meteo data provider (global fallback) ───────────────────

function celsiusToFahrenheit(c) {
  return Math.round((c * 9 / 5 + 32) * 10) / 10;
}

function mmToInches(mm) {
  return Math.round(mm / 25.4 * 100) / 100;
}

async function getWeatherDataOpenMeteo(lat, lon, startDate, endDate) {
  console.log('[Worker:getWeatherDataOpenMeteo] fetching archive for range:', startDate, 'to', endDate);
  const url = new URL(OPEN_METEO_ARCHIVE_URL);
  url.searchParams.set('latitude', lat);
  url.searchParams.set('longitude', lon);
  url.searchParams.set('start_date', startDate);
  url.searchParams.set('end_date', endDate);
  url.searchParams.set('daily', 'temperature_2m_min,temperature_2m_max,precipitation_sum');
  url.searchParams.set('timezone', 'UTC');

  const resp = await fetchWithRetry(
    url.toString(),
    { headers: { 'User-Agent': USER_AGENT } },
    { maxRetries: OPEN_METEO_MAX_RETRIES, label: 'Open-Meteo Archive' },
  );
  if (!resp.ok) {
    console.error('[Worker:getWeatherDataOpenMeteo] Open-Meteo error:', resp.status);
    throw new Error(`Open-Meteo returned ${resp.status}`);
  }

  const raw = await resp.json();
  const daily = raw.daily || {};
  const dates = daily.time || [];
  const tmins = daily.temperature_2m_min || [];
  const tmaxs = daily.temperature_2m_max || [];
  const prcps = daily.precipitation_sum || [];

  const all = [];
  for (let i = 0; i < dates.length; i++) {
    all.push({
      date: dates[i],
      TMIN: tmins[i] != null ? celsiusToFahrenheit(tmins[i]) : null,
      TMAX: tmaxs[i] != null ? celsiusToFahrenheit(tmaxs[i]) : null,
      PRCP: prcps[i] != null ? mmToInches(prcps[i]) : null,
    });
  }

  // Fill in any missing dates so no gaps appear
  const byDate = {};
  for (const rec of all) byDate[rec.date] = rec;
  const filled = [];
  const cur = new Date(startDate + 'T00:00:00Z');
  const end = new Date(endDate + 'T00:00:00Z');
  if (isNaN(cur.getTime()) || isNaN(end.getTime())) {
    throw new Error(`Unparseable date range: ${startDate} to ${endDate}`);
  }
  while (cur <= end) {
    const d = cur.toISOString().slice(0, 10);
    filled.push(byDate[d] || { date: d, TMIN: null, TMAX: null, PRCP: null });
    cur.setUTCDate(cur.getUTCDate() + 1);
  }

  console.log('[Worker:getWeatherDataOpenMeteo] returned', filled.length, 'daily records');
  return filled;
}

// ── Open-Meteo Forecast API ───────────────────────────────────────

async function getForecastOpenMeteo(lat, lon) {
  console.log('[Worker:getForecastOpenMeteo] fetching forecast');
  const url = new URL(OPEN_METEO_FORECAST_URL);
  url.searchParams.set('latitude', lat);
  url.searchParams.set('longitude', lon);
  url.searchParams.set('daily', 'temperature_2m_min,temperature_2m_max,precipitation_sum');
  url.searchParams.set('temperature_unit', 'fahrenheit');
  url.searchParams.set('precipitation_unit', 'inch');
  url.searchParams.set('forecast_days', '16');
  url.searchParams.set('past_days', '5');
  url.searchParams.set('timezone', 'UTC');

  const resp = await fetchWithRetry(
    url.toString(),
    { headers: { 'User-Agent': USER_AGENT } },
    { maxRetries: OPEN_METEO_MAX_RETRIES, label: 'Open-Meteo Forecast' },
  );
  if (!resp.ok) throw new Error(`Open-Meteo Forecast returned ${resp.status}`);

  const raw = await resp.json();
  const daily = raw.daily || {};
  const dates = daily.time || [];
  const tmins = daily.temperature_2m_min || [];
  const tmaxs = daily.temperature_2m_max || [];
  const precips = daily.precipitation_sum || [];

  // Include all days (past_days + today + future); the merge logic will only
  // use entries that fall after the last actual archive data point.
  const forecast = [];
  for (let i = 0; i < dates.length; i++) {
    if (tmins[i] != null && tmaxs[i] != null) {
      forecast.push({
        date: dates[i],
        TMIN: Math.round(tmins[i] * 10) / 10,
        TMAX: Math.round(tmaxs[i] * 10) / 10,
        PRCP: precips[i] != null ? Math.round(precips[i] * 100) / 100 : 0,
        is_forecast: true,
      });
    }
  }

  console.log('[Worker:getForecastOpenMeteo] returned', forecast.length, 'forecast days');
  return forecast;
}

// ── API handler ───────────────────────────────────────────────────

async function handleSearch(request, env) {
  const parsed = await readJsonBody(request, 32_768);
  if (!parsed.ok) return jsonResponse({ error: parsed.error }, parsed.status);
  const body = parsed.data;
  const mode = body.mode;
  // Log only the request shape, not its contents — the body carries the
  // user's searched location (city/state or coordinates).
  console.log('[Worker:handleSearch] mode:', mode, '| dateRanges:', Array.isArray(body.dateRanges) ? body.dateRanges.length : (body.startDate ? 1 : 0));

  // Step 0 — Validate the requested date ranges BEFORE touching any upstream
  // service, so malformed or oversized requests never cost a geocode, a station
  // lookup or a forecast fetch.
  let dateRanges = body.dateRanges;
  if (!dateRanges || !dateRanges.length) {
    dateRanges = [{ startDate: body.startDate, endDate: body.endDate, label: 'Range 1' }];
  }
  if (!Array.isArray(dateRanges)) {
    return jsonResponse({ error: 'Invalid date ranges.' }, 400);
  }
  if (dateRanges.length > MAX_DATE_RANGES) {
    return jsonResponse({ error: `Too many date ranges (max ${MAX_DATE_RANGES}).` }, 400);
  }

  let totalDays = 0;
  for (const dr of dateRanges) {
    if (!dr || typeof dr !== 'object') return jsonResponse({ error: 'Invalid date ranges.' }, 400);
    // Labels are echoed back and logged; keep them short plain strings.
    dr.label = typeof dr.label === 'string' ? dr.label.slice(0, MAX_LABEL_LEN) : '';
    const label = dr.label;
    const sd = dr.startDate;
    const ed = dr.endDate;
    if (!sd || !ed) {
      return jsonResponse({ error: `Missing start or end date for '${label || 'a range'}'.` }, 400);
    }
    // Strictly YYYY-MM-DD (assessment 2026-11, #8): new Date() alone accepts
    // many other formats, which were then passed on to the upstream APIs.
    if (typeof sd !== 'string' || typeof ed !== 'string' || !ISO_DATE_RE.test(sd) || !ISO_DATE_RE.test(ed)) {
      return jsonResponse({ error: `Invalid date format for '${label || 'a range'}'.` }, 400);
    }
    const sdDate = new Date(sd + 'T00:00:00Z');
    const edDate = new Date(ed + 'T00:00:00Z');
    if (isNaN(sdDate.getTime()) || isNaN(edDate.getTime())) {
      return jsonResponse({ error: `Invalid date format for '${label || 'a range'}'.` }, 400);
    }
    if (edDate < sdDate) {
      return jsonResponse({ error: `End date is before start date for '${label || 'a range'}'.` }, 400);
    }
    const spanDays = Math.floor((edDate.getTime() - sdDate.getTime()) / MS_PER_DAY) + 1;
    if (spanDays > MAX_RANGE_DAYS) {
      return jsonResponse({ error: `Date range '${label || 'a range'}' is too large (max ${MAX_RANGE_DAYS} days).` }, 400);
    }
    totalDays += spanDays;
  }
  if (totalDays > MAX_TOTAL_DAYS) {
    return jsonResponse({ error: `Combined date ranges are too large (max ${MAX_TOTAL_DAYS} days total).` }, 400);
  }

  // Optional manual NCEI station (issue #40). Checked against the station
  // index here, before any upstream call. Without the flag the field is
  // ignored, so the search behaves exactly as before.
  let manualStation = null;
  if (body.station_id != null && body.station_id !== '') {
    const id = normalizeStationId(body.station_id);
    if (!id) {
      return jsonResponse({ error: 'NCEI station IDs are 11 letters and digits, for example USW00013891.' }, 400);
    }
    if (await hasFlag(request, env, 'station-override')) {
      manualStation = await getStationById(id, env);
      if (!manualStation) {
        return jsonResponse({ error: `Station ${id} isn't in the NCEI station list. Check the ID, or clear the field to use the nearest station.` }, 400);
      }
    } else {
      console.log('[Worker:handleSearch] station_id ignored — station-override flag not enabled');
    }
  }

  // Step 1 — Resolve location + country_code
  let lat = null;
  let lon = null;
  let locationLabel = '';
  let countryCode = null;

  try {
    if (mode === 'city') {
      const text = (v) => (typeof v === 'string' ? v.trim() : '');
      const city = text(body.city);
      const state = text(body.state);
      const country = text(body.country);
      if (!city || !state)
        return jsonResponse({ error: 'Please enter both city and state/province.' }, 400);
      // Capped (assessment 2026-11, #8): these form the KV cache key, which
      // KV limits to 512 bytes, and no real place name comes close.
      if (city.length > MAX_PLACE_LEN || state.length > MAX_PLACE_LEN || country.length > MAX_PLACE_LEN)
        return jsonResponse({ error: `City, state and country must each be ${MAX_PLACE_LEN} characters or fewer.` }, 400);
      const geo = await geocodeCityState(city, state, country, env);
      if (!geo) return jsonResponse({ error: 'Could not resolve that location.' }, 404);
      ({ lat, lon, label: locationLabel, country_code: countryCode } = geo);
    } else if (mode === 'latlon') {
      lat = parseFloat(body.lat);
      lon = parseFloat(body.lon);
      if (isNaN(lat) || isNaN(lon))
        return jsonResponse({ error: 'Invalid latitude / longitude values.' }, 400);
      if (lat < -90 || lat > 90 || lon < -180 || lon > 180)
        return jsonResponse({ error: 'Latitude must be between -90 and 90, and longitude between -180 and 180.' }, 400);
      locationLabel = `${lat}, ${lon}`;
      // Reverse-geocode to determine country
      try {
        const rev = await reverseGeocode(lat, lon, env);
        countryCode = rev.country_code;
      } catch (e) {
        console.warn('[Worker:handleSearch] reverse geocode failed — defaulting provider:', e.message);
      }
    } else {
      return jsonResponse({ error: 'Invalid search mode.' }, 400);
    }
  } catch (err) {
    console.error('[Worker:handleSearch] geocoding failed:', err.message);
    return jsonResponse({ error: 'Could not resolve that location. Please try again.' }, 500);
  }

  let provider = getProviderForCountry(countryCode);
  const isFallback = !!countryCode && !COUNTRY_PROVIDER_MAP[countryCode.toLowerCase()];
  let providerFallback = false;   // true if the primary provider failed and we fell back to Open-Meteo
  let fallbackReason = '';        // human-readable reason for the fallback
  // Log only non-identifying routing info — never the coordinates or label.
  console.log('[Worker:handleSearch] geocoded — country:', countryCode, 'provider:', provider, 'fallback:', isFallback);

  if (manualStation && provider !== 'ncei') {
    return jsonResponse({ error: 'A specific NCEI station can only be used for locations in the United States. Clear the station ID to search this location.' }, 400);
  }

  // Step 2 — Resolve data source (station for NCEI, grid point for Open-Meteo)
  let station;
  let nearbyStations = [];
  let recommendedStationId = null;
  let nearbyPromise = null; // manual station: the nearby lookup runs alongside the data fetch
  const makeOpenMeteoStation = () => ({
    station_id: `OM:${lat.toFixed(4)},${lon.toFixed(4)}`,
    station_name: 'Open-Meteo Grid Point',
    station_lat: lat,
    station_lon: lon,
    distance_miles: 0,
  });

  if (manualStation) {
    station = stationResult(manualStation, lat, lon, 'manual');
    nearbyPromise = findNearestStation(lat, lon, env).catch((err) => {
      console.warn('[Worker:handleSearch] nearby station lookup failed (manual station in use):', err.message);
      return { station: null, nearby: [] };
    });
  } else if (provider === 'ncei') {
    try {
      ({ station, nearby: nearbyStations } = await findNearestStation(lat, lon, env));
      recommendedStationId = station ? station.station_id : null;
    } catch (err) {
      console.error('[Worker:handleSearch] NCEI station lookup FAILED:', err.message);
      console.warn('[Worker:handleSearch] falling back to Open-Meteo due to station lookup failure');
      provider = 'open-meteo';
      providerFallback = true;
      fallbackReason = `NCEI station lookup failed (${err.message}). Using Open-Meteo as a fallback data source.`;
      station = makeOpenMeteoStation();
    }
    if (!station) {
      console.warn('[Worker:handleSearch] no NCEI station found with recent temperature data — falling back to Open-Meteo');
      provider = 'open-meteo';
      providerFallback = true;
      fallbackReason = 'No NCEI weather stations with recent temperature data were found near this location. Using Open-Meteo as a fallback data source.';
      station = makeOpenMeteoStation();
    }
  } else {
    // Open-Meteo (and future grid-based providers) use lat/lon directly
    station = makeOpenMeteoStation();
  }

  // For grid providers the station_id embeds the user's coordinates, so only
  // log a concrete station id for NCEI (public weather-station identifiers).
  const loggedStationId = provider === 'ncei' ? station.station_id : '(grid point)';
  console.log('[Worker:handleSearch] resolved station:', loggedStationId, station.station_name, '| provider:', provider, '| providerFallback:', providerFallback);

  // Step 3 — Fetch data per date range (already validated in step 0)
  console.log('[Worker:handleSearch] using', provider, '| station:', loggedStationId, '— fetching', dateRanges.length, 'date range(s)');

  // Fetch Open-Meteo forecast once (used for all ranges, regardless of provider)
  let forecastDays = [];
  let forecastUnavailable = false;
  try {
    forecastDays = await getForecastOpenMeteo(lat, lon);
    console.log('[Worker:handleSearch] Open-Meteo forecast fetched:', forecastDays.length, 'days');
  } catch (e) {
    console.warn('[Worker:handleSearch] forecast fetch failed — forecast will be skipped:', e.message);
    forecastUnavailable = true;
  }
  const today = formatDate(new Date());
  // The forecast horizon (today .. today+15) is anchored to the current date, not
  // to any range's requested end date — so a range whose end reaches today (e.g.
  // the common "End = today" case) still gets the full 16-day forecast appended
  // past it, per the documented behavior.
  const forecastHorizonEnd = forecastDays.length
    ? forecastDays.reduce((max, f) => (f.date > max ? f.date : max), forecastDays[0].date)
    : today;

  // Fetch all date ranges in parallel
  let resultsByRange;
  let nceiObservedDays = 0; // days with a temperature reading, across ranges
  let serviceErrors = [];  // Track which services had issues
  try {
    resultsByRange = await Promise.all(
      dateRanges.map(async (dr) => {
        const label = dr.label || '';
        const sd = dr.startDate;
        const ed = dr.endDate;

        let temps;
        if (provider === 'ncei') {
          try {
            temps = await getWeatherData(station.station_id, sd, ed);
            nceiObservedDays += temps.filter((t) => t.TMIN != null || t.TMAX != null).length;
            console.log('[Worker:handleSearch] NCEI data fetched for range "' + label + '":', temps.length, 'records');
          } catch (nceiErr) {
            console.error('[Worker:handleSearch] NCEI data fetch FAILED for range "' + label + '":', nceiErr.message);
            console.warn('[Worker:handleSearch] falling back to Open-Meteo for range "' + label + '"');
            try {
              temps = await getWeatherDataOpenMeteo(lat, lon, sd, ed);
              console.log('[Worker:handleSearch] Open-Meteo fallback data fetched for range "' + label + '":', temps.length, 'records');
            } catch (omErr) {
              console.error('[Worker:handleSearch] Open-Meteo fallback ALSO failed for range "' + label + '":', omErr.message);
              serviceErrors.push({ service: 'Open-Meteo', error: omErr.message });
              throw new Error(`Both NCEI and Open-Meteo are unavailable: ${nceiErr.message} / ${omErr.message}`);
            }
            if (!providerFallback) {
              providerFallback = true;
              fallbackReason = `NCEI data request failed (${nceiErr.message}). Some or all date ranges used Open-Meteo as a fallback data source.`;
            }
          }
        } else {
          try {
            temps = await getWeatherDataOpenMeteo(lat, lon, sd, ed);
            console.log('[Worker:handleSearch] Open-Meteo data fetched for range "' + label + '":', temps.length, 'records');
          } catch (omErr) {
            console.error('[Worker:handleSearch] Open-Meteo FAILED for range "' + label + '":', omErr.message);
            serviceErrors.push({ service: 'Open-Meteo', error: omErr.message });
            throw omErr;
          }
        }

        // Append forecast days that fall after the last actual data point.
        // Find the last date that has real temperature data (not null-filled
        // placeholders). If the range contains no observations at all (e.g. a
        // wholly future range), every day in it is eligible for forecast data.
        let lastActualDate = null;
        for (let i = temps.length - 1; i >= 0; i--) {
          if (temps[i].TMIN != null && temps[i].TMAX != null) {
            lastActualDate = temps[i].date;
            break;
          }
        }
        // Only extend past the range's requested end date when that end date
        // reaches today — a wholly historical range (ed < today) has no
        // business pulling in the current 16-day forecast window.
        const forecastCutoff = ed >= today ? forecastHorizonEnd : ed;
        const forecast = forecastDays.filter(f =>
          f.date <= forecastCutoff && (lastActualDate === null ? f.date >= sd : f.date > lastActualDate));
        console.log('[Worker:handleSearch] appending', forecast.length, 'forecast days after', lastActualDate || '(no observations)', 'to range "' + label + '"');

        // Replace null-filled placeholders within the requested range with
        // forecast data, then append any remaining forecast days that fall
        // after `ed` (the 16-day horizon extending past the range's end).
        const forecastByDate = {};
        for (const f of forecast) forecastByDate[f.date] = f;
        const tempDates = new Set(temps.map(t => t.date));
        const merged = temps.map(t => forecastByDate[t.date] || t);
        const extraForecastDays = forecast
          .filter(f => !tempDates.has(f.date))
          .sort((a, b) => a.date.localeCompare(b.date));
        const combined = merged.concat(extraForecastDays);
        const tempsWithAccum = calculatePrecipAccumulation(combined);
        const effectiveEnd = combined.length ? combined[combined.length - 1].date : ed;

        return { label, startDate: sd, endDate: effectiveEnd, temperatures: tempsWithAccum };
      }),
    );
  } catch (err) {
    console.error('[Worker:handleSearch] data fetch failed entirely:', err.message, err.stack);
    // Provide service-specific error messaging
    const isTransient = /502|503|504|after \d+ attempts/.test(err.message);
    const serviceName = serviceErrors.length ? serviceErrors[0].service : 'the weather data provider';
    const userMessage = isTransient
      ? `${serviceName} is currently experiencing an outage and is not responding. Please try again in a few minutes.`
      : 'Failed to retrieve weather data. Please try again later.';
    return jsonResponse({
      error: userMessage,
      service_error: {
        transient: isTransient,
        service: serviceName,
      },
    }, 503);
  }

  if (providerFallback) {
    console.warn('[Worker:handleSearch] PROVIDER FALLBACK active — reason:', fallbackReason);
  }

  // A manually chosen station may be precipitation-only, or not have reported
  // for these dates. Say so rather than draw an empty chart. Wholly future
  // ranges are exempt: they never have observations.
  if (manualStation && !providerFallback && nceiObservedDays === 0 && dateRanges.some((dr) => dr.startDate <= today)) {
    console.warn('[Worker:handleSearch] manual station', station.station_id, 'returned no temperature observations');
    return jsonResponse({
      error: `Station ${station.station_id} (${station.station_name}) has no temperature readings for the selected dates. Choose another station, or clear the station ID to use the nearest one.`,
    }, 422);
  }
  if (nearbyPromise) {
    const auto = await nearbyPromise;
    nearbyStations = auto.nearby;
    recommendedStationId = auto.station ? auto.station.station_id : null;
  }

  console.log('[Worker:handleSearch] returning', resultsByRange.length, 'range(s) of data | provider:', provider, '| fallback:', isFallback, '| providerFallback:', providerFallback);
  return jsonResponse({
    location: locationLabel,
    search_lat: lat,
    search_lon: lon,
    country_code: countryCode,
    provider,
    is_fallback: isFallback,
    provider_fallback: providerFallback,
    fallback_reason: fallbackReason,
    forecast_unavailable: forecastUnavailable,
    station,
    nearby_stations: provider === 'ncei' ? nearbyStations : [],
    recommended_station_id: provider === 'ncei' ? recommendedStationId : null,
    ranges: resultsByRange,
  });
}

// ── Season vs. normal (feature flag: season-normals) ──────────────
// Raw daily TMIN/TMAX for the 1991–2020 WMO standard normal period plus the
// previous calendar year, for the location a search already resolved. The
// client computes GDD per year with its own base/cap/start settings
// (computeGDD in public/ento-gdd.js) and averages them — averaging GDD, not
// temperatures, since GDD isn't linear in temperature. Returning temperatures
// rather than GDD also means one cached response serves every GDD setting.
const NORMALS_FIRST_YEAR = 1991;
const NORMALS_LAST_YEAR = 2020;
const NORMALS_MIN_COMPLETE_YEARS = 20; // fewer usable station years → use the Open-Meteo grid instead
const NORMALS_YEAR_COMPLETENESS = 0.9; // a year counts if ≥ 90% of its days have TMIN and TMAX
const PREV_YEAR_CACHE_TTL = 30 * 24 * 3600; // NCEI revises recent data for a while
const GRID_NORMALS_CACHE_TTL = 90 * 24 * 3600; // per-0.01° grid cell; station normals (a closed set) never expire

// Daily records → { "1991": [[tmin, tmax], …from Jan 1], … }, one decimal place.
function packYears(records) {
  const years = {};
  for (const r of records) {
    const y = r.date.slice(0, 4);
    (years[y] = years[y] || []).push([r.TMIN, r.TMAX]);
  }
  return years;
}

function completeYears(years) {
  return Object.keys(years).filter((y) => {
    const days = years[y];
    const ok = days.filter(([lo, hi]) => lo != null && hi != null).length;
    return ok >= NORMALS_YEAR_COMPLETENESS * days.length;
  });
}

async function fetchYears(source, stationId, lat, lon, firstYear, lastYear) {
  // A decade per request keeps each upstream response modest.
  const chunks = [];
  for (let y = firstYear; y <= lastYear; y += 10) chunks.push([y, Math.min(y + 9, lastYear)]);
  const parts = await Promise.all(chunks.map(([a, b]) => source === 'ncei'
    ? getWeatherData(stationId, `${a}-01-01`, `${b}-12-31`)
    : getWeatherDataOpenMeteo(lat, lon, `${a}-01-01`, `${b}-12-31`)));
  return packYears(parts.flat());
}

async function cachedJson(env, key, ttl, produce) {
  try {
    const hit = await env.GEOCODE_CACHE.get(key, 'json');
    if (hit) return hit;
  } catch (e) { console.warn('[Worker:normals] KV read failed:', e.message); }
  const value = await produce();
  try {
    await env.GEOCODE_CACHE.put(key, JSON.stringify(value), ttl ? { expirationTtl: ttl } : undefined);
  } catch (e) { console.warn('[Worker:normals] KV write failed:', e.message); }
  return value;
}

async function handleNormals(request, env) {
  const parsed = await readJsonBody(request, 8_192);
  if (!parsed.ok) return privateJson({ error: parsed.error }, parsed.status);
  const body = parsed.data;

  // The client sends back what /api/search resolved, so no geocoding here.
  // Coordinates are rounded to 0.01° (~1 km) — far finer than the reanalysis
  // grid — so nearby searches share a cache entry.
  const lat = Math.round(parseFloat(body.lat) * 100) / 100;
  const lon = Math.round(parseFloat(body.lon) * 100) / 100;
  if (isNaN(lat) || isNaN(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
    return privateJson({ error: 'Invalid latitude / longitude values.' }, 400);
  }
  // The station must be a real one from stations.json (assessment 2026-11,
  // #7): its normals are cached with no expiry, so an arbitrary id would
  // let a caller create permanent KV entries and upstream fetches at will.
  // The canonical id from the index is used, so case variants share a key.
  let stationId = null;
  if (body.provider === 'ncei' && typeof body.station_id === 'string' && /^[A-Za-z0-9]{11}$/.test(body.station_id)) {
    const known = await getStationById(body.station_id, env);
    stationId = known ? known.id : null;
  }
  const gridKey = `${lat.toFixed(2)},${lon.toFixed(2)}`;
  const prevYear = new Date().getUTCFullYear() - 1;

  // Normals: station first (US), grid otherwise or when the station's
  // history is too short. Cached indefinitely — the period is closed.
  let normals = null;
  if (stationId) {
    try {
      normals = await cachedJson(env, `normals:v1:ncei:${stationId}`, 0, async () => {
        const years = await fetchYears('ncei', stationId, lat, lon, NORMALS_FIRST_YEAR, NORMALS_LAST_YEAR);
        return { source: 'ncei', years };
      });
      if (completeYears(normals.years).length < NORMALS_MIN_COMPLETE_YEARS) {
        console.log('[Worker:normals] station', stationId, 'has', completeYears(normals.years).length, 'complete years — using grid');
        normals = null;
      }
    } catch (err) {
      console.warn('[Worker:normals] NCEI normals failed — using grid:', err.message);
      normals = null;
    }
  }
  if (!normals) {
    // Grid normals expire (assessment 2026-11, #7): there are ~6.5 billion
    // possible 0.01° cells, so a permanent entry per cell is unbounded.
    normals = await cachedJson(env, `normals:v1:om:${gridKey}`, GRID_NORMALS_CACHE_TTL, async () => {
      const years = await fetchYears('open-meteo', null, lat, lon, NORMALS_FIRST_YEAR, NORMALS_LAST_YEAR);
      return { source: 'open-meteo', years };
    });
  }
  const used = completeYears(normals.years);
  const normalYears = {};
  for (const y of used) normalYears[y] = normals.years[y];

  // Previous calendar year, from the same source as the normals.
  let previous = null;
  try {
    const id = normals.source === 'ncei' ? `ncei:${stationId}` : `om:${gridKey}`;
    previous = await cachedJson(env, `prevyear:v1:${id}:${prevYear}`, PREV_YEAR_CACHE_TTL, async () => {
      const years = await fetchYears(normals.source, stationId, lat, lon, prevYear, prevYear);
      return { year: prevYear, days: years[String(prevYear)] || [] };
    });
  } catch (err) {
    console.warn('[Worker:normals] previous year fetch failed:', err.message);
  }

  console.log('[Worker:normals] source:', normals.source, '| years used:', used.length, '| previous year:', previous ? previous.year : 'none');
  return privateJson({
    source: normals.source,
    period: [NORMALS_FIRST_YEAR, NORMALS_LAST_YEAR],
    years_used: used.length,
    years: normalYears,
    previous_year: previous,
  });
}

// ── Feedback → GitHub Issue ────────────────────────────────────────

const GITHUB_REPO_OWNER = 'o-mettam';
const GITHUB_REPO_NAME = 'EntoTools-Production';

const FEEDBACK_TYPE_LABELS = {
  bug: 'bug',
  feature: 'enhancement',
  other: 'feedback',
};

// maskIp / rateLimited live in src/lib/ratelimit.js (shared with the
// sign-up limits in src/routes/account.js).
function feedbackRateLimited(env, ip) {
  return rateLimited(env, ip, 'fb-rl', LIMITS.feedback.limit, LIMITS.feedback.windowSeconds);
}

function searchRateLimited(env, ip) {
  return rateLimited(env, ip, 'search-rl', LIMITS.search.limit, LIMITS.search.windowSeconds);
}

function accountRateLimited(env, ip) {
  return rateLimited(env, ip, 'acct-rl', LIMITS.ceremony.limit, LIMITS.ceremony.windowSeconds);
}

function normalsRateLimited(env, ip) {
  return rateLimited(env, ip, 'normals-rl', LIMITS.normals.limit, LIMITS.normals.windowSeconds);
}

function statusRateLimited(env, ip) {
  return rateLimited(env, ip, 'status-rl', LIMITS.status.limit, LIMITS.status.windowSeconds);
}

// Server-side PII redaction. The client sanitizes before sending, but this
// endpoint writes to a PUBLIC GitHub issue, so we never trust the client and
// re-run redaction here on anything derived from user input.
// KEEP IN SYNC with PII_PATTERNS in public/feedback.js (same rules, object form).
const PII_PATTERNS = [
  // Email addresses
  [/[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/g, '[email redacted]'],
  // IPv4 addresses
  [/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/g, '[ip redacted]'],
  // IPv6 — full form
  [/\b([0-9a-fA-F]{1,4}:){2,7}[0-9a-fA-F]{1,4}\b/g, '[ip redacted]'],
  // IPv6 — "::"-compressed form (e.g. 2001:db8::1, fe80::)
  [/\b([0-9a-fA-F]{1,4}:){1,7}:([0-9a-fA-F]{1,4}(:[0-9a-fA-F]{1,4}){0,6}\b)?/g, '[ip redacted]'],
  // Labelled coordinates at ANY precision (lat: 40.71, "lon":-74, lng=12.5)
  [/\b(lat|latitude|lon|lng|longitude)(["']?\s*[:=]\s*["']?)-?\d{1,3}(\.\d+)?/gi, '$1$2[coord redacted]'],
  // Comma-separated coordinate pairs with 2+ decimals (40.71, -74.05)
  [/-?\d{1,3}\.\d{2,}\s*,\s*-?\d{1,3}\.\d{2,}/g, '[coord redacted]'],
  // Standalone high-precision decimals (4+ places — likely coordinates)
  [/-?\d{1,3}\.\d{4,}/g, '[coord redacted]'],
  // JWTs (header.payload.sig)
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[token redacted]'],
  // Bearer/auth tokens
  [/(Bearer\s+|token[=:]\s*)[\w\-._~+/]+=*/gi, '$1[token redacted]'],
  // Generic long hex/base64 strings (API keys, tokens)
  [/\b[A-Za-z0-9_\-]{32,}\b/g, '[key redacted]'],
];

function redactPii(str) {
  let out = String(str);
  for (const [regex, replacement] of PII_PATTERNS) out = out.replace(regex, replacement);
  return out;
}

// Neutralize Markdown/HTML so user-supplied text can't inject links, images,
// or raw HTML into the public issue. Renders as plain text in GitHub.
function sanitizeIssueText(str, maxLen = 4000) {
  return String(str)
    .slice(0, maxLen)
    .replace(/[<>]/g, (c) => (c === '<' ? '\u2039' : '\u203A')) // ‹ › — strip raw HTML tags
    .replace(/[\\`*_~#\[\]()|!]/g, '\\$&');                      // escape Markdown control chars, backslash included, or "\![x](…)" un-escapes itself
}

async function handleFeedback(request, env) {
  // Scope CORS to known origins for this state-changing endpoint.
  const allowedOrigins = allowedOriginsFor(new URL(request.url));
  const origin = request.headers.get('Origin');
  const cors = allowedOrigins.has(origin)
    ? { 'Access-Control-Allow-Origin': origin, 'Vary': 'Origin' }
    : { 'Access-Control-Allow-Origin': 'null' };
  const reply = (data, status = 200) => jsonResponse(data, status, cors);

  // Require an allowlisted Origin. This blocks opportunistic cross-site browser
  // submissions; it is defence-in-depth only (see ALLOWED_ORIGINS note). The
  // per-IP rate limit is what actually caps automated abuse.
  if (!allowedOrigins.has(origin)) {
    console.warn('[Worker:handleFeedback] rejected disallowed/missing origin:', origin);
    return reply({ error: 'Forbidden.' }, 403);
  }

  // Per-IP rate limiting to prevent GitHub issue spam.
  const ip = request.headers.get('CF-Connecting-IP') || '';
  if (await feedbackRateLimited(env, ip)) {
    console.warn('[Worker:handleFeedback] rate limit exceeded for IP:', maskIp(ip));
    return reply({ error: 'Too many feedback submissions. Please try again later.' }, 429);
  }

  const parsed = await readJsonBody(request, 65_536);
  if (!parsed.ok) return reply({ error: parsed.error }, parsed.status);
  const { type, title, description, email, page, app_version, console_logs } = parsed.data;

  if (typeof title !== 'string' || !title.trim()) {
    return reply({ error: 'A title is required.' }, 400);
  }
  if (typeof description !== 'string' || !description.trim()) {
    return reply({ error: 'A description is required.' }, 400);
  }
  const trimmedEmail = typeof email === 'string' ? email.trim() : '';
  // Length check first: the pattern backtracks quadratically on long
  // dot-heavy input, and 254 is the longest valid address anyway.
  if (trimmedEmail && (trimmedEmail.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail))) {
    return reply({ error: 'Please enter a valid email address, or leave it blank.' }, 400);
  }

  const token = env.GITHUB_TOKEN;
  if (!token) {
    console.error('[Worker:handleFeedback] GITHUB_TOKEN secret is not configured');
    return reply({ error: 'Feedback submission is not configured on this server.' }, 500);
  }

  const feedbackType = typeof type === 'string' ? type : 'other';
  const label = FEEDBACK_TYPE_LABELS[feedbackType] || 'feedback';

  // Build issue body. All user-supplied fields are PII-redacted AND
  // Markdown/HTML-sanitized server-side — this issue is PUBLIC, so emails,
  // IPs, coordinates, and token-like strings pasted into any field must
  // never reach it.
  let issueBody = sanitizeIssueText(redactPii(description.trim()));
  issueBody += '\n\n---\n';
  issueBody += `**Type:** ${sanitizeIssueText(feedbackType, 40)}\n`;
  if (typeof page === 'string' && page.startsWith('/')) {
    issueBody += `**Page:** ${sanitizeIssueText(redactPii(page), 200)}\n`;
  }
  if (app_version != null) issueBody += `**App version:** ${sanitizeIssueText(String(app_version), 40)}\n`;
  // Contact email is deliberately NOT PII-redacted — the reporter opted in to
  // sharing it so they can be followed up with. It is still Markdown/HTML-sanitized.
  if (trimmedEmail) issueBody += `**Contact email:** ${sanitizeIssueText(trimmedEmail, 200)}\n`;
  issueBody += `**Submitted:** ${new Date().toISOString()}\n`;

  if (typeof console_logs === 'string' && console_logs.trim()) {
    // Re-run PII redaction server-side, then neutralize backtick fences so logs
    // can't break out of the code block.
    const safeLogs = redactPii(console_logs.trim().slice(0, 5000)).replace(/`/g, '\u2018');
    issueBody += '\n<details>\n<summary>Browser Console Logs (PII sanitized)</summary>\n\n```\n';
    issueBody += safeLogs;
    issueBody += '\n```\n</details>\n';
  }

  const issuePayload = {
    title: `[Feedback] ${sanitizeIssueText(redactPii(title.trim()), 200)}`,
    body: issueBody,
    labels: [label, 'Needs Triage'],
  };

  console.log('[Worker:handleFeedback] creating GitHub issue:', issuePayload.title);

  const ghResp = await fetchWithTimeout(
    `https://api.github.com/repos/${GITHUB_REPO_OWNER}/${GITHUB_REPO_NAME}/issues`,
    {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Accept': 'application/vnd.github+json',
        'User-Agent': USER_AGENT,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(issuePayload),
    },
    10_000,
  );

  if (!ghResp.ok) {
    const errText = await ghResp.text();
    console.error('[Worker:handleFeedback] GitHub API error:', ghResp.status, errText);
    return reply({ error: 'Failed to submit feedback. Please try again later.' }, 502);
  }

  const issue = await ghResp.json();
  console.log('[Worker:handleFeedback] issue created:', issue.html_url);

  return reply({ success: true, issue_url: issue.html_url });
}

// ── Status / Health Checks ────────────────────────────────────────
// Service definitions + the check itself live in src/lib/status.js (shared
// with the admin portal's Status tab).
async function handleStatusCheck(url) {
  const service = url.searchParams.get('service');
  if (!STATUS_SERVICES[service]) return jsonResponse({ error: 'Unknown service' }, 400);
  return jsonResponse(await checkService(service));
}

// ── Worker entry point ────────────────────────────────────────────

// www → apex (assessment 2026-11b, #2). The session cookie is host-only
// since v1.12.2 (__Host-ento_session), which relies on every visit landing
// on the apex. That was meant to be a Cloudflare Redirect Rule, but checked
// live on 2026-11-20 www.entotools.org still served the site itself (200),
// so a sign-in on one host looked signed out on the other (#38/#39). Doing
// it here means it can't depend on dashboard state. 301 for GET/HEAD; 308
// for anything else so a method and body are never silently dropped.
const CANONICAL_HOST = 'entotools.org';
const REDIRECT_TO_CANONICAL = new Set(['www.entotools.org']);

// Applied to every response (assessment 2026-11b, #4): ensures Worker-built
// JSON/redirects/errors carry the same baseline headers as static Pages assets,
// plus COOP on HTML and CORP/no-store on private account/normals APIs.
function withBaseHeaders(response, requestUrl) {
  const pathname = requestUrl.pathname;
  const isLocal = requestUrl.hostname === 'localhost' || requestUrl.hostname === '127.0.0.1' || requestUrl.hostname === '[::1]';
  const isPrivateApi = pathname === '/api/normals' || pathname.startsWith('/api/account/');
  const contentType = response.headers.get('Content-Type') || '';
  const isHtml = contentType.includes('text/html');

  const apply = (headers) => {
    if (!headers.get('X-Content-Type-Options')) headers.set('X-Content-Type-Options', 'nosniff');
    if (!headers.get('X-Frame-Options')) headers.set('X-Frame-Options', 'DENY');
    if (!headers.get('Referrer-Policy')) headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
    if (!headers.get('Permissions-Policy')) headers.set('Permissions-Policy', 'geolocation=(), camera=(), microphone=(), payment=(), usb=(), interest-cohort=()');
    if (!isLocal && !headers.get('Strict-Transport-Security')) {
      headers.set('Strict-Transport-Security', 'max-age=63072000; includeSubDomains');
    }
    if (isHtml && !headers.get('Cross-Origin-Opener-Policy')) {
      headers.set('Cross-Origin-Opener-Policy', 'same-origin');
    }
    if (isPrivateApi) {
      if (!headers.get('Cross-Origin-Resource-Policy')) headers.set('Cross-Origin-Resource-Policy', 'same-origin');
      if (!headers.get('Cache-Control')) headers.set('Cache-Control', 'no-store');
    }
  };

  try {
    apply(response.headers);
    return response;
  } catch (e) {
    // Headers from ASSETS.fetch() / Response.redirect() are immutable.
    const copy = new Response(response.body, response);
    apply(copy.headers);
    return copy;
  }
}

export default {
  async fetch(request, env) {
    const requestUrl = new URL(request.url);
    return withBaseHeaders(await route(request, env), requestUrl);
  },
};

async function route(request, env) {
    const url = new URL(request.url);
    console.log('[Worker] incoming', request.method, url.pathname);

    if (REDIRECT_TO_CANONICAL.has(url.hostname)) {
      const target = `https://${CANONICAL_HOST}${url.pathname}${url.search}`;
      const status = request.method === 'GET' || request.method === 'HEAD' ? 301 : 308;
      return new Response(null, { status, headers: { Location: target } });
    }

    // CORS preflight. Only the genuinely public, unauthenticated endpoints
    // (/api/search, /api/status/*) get a cross-origin grant; every other path
    // (account, feedback, admin) is same-origin only and answers preflight
    // with a bare 204 — no Allow-Origin, so the browser refuses the real
    // request. Previously this granted "*" for every path on the site.
    if (request.method === 'OPTIONS') {
      const isPublicApi = url.pathname === '/api/search' || url.pathname.startsWith('/api/status/');
      if (!isPublicApi) return new Response(null, { status: 204 });
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type',
          'Access-Control-Max-Age': '86400',
        },
      });
    }

    // API routes
    if (url.pathname === '/api/search' && request.method === 'POST') {
      // Per-IP rate limiting to protect upstream providers (Nominatim/NCEI/
      // Open-Meteo) from abuse through this open, unauthenticated endpoint.
      const ip = request.headers.get('CF-Connecting-IP') || '';
      if (await searchRateLimited(env, ip)) {
        console.warn('[Worker:handleSearch] rate limit exceeded for IP:', maskIp(ip));
        return jsonResponse({ error: 'Too many requests. Please try again later.' }, 429);
      }
      try {
        return await handleSearch(request, env);
      } catch (err) {
        console.error('[Worker:handleSearch] unexpected error:', err.message, err.stack);
        return jsonResponse({ error: 'An unexpected server error occurred. Please try again.' }, 500);
      }
    }

    // Flag-gated (season-normals): 404 unless the visitor has the flag, so
    // the upstream cost of a 30-year fetch is limited to who can see it.
    // Same-origin only — the body carries a searched location.
    if (url.pathname === '/api/normals' && request.method === 'POST') {
      const site = request.headers.get('Sec-Fetch-Site');
      if (site && site !== 'same-origin' && site !== 'none') return privateJson({ error: 'Forbidden' }, 403);
      const origin = request.headers.get('Origin');
      if (!origin || !allowedAccountOriginsFor(url).has(origin)) return privateJson({ error: 'Forbidden' }, 403);
      if (!(await hasFlag(request, env, 'season-normals'))) return privateJson({ error: 'Not found' }, 404);
      const ip = request.headers.get('CF-Connecting-IP') || '';
      if (await normalsRateLimited(env, ip)) {
        console.warn('[Worker:normals] rate limit exceeded for IP:', maskIp(ip));
        return privateJson({ error: 'Too many requests. Please try again later.' }, 429);
      }
      try {
        return await handleNormals(request, env);
      } catch (err) {
        console.error('[Worker:normals] unexpected error:', err.message, err.stack);
        return privateJson({ error: 'Could not load historical data. Please try again later.' }, 503);
      }
    }

    if (url.pathname === '/api/feedback' && request.method === 'POST') {
      try {
        return await handleFeedback(request, env);
      } catch (err) {
        console.error('[Worker:handleFeedback] unexpected error:', err.message, err.stack);
        return jsonResponse({ error: 'An unexpected server error occurred. Please try again.' }, 500);
      }
    }

    if (url.pathname === '/api/status/ping' && request.method === 'GET') {
      return jsonResponse({ ok: true, ts: Date.now() });
    }

    if (url.pathname === '/api/status/check' && request.method === 'GET') {
      // This endpoint fans out to third-party services, so it needs its own
      // per-IP budget even though the target URLs are allowlisted.
      const ip = request.headers.get('CF-Connecting-IP') || '';
      if (await statusRateLimited(env, ip)) {
        console.warn('[Worker:handleStatusCheck] rate limit exceeded for IP:', maskIp(ip));
        return jsonResponse({ ok: false, error: 'Too many requests. Please try again later.' }, 429);
      }
      try {
        return await handleStatusCheck(url);
      } catch (err) {
        console.error('[Worker:handleStatusCheck] unexpected error:', err.message);
        return jsonResponse({ ok: false, error: 'Status check failed.' });
      }
    }

    // ── Accounts (#35) ────────────────────────────────────────────
    // Same origin-allowlist treatment as /api/feedback — the Origin header is
    // spoofable by non-browser clients, so this is defence-in-depth only; the
    // per-IP rate limit below is what actually caps automated abuse.
    //
    // Applied to state-changing methods ONLY. Browsers do not send an Origin
    // header on same-origin GET/HEAD requests, so checking it there rejected
    // every GET /api/account/session and /credentials call from the site's
    // own pages with a 403 — the login ceremony succeeded, but the page could
    // never read the session back, so it always rendered as logged out
    // (issues #38/#39; present since v1.3.0, copied from the POST-only
    // feedback route where Origin is always present). The read-only GETs
    // are protected by the SameSite=Lax session cookie instead.
    const ACCOUNT_ROUTES = new Set([
      '/api/account/register/options', '/api/account/register/verify',
      '/api/account/login/options', '/api/account/login/verify',
      '/api/account/reauth/options', '/api/account/reauth/verify',
      '/api/account/logout', '/api/account/session',
      '/api/account/credentials', '/api/account/collection',
      '/api/account/sessions', '/api/account/export', '/api/account',
    ]);
    const credentialDeleteMatch = url.pathname.match(/^\/api\/account\/credentials\/([^/]+)$/);
    if (ACCOUNT_ROUTES.has(url.pathname) || credentialDeleteMatch) {
      const isReadOnly = request.method === 'GET' || request.method === 'HEAD';
      const site = request.headers.get('Sec-Fetch-Site');
      if (site && site !== 'same-origin' && site !== 'none') {
        console.warn('[Worker:account] rejected cross-site request:', site);
        return privateJson({ error: 'Forbidden.' }, 403);
      }
      const allowedOrigins = allowedAccountOriginsFor(url);
      const origin = request.headers.get('Origin');
      if (!isReadOnly && !allowedOrigins.has(origin)) {
        console.warn('[Worker:account] rejected disallowed/missing origin:', origin);
        return privateJson({ error: 'Forbidden.' }, 403);
      }
      const isCeremonyStart = url.pathname.endsWith('/options');
      if (isCeremonyStart) {
        const ip = request.headers.get('CF-Connecting-IP') || '';
        if (await accountRateLimited(env, ip)) {
          console.warn('[Worker:account] rate limit exceeded for IP:', maskIp(ip));
          return privateJson({ error: 'Too many attempts. Please try again later.' }, 429);
        }
      }
      try {
        if (url.pathname === '/api/account/register/options' && request.method === 'POST') return await handleRegisterOptions(request, env);
        if (url.pathname === '/api/account/register/verify' && request.method === 'POST') return await handleRegisterVerify(request, env);
        if (url.pathname === '/api/account/login/options' && request.method === 'POST') return await handleLoginOptions(request, env);
        if (url.pathname === '/api/account/login/verify' && request.method === 'POST') return await handleLoginVerify(request, env);
        if (url.pathname === '/api/account/logout' && request.method === 'POST') return await handleLogout(request, env);
        if (url.pathname === '/api/account/session' && request.method === 'GET') return await handleSession(request, env);
        if (url.pathname === '/api/account/credentials' && request.method === 'GET') return await handleListCredentials(request, env);
        if (credentialDeleteMatch && request.method === 'DELETE') return await handleDeleteCredential(request, env, credentialDeleteMatch[1]);
        if (credentialDeleteMatch && request.method === 'PATCH') return await handleRenameCredential(request, env, credentialDeleteMatch[1]);
        if (url.pathname === '/api/account/collection' && request.method === 'GET') return await handleGetCollection(request, env);
        if (url.pathname === '/api/account/collection' && request.method === 'PUT') return await handlePutCollection(request, env);
        if (url.pathname === '/api/account/reauth/options' && request.method === 'POST') return await handleReauthOptions(request, env);
        if (url.pathname === '/api/account/reauth/verify' && request.method === 'POST') return await handleReauthVerify(request, env);
        if (url.pathname === '/api/account/sessions' && request.method === 'GET') return await handleListSessions(request, env);
        if (url.pathname === '/api/account/sessions' && request.method === 'DELETE') return await handleRevokeOtherSessions(request, env);
        if (url.pathname === '/api/account/export' && request.method === 'GET') return await handleExport(request, env);
        if (url.pathname === '/api/account' && request.method === 'DELETE') return await handleDeleteAccount(request, env);
      } catch (err) {
        console.error('[Worker:account] unexpected error:', err.message, err.stack);
        return privateJson({ error: 'An unexpected server error occurred. Please try again.' }, 500);
      }
    }

    // #37 — any visitor reading the feature flags in effect for them ('ga'
    // flags, plus their own 'targeted' assignments when signed in).
    if (url.pathname === '/api/account/flags' && request.method === 'GET') {
      try {
        return await handleMyFlags(request, env);
      } catch (err) {
        console.error('[Worker:flags] unexpected error:', err.message, err.stack);
        return privateJson({ flags: [] }); // fail safe — never block the page over this
      }
    }

    if (url.pathname.startsWith('/api/')) {
      return privateJson({ error: 'Not found' }, 404);
    }

    // ── Admin portal (#36) ──────────────────────────────────────────
    // Not linked anywhere; unauthorized requests get a plain 404, not a
    // login wall, so probing this path looks identical to a typo'd URL.
    if (url.pathname === '/frost/admin' || url.pathname.startsWith('/frost/admin/')) {
      try {
        return await handleAdminRoute(request, env, url.pathname);
      } catch (err) {
        console.error('[Worker:admin] unexpected error:', err.message, err.stack);
        return new Response('Not found', { status: 404 }); // never leak errors on this path either
      }
    }

    // Everything else → static assets from public/.
    //
    // Cache-Control is rewritten here for .js/.css rather than left to
    // public/_headers: verified live that Cloudflare Pages' own default
    // asset cache policy (`max-age=14400`, ~4h) wins over whatever _headers
    // specifies for Cache-Control specifically, even from a rule pattern
    // (`/*`) that's confirmed to work for every other header. Rewriting the
    // response here, in application code, isn't subject to that — it's the
    // one path guaranteed to actually take effect. This is what #33's fix
    // was supposed to be from the start; the _headers version never worked.
    const assetResponse = await env.ASSETS.fetch(request);
    const contentType = assetResponse.headers.get('Content-Type') || '';
    const isCode = url.pathname.endsWith('.js') || url.pathname.endsWith('.css');
    const isHtml = contentType.includes('text/html');
    if (isCode || isHtml) {
      const headers = new Headers(assetResponse.headers);
      if (isCode) headers.set('Cache-Control', 'no-cache');
      // Per-route CSP with this page's inline-script hashes and no
      // 'unsafe-inline' for scripts (src/lib/csp.js, security assessment
      // 2026-09 R4). Set here rather than in public/_headers because the
      // value differs per page.
      if (isHtml) headers.set('Content-Security-Policy', cspForPage(url.pathname, assetResponse.status));
      return new Response(assetResponse.body, {
        status: assetResponse.status,
        statusText: assetResponse.statusText,
        headers,
      });
    }
    return assetResponse;
}
