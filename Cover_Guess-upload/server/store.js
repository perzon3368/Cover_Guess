// Tiny JSON-file store: daily answers, per-user daily progress, stats.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ROOT, config } from './config.js';
import { getPool, getGameByKey } from './games.js';

const FILE = path.join(ROOT, 'data', 'state.json');
let state = { answers: {}, daily: {}, stats: {}, posts: {}, firstDate: null };
try { state = { ...state, ...JSON.parse(fs.readFileSync(FILE, 'utf8')) }; } catch {}

let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    const tmp = FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state));
    fs.renameSync(tmp, FILE);
  }, 300);
}
export function flush() {
  if (!saveTimer) return;
  clearTimeout(saveTimer);
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(state));
}

// ---------- dates ----------
export function todayStr(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: config.timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}
const dayNum = d => Math.round(Date.parse(d + 'T00:00:00Z') / 86400000);
const prevDay = d => new Date((dayNum(d) - 1) * 86400000).toISOString().slice(0, 10);

export function msUntilReset(now = new Date()) {
  // Find the next instant where todayStr() changes (works across DST).
  const today = todayStr(now);
  let lo = now.getTime(), hi = lo + 26 * 3600 * 1000;
  while (hi - lo > 1000) {
    const mid = Math.floor((lo + hi) / 2);
    if (todayStr(new Date(mid)) === today) lo = mid; else hi = mid;
  }
  return hi - now.getTime();
}

export function puzzleNumber(date) {
  if (!state.firstDate) { state.firstDate = date; save(); }
  return dayNum(date) - dayNum(state.firstDate) + 1;
}

// ---------- daily answer ----------
// Chosen once per day and saved, so refreshing the game list never changes today's answer.
// `hasCover(game)` is checked before a game is locked in, so a dead image link never becomes the daily.
const badCovers = new Set();
let picking = null;
export async function dailyGame(date = todayStr(), hasCover = async () => true) {
  const saved = state.answers[date];
  if (saved) return getGameByKey(saved.key) || saved;
  if (picking) return picking; // avoid two requests picking at once
  picking = (async () => {
    const pool = getPool();
    const used = new Set(Object.values(state.answers).map(a => a.key));
    for (let attempt = 0; attempt < 15; attempt++) {
      let candidates = pool.filter(g => !used.has(g.key) && !badCovers.has(g.key));
      if (!candidates.length) candidates = pool.filter(g => !badCovers.has(g.key));
      if (!candidates.length) return null;
      const h = crypto.createHash('sha256').update(config.salt + date + ':' + attempt).digest();
      const pick = candidates[h.readUInt32BE(0) % candidates.length];
      if (!(await hasCover(pick))) { badCovers.add(pick.key); console.warn('[daily] no cover for', pick.name); continue; }
      state.answers[date] = { key: pick.key, name: pick.name, year: pick.year, cover: pick.cover, series: pick.series, display: pick.display };
      save();
      return pick;
    }
    return null;
  })();
  try { return await picking; } finally { picking = null; }
}
export function markBadCover(key) { badCovers.add(key); }

// ---------- per-user daily progress ----------
export function getDaily(date, userId) {
  return state.daily[date]?.[userId] || null;
}

export function ensureDaily(date, user, guildId) {
  state.daily[date] ||= {};
  const rec = (state.daily[date][user.id] ||= { guesses: [], done: false, won: false, guilds: [] });
  rec.name = user.name;
  rec.avatar = user.avatar;
  if (guildId && !rec.guilds.includes(guildId)) { rec.guilds.push(guildId); save(); }
  return rec;
}

export function recordDailyFinish(date, userId, rec) {
  rec.finishedAt = Date.now();
  const s = (state.stats[userId] ||= { played: 0, wins: 0, streak: 0, maxStreak: 0, dist: [0, 0, 0, 0, 0, 0], lastWin: null });
  s.played++;
  if (rec.won) {
    s.wins++;
    s.streak = s.lastWin === prevDay(date) ? s.streak + 1 : 1;
    s.maxStreak = Math.max(s.maxStreak, s.streak);
    s.lastWin = date;
    s.dist[rec.guesses.length - 1]++;
  } else {
    s.streak = 0;
  }
  pruneOld(date);
  save();
}

export function touch() { save(); }

// Results message ids: posts[date][channelId] = messageId
export function getPost(date, channelId) { return state.posts?.[date]?.[channelId] || null; }
export function setPost(date, channelId, messageId) {
  state.posts ||= {};
  (state.posts[date] ||= {})[channelId] = messageId;
  save();
}

export function getStats(userId) {
  const s = state.stats[userId];
  if (!s) return { played: 0, wins: 0, streak: 0, maxStreak: 0, dist: [0, 0, 0, 0, 0, 0] };
  // A streak is broken if yesterday's puzzle wasn't won.
  const today = todayStr();
  const alive = s.lastWin === today || s.lastWin === prevDay(today);
  return { played: s.played, wins: s.wins, streak: alive ? s.streak : 0, maxStreak: s.maxStreak, dist: s.dist };
}

export function leaderboard(date, guildId) {
  const day = state.daily[date] || {};
  return Object.entries(day)
    .filter(([, r]) => !guildId || r.guilds.includes(guildId))
    .map(([id, r]) => ({
      id, name: r.name, avatar: r.avatar,
      guesses: r.guesses.length, done: r.done, won: r.won, finishedAt: r.finishedAt || null,
      pattern: r.guesses.map(g => (g.correct ? 'c' : g.close ? 'y' : g.skip ? 's' : 'x')).join(''),
    }))
    .sort((a, b) =>
      (b.won - a.won) || (b.done - a.done) ||
      (a.won ? a.guesses - b.guesses : 0) || ((a.finishedAt || 9e15) - (b.finishedAt || 9e15)));
}

function pruneOld(date) {
  const keep = dayNum(date) - 14;
  for (const d of Object.keys(state.daily)) if (dayNum(d) < keep) delete state.daily[d];
  for (const d of Object.keys(state.posts || {})) if (dayNum(d) < keep) delete state.posts[d];
}
