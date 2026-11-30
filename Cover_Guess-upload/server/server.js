// Cover Guess – Discord Activity server. No dependencies; needs Node 20+.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ROOT, config } from './config.js';
import { loadGames, scheduleRefresh, getPool, resolveGuess, normalize, autocompleteList } from './games.js';
import * as store from './store.js';
import { queueResults, handleInteraction, botEnabled } from './discord-bot.js';

const PUBLIC = path.join(ROOT, 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.gif': 'image/gif', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.map': 'application/json',
};

// ---------- helpers ----------
function send(res, status, body, headers = {}) {
  const isBuf = Buffer.isBuffer(body);
  const data = isBuf ? body : JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': isBuf ? 'application/octet-stream' : 'application/json',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(data);
}
const fail = (res, status, error) => send(res, status, { error });

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > 16_384) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {}); } catch { reject(new Error('bad json')); } });
    req.on('error', reject);
  });
}

// ---------- auth ----------
const tokenCache = new Map(); // access_token -> { user, exp }

async function getUser(req) {
  const h = req.headers.authorization || '';
  if (h.startsWith('Bearer ')) {
    const token = h.slice(7);
    const hit = tokenCache.get(token);
    if (hit && hit.exp > Date.now()) return hit.user;
    const r = await fetch('https://discord.com/api/v10/users/@me', { headers: { Authorization: `Bearer ${token}` } });
    if (!r.ok) return null;
    const u = await r.json();
    const user = {
      id: u.id,
      name: u.global_name || u.username,
      avatar: u.avatar ? `https://cdn.discordapp.com/avatars/${u.id}/${u.avatar}.png?size=64` : null,
    };
    tokenCache.set(token, { user, exp: Date.now() + 10 * 60 * 1000 });
    if (tokenCache.size > 5000) tokenCache.delete(tokenCache.keys().next().value);
    return user;
  }
  if (config.allowGuest && h.startsWith('Guest ')) {
    const id = h.slice(6).replace(/[^a-zA-Z0-9-]/g, '').slice(0, 40);
    if (!id) return null;
    return { id: 'guest-' + id, name: 'Guest ' + id.slice(0, 4).toUpperCase(), avatar: null };
  }
  return null;
}

// ---------- puzzles ----------
const practice = new Map(); // userId -> { game, guesses, done, won }

const hasCover = async g => { try { await loadCover(g.cover); return true; } catch { return false; } };

async function newPractice(userId) {
  const pool = getPool();
  const daily = await store.dailyGame(store.todayStr(), hasCover);
  let choices = pool.length > 1 ? pool.filter(g => g.key !== daily?.key) : pool;
  let game = null;
  for (let i = 0; i < 10 && choices.length; i++) {
    const g = choices[crypto.randomInt(choices.length)];
    if (await hasCover(g)) { game = g; break; }
    store.markBadCover(g.key);
    choices = choices.filter(c => c !== g);
  }
  if (!game) throw Object.assign(new Error('Could not load any cover images'), { status: 502 });
  const p = { game, guesses: [], done: false, won: false };
  practice.set(userId, p);
  return p;
}

async function puzzleFor(mode, user, guildId) {
  if (mode === 'practice') {
    const p = practice.get(user.id) || await newPractice(user.id);
    return { game: p.game, rec: p };
  }
  const date = store.todayStr();
  const game = await store.dailyGame(date, hasCover);
  if (!game) throw Object.assign(new Error('Could not load any cover images'), { status: 502 });
  const rec = store.ensureDaily(date, user, guildId);
  return { game, rec, date };
}

function publicState(mode, { game, rec, date }, user) {
  const out = {
    mode,
    maxGuesses: config.maxGuesses,
    guesses: rec.guesses,
    done: rec.done,
    won: rec.won,
    answer: rec.done ? { name: game.display || game.name, year: game.year } : null,
  };
  if (mode === 'daily') {
    out.date = date;
    out.puzzleNo = store.puzzleNumber(date);
    out.resetInMs = store.msUntilReset();
    out.stats = store.getStats(user.id);
  }
  return out;
}

// ---------- cover images ----------
const imgCache = new Map(); // src -> { buf, type }
async function loadCover(src) {
  if (Array.isArray(src)) { // list of fallbacks: first one that works wins
    let last;
    for (const s of src) { try { return await loadCover(s); } catch (e) { last = e; } }
    throw last || new Error('no cover');
  }
  if (imgCache.has(src)) return imgCache.get(src);
  let item;
  if (/^https?:\/\//i.test(src)) {
    const r = await fetch(src);
    if (!r.ok) throw new Error(`cover fetch ${r.status}`);
    const type = r.headers.get('content-type') || 'image/jpeg';
    if (!type.startsWith('image/')) throw new Error('cover is not an image');
    item = { buf: Buffer.from(await r.arrayBuffer()), type };
  } else {
    const file = path.resolve(ROOT, src);
    if (!file.startsWith(path.join(ROOT, 'covers'))) throw new Error('local covers must live in the covers/ folder');
    item = { buf: await fs.promises.readFile(file), type: MIME[path.extname(file).toLowerCase()] || 'image/jpeg' };
  }
  imgCache.set(src, item);
  if (imgCache.size > 150) imgCache.delete(imgCache.keys().next().value);
  return item;
}

// ---------- routes ----------
async function api(req, res, url) {
  const p = url.pathname.replace(/^\/(\.proxy\/)?api/, '');

  if (p === '/config' && req.method === 'GET') {
    return send(res, 200, { appName: config.appName, clientId: config.discordClientId, allowGuest: config.allowGuest, maxGuesses: config.maxGuesses });
  }

  if (p === '/token' && req.method === 'POST') {
    const { code } = await readBody(req);
    if (!code) return fail(res, 400, 'missing code');
    const r = await fetch('https://discord.com/api/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: config.discordClientId,
        client_secret: config.discordClientSecret,
        grant_type: 'authorization_code',
        code,
      }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.access_token) return fail(res, 401, 'token exchange failed');
    return send(res, 200, { access_token: j.access_token });
  }

  const user = await getUser(req);
  if (!user) return fail(res, 401, 'not authenticated');
  if (!getPool().length) return fail(res, 503, 'No games loaded – check IGDB credentials or data/custom-games.json');

  const mode = url.searchParams.get('mode') === 'practice' ? 'practice' : 'daily';
  const guildId = (url.searchParams.get('guild') || '').replace(/\D/g, '').slice(0, 25) || null;
  const channelId = (url.searchParams.get('channel') || '').replace(/\D/g, '').slice(0, 25) || null;

  if (p === '/me' && req.method === 'GET') return send(res, 200, user);

  if (p === '/games' && req.method === 'GET') {
    return send(res, 200, autocompleteList(), { 'Cache-Control': 'private, max-age=3600' });
  }

  if (p === '/state' && req.method === 'GET') {
    return send(res, 200, publicState(mode, await puzzleFor(mode, user, guildId), user));
  }

  if (p === '/cover' && req.method === 'GET') {
    const { game } = await puzzleFor(mode, user, guildId);
    let img;
    try { img = await loadCover(game.cover); }
    catch { return fail(res, 502, 'Could not load the cover image'); }
    return send(res, 200, img.buf, { 'Content-Type': img.type });
  }

  if (p === '/guess' && req.method === 'POST') {
    const body = await readBody(req);
    const pz = await puzzleFor(mode, user, guildId);
    const { game, rec, date } = pz;
    if (rec.done) return fail(res, 409, 'already finished');
    let entry;
    if (body.skip) {
      entry = { text: null, skip: true, correct: false };
    } else {
      const text = String(body.guess || '').slice(0, 200);
      const g = resolveGuess(text);
      if (!g) return fail(res, 400, 'Pick a game from the list');
      if (rec.guesses.some(x => x.text && resolveGuess(x.text) === g)) return fail(res, 400, 'You already guessed that');
      const correct = g.key === game.key || normalize(g.name) === normalize(game.name);
      // "close" = same series (e.g. another Resident Evil) – shown in yellow
      entry = { text: g.display || g.name, skip: false, correct, close: !correct && !!g.series && g.series === game.series };
    }
    rec.guesses.push(entry);
    if (entry.correct) { rec.done = true; rec.won = true; }
    else if (rec.guesses.length >= config.maxGuesses) rec.done = true;
    if (mode === 'daily') {
      if (rec.done) store.recordDailyFinish(date, user.id, rec); else store.touch();
      // Post/refresh today's results message in the channel (first guess and when finished)
      if (rec.guesses.length === 1 || rec.done) queueResults(date, guildId, channelId);
    }
    return send(res, 200, publicState(mode, pz, user));
  }

  if (p === '/practice/new' && req.method === 'POST') {
    await newPractice(user.id);
    return send(res, 200, publicState('practice', await puzzleFor('practice', user, guildId), user));
  }

  if (p === '/leaderboard' && req.method === 'GET') {
    const date = store.todayStr();
    return send(res, 200, { date, puzzleNo: store.puzzleNumber(date), players: store.leaderboard(date, guildId) });
  }

  return fail(res, 404, 'not found');
}

async function serveStatic(req, res, url) {
  let rel = decodeURIComponent(url.pathname.replace(/^\/\.proxy/, ''));
  if (rel === '/' || rel === '') rel = '/index.html';
  const file = path.resolve(PUBLIC, '.' + rel);
  if (!file.startsWith(PUBLIC)) return fail(res, 403, 'forbidden');
  try {
    const buf = await fs.promises.readFile(file);
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': rel === '/index.html' ? 'no-cache' : 'public, max-age=300',
    });
    res.end(buf);
  } catch {
    fail(res, 404, 'not found');
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname === '/interactions' && req.method === 'POST') await handleInteraction(req, res);
    else if (/^\/(\.proxy\/)?api(\/|$)/.test(url.pathname)) await api(req, res, url);
    else if (req.method === 'GET' || req.method === 'HEAD') await serveStatic(req, res, url);
    else fail(res, 405, 'method not allowed');
  } catch (e) {
    console.error(e);
    if (!res.headersSent) fail(res, e.status || 500, e.status ? e.message : e.message === 'bad json' ? 'bad request' : 'server error');
  }
});

await loadGames();
scheduleRefresh();
console.log(botEnabled() ? '[bot] daily results messages: on' : '[bot] daily results messages: off (set DISCORD_BOT_TOKEN to enable)');
if (!config.discordClientId) console.warn('[warn] DISCORD_CLIENT_ID is not set – Discord login will not work.');
if (!fs.existsSync(path.join(PUBLIC, 'vendor', 'discord-sdk.js'))) console.warn('[warn] public/vendor/discord-sdk.js missing – run `npm run build`.');
server.listen(config.port, () => console.log(`${config.appName} listening on http://localhost:${config.port}`));

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { store.flush(); process.exit(0); });
