// Loads the pool of games (name + cover image) the puzzles are drawn from.
// Sources (GAME_SOURCE in .env, comma-separated, e.g. "steam,custom"):
//   steam  – built-in list of popular Steam games (data/steam-games.json); covers come from Steam's CDN, no keys needed
//   igdb   – top games from IGDB (needs free Twitch developer credentials)
//   custom – your own list in data/custom-games.json (local images in covers/ or image URLs)
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, config } from './config.js';

const CACHE_FILE = path.join(ROOT, 'data', 'igdb-cache.json');
const CUSTOM_FILE = path.join(ROOT, 'data', 'custom-games.json');
const STEAM_FILE = path.join(ROOT, 'data', 'steam-games.json');
const WEEK = 7 * 24 * 3600 * 1000;

export function normalize(s) {
  return String(s)
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

let pool = [];          // [{key, name, year, cover (string or list of fallbacks), series, display, aliases[]}]
let guessIndex = new Map(); // normalized guess text -> game

export function getPool() { return pool; }
export function getGameByKey(key) { return pool.find(g => g.key === key) || null; }

// Returns the game a guess refers to, or null if it is not a known game.
export function resolveGuess(text) {
  return guessIndex.get(normalize(text)) ?? null;
}

// Steam cover candidates, best first. Newer games live under store_item_assets.
export function steamCovers(appid) {
  return [
    `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${appid}/library_600x900_2x.jpg`,
    `https://cdn.cloudflare.steamstatic.com/steam/apps/${appid}/library_600x900_2x.jpg`,
    `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${appid}/library_600x900.jpg`,
    `https://cdn.cloudflare.steamstatic.com/steam/apps/${appid}/library_600x900.jpg`,
    // fallback for games whose tall cover uses a newer path: the wide store banner
    `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${appid}/header.jpg`,
    `https://cdn.cloudflare.steamstatic.com/steam/apps/${appid}/header.jpg`,
  ];
}

function loadSteam() {
  try {
    return JSON.parse(fs.readFileSync(STEAM_FILE, 'utf8')).map(([appid, name, year, series]) => ({
      key: `steam:${appid}`, name, year, series: series || null, cover: steamCovers(appid), aliases: [],
    }));
  } catch (e) {
    console.error('[games] could not read data/steam-games.json:', e.message);
    return [];
  }
}

export function autocompleteList() {
  const out = new Set();
  for (const g of pool) {
    out.add(g.display);
    for (const a of g.aliases) out.add(a);
  }
  return [...out].sort((a, b) => a.localeCompare(b));
}

async function igdbToken() {
  const url = 'https://id.twitch.tv/oauth2/token?' + new URLSearchParams({
    client_id: config.igdbClientId,
    client_secret: config.igdbClientSecret,
    grant_type: 'client_credentials',
  });
  const r = await fetch(url, { method: 'POST' });
  if (!r.ok) throw new Error(`Twitch token request failed: ${r.status} ${await r.text()}`);
  return (await r.json()).access_token;
}

async function fetchIgdb() {
  const token = await igdbToken();
  const games = [];
  const pages = Math.ceil(config.igdbPoolSize / 500);
  for (let p = 0; p < pages; p++) {
    const limit = Math.min(500, config.igdbPoolSize - p * 500);
    const body = [
      'fields name, cover.image_id, first_release_date, total_rating_count, franchises;',
      `where cover != null & total_rating_count >= ${config.igdbMinRatings} & version_parent = null & parent_game = null;`,
      'sort total_rating_count desc;',
      `limit ${limit}; offset ${p * 500};`,
    ].join(' ');
    const r = await fetch('https://api.igdb.com/v4/games', {
      method: 'POST',
      headers: { 'Client-ID': config.igdbClientId, Authorization: `Bearer ${token}`, Accept: 'application/json' },
      body,
    });
    if (!r.ok) throw new Error(`IGDB request failed: ${r.status} ${await r.text()}`);
    const rows = await r.json();
    for (const g of rows) {
      if (!g.cover?.image_id || !g.name) continue;
      games.push({
        key: `igdb:${g.id}`,
        name: g.name,
        year: g.first_release_date ? new Date(g.first_release_date * 1000).getUTCFullYear() : null,
        cover: `https://images.igdb.com/igdb/image/upload/t_cover_big_2x/${g.cover.image_id}.jpg`,
        series: g.franchises?.length ? `igdb-f${g.franchises[0]}` : null,
        aliases: [],
      });
    }
    if (rows.length < limit) break;
  }
  return games;
}

async function loadIgdb() {
  let cache = null;
  try { cache = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')); } catch {}
  if (cache && Date.now() - cache.fetchedAt < WEEK && cache.games?.length) return cache.games;
  try {
    const games = await fetchIgdb();
    fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
    fs.writeFileSync(CACHE_FILE, JSON.stringify({ fetchedAt: Date.now(), games }));
    console.log(`[games] fetched ${games.length} games from IGDB`);
    return games;
  } catch (e) {
    console.error('[games] IGDB fetch failed:', e.message);
    if (cache?.games?.length) { console.log('[games] using stale IGDB cache'); return cache.games; }
    return [];
  }
}

function loadCustom() {
  let list;
  try { list = JSON.parse(fs.readFileSync(CUSTOM_FILE, 'utf8')); }
  catch (e) {
    if (e.code !== 'ENOENT') console.error('[games] could not read data/custom-games.json:', e.message);
    return [];
  }
  return list
    .filter(g => g && g.name && g.cover)
    .map(g => ({
      key: `custom:${normalize(g.name)}:${g.year ?? ''}`,
      name: g.name,
      year: g.year ?? null,
      cover: g.cover,
      series: g.series ? normalize(g.series) : null,
      aliases: Array.isArray(g.aliases) ? g.aliases : [],
    }));
}

function buildIndex(games) {
  // Give duplicate names a year suffix so the autocomplete list is unambiguous.
  const counts = new Map();
  for (const g of games) counts.set(normalize(g.name), (counts.get(normalize(g.name)) || 0) + 1);
  const idx = new Map();
  for (const g of games) {
    const base = normalize(g.name);
    g.display = counts.get(base) > 1 && g.year ? `${g.name} (${g.year})` : g.name;
    idx.set(normalize(g.display), g);
    if (!idx.has(base)) idx.set(base, g);
    for (const a of g.aliases) idx.set(normalize(a), g);
  }
  return idx;
}

export async function loadGames() {
  const src = config.gameSource;
  const want = new Set(src.split(/[\s,]+/).filter(Boolean));
  if (want.has('both')) { want.add('igdb'); want.add('custom'); }
  let games = [];
  if (want.has('steam')) games.push(...loadSteam());
  if (want.has('igdb')) games.push(...await loadIgdb());
  if (want.has('custom')) games.push(...loadCustom());
  // de-dupe by key
  const seen = new Set();
  games = games.filter(g => (seen.has(g.key) ? false : seen.add(g.key)));
  guessIndex = buildIndex(games);
  pool = games;
  console.log(`[games] pool ready: ${pool.length} games (source: ${src})`);
  return pool;
}

// Refresh the IGDB list once a week without restarting.
export function scheduleRefresh() {
  if (!/igdb|both/.test(config.gameSource)) return;
  setInterval(() => loadGames().catch(e => console.error(e)), 24 * 3600 * 1000).unref();
}
