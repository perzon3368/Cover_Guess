// Cover Guess – Cloudflare Worker backend.
// Everything runs inside one Durable Object ("Game"), which keeps all saved state (answers, progress,
// Unlimited decks, Streak rooms, stats, results-message ids) in its built-in storage.
// The game page itself is hosted on GitHub Pages. The Wordle-style results picture is drawn by the
// player's game window (proper fonts, no CPU limits) and uploaded here, then posted by the bot.
import { DurableObject } from 'cloudflare:workers';
import STEAM from '../../data/steam-games.json';

const MAX = 6;
const DAY_MS = 86400000;
const KEEP_DAYS = 14;
const ROUND_IDLE_MS = 20 * 60 * 1000; // a Streak round can be restarted after 20 min even if someone is still "playing"

// ---------- games ----------
const normalize = s => String(s).toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
  .replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
const steamCovers = id => [
  `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${id}/library_600x900_2x.jpg`,
  `https://cdn.cloudflare.steamstatic.com/steam/apps/${id}/library_600x900_2x.jpg`,
  `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${id}/library_600x900.jpg`,
  `https://cdn.cloudflare.steamstatic.com/steam/apps/${id}/library_600x900.jpg`,
  `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${id}/header.jpg`,
  `https://cdn.cloudflare.steamstatic.com/steam/apps/${id}/header.jpg`,
];
const POOL = STEAM.map(([appid, name, year, series]) => ({
  key: `steam:${appid}`, appid, name, year, series: series || null, cover: steamCovers(appid),
}));
const BY_KEY = new Map(POOL.map(g => [g.key, g]));
const BY_NAME = new Map(POOL.map(g => [normalize(g.name), g]));
const NAMES = POOL.map(g => g.name).sort((a, b) => a.localeCompare(b));

// Seeded shuffle: everyone with the same seed gets the same order.
function mulberry32(a) {
  return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const deckCache = new Map();
function deck(seed) {
  if (deckCache.has(seed)) return deckCache.get(seed);
  const rnd = mulberry32(seed), order = POOL.map((_, i) => i);
  for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; }
  if (deckCache.size > 200) deckCache.delete(deckCache.keys().next().value);
  deckCache.set(seed, order);
  return order;
}
const randomSeed = () => crypto.getRandomValues(new Uint32Array(1))[0];

// ---------- http helpers ----------
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
};
const json = (status, body, extra = {}) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...CORS, ...extra },
});
const fail = (status, error) => json(status, { error });
const httpError = (status, msg) => Object.assign(new Error(msg), { status });

const dayNum = d => Math.round(Date.parse(d + 'T00:00:00Z') / DAY_MS);
const prevDay = d => new Date((dayNum(d) - 1) * DAY_MS).toISOString().slice(0, 10);
const bool = (v, d) => (v == null || v === '' ? d : /^(1|true|yes|on)$/i.test(v));
const defaultAvatar = id => `https://cdn.discordapp.com/embed/avatars/${/^\d+$/.test(id) ? Number((BigInt(id) >> 22n) % 6n) : 0}.png`;

async function sha32(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return new DataView(buf).getUint32(0);
}

// ---------- Worker entry ----------
export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { headers: CORS });
    return env.GAME.get(env.GAME.idFromName('main')).fetch(request);
  },
};

// ---------- Durable Object ----------
export class Game extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.env = env;
    this.tokens = new Map();     // access_token -> { user, exp }
    this.coverOk = new Map();    // game key -> working image URL
    this.badCovers = new Set();
    this.queues = new Map();     // channelId -> promise chain
    ctx.blockConcurrencyWhile(async () => {
      this.state = (await ctx.storage.get('state')) || {};
      const s = this.state;
      s.answers ||= {}; s.daily ||= {}; s.stats ||= {}; s.posts ||= {}; s.revealed ||= {};
      s.practice ||= {}; s.rooms ||= {}; s.users ||= {};
    });
  }

  get cfg() {
    const e = this.env;
    return {
      appName: e.APP_NAME || 'Cover Guess',
      tz: e.TIMEZONE || 'Europe/London',
      clientId: e.DISCORD_CLIENT_ID || '',
      clientSecret: e.DISCORD_CLIENT_SECRET || '',
      botToken: e.DISCORD_BOT_TOKEN || '',
      publicKey: e.DISCORD_PUBLIC_KEY || '',
      postResults: bool(e.POST_RESULTS, true),
      allowGuest: bool(e.ALLOW_GUEST, true),
      salt: e.PUZZLE_SALT || 'cover-guess',
    };
  }
  get botOn() { return !!(this.cfg.botToken && this.cfg.postResults); }

  save() { return this.ctx.storage.put('state', this.state); }

  // ----- dates -----
  today(now = new Date()) {
    return new Intl.DateTimeFormat('en-CA', { timeZone: this.cfg.tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  }
  msUntilReset() {
    const now = Date.now(), t = this.today();
    let lo = now, hi = now + 26 * 3600 * 1000;
    while (hi - lo > 1000) { const m = Math.floor((lo + hi) / 2); if (this.today(new Date(m)) === t) lo = m; else hi = m; }
    return hi - now;
  }
  puzzleNo(date) {
    if (!this.state.firstDate) { this.state.firstDate = date; this.save(); }
    return dayNum(date) - dayNum(this.state.firstDate) + 1;
  }

  // ----- covers -----
  async loadCover(game) {
    const urls = this.coverOk.has(game.key) ? [this.coverOk.get(game.key)] : game.cover;
    for (const u of urls) {
      try {
        const r = await fetch(u, { cf: { cacheTtl: 7 * 86400, cacheEverything: true } });
        const type = r.headers.get('content-type') || '';
        if (r.ok && type.startsWith('image/')) { this.coverOk.set(game.key, u); return r; }
        await r.body?.cancel();
      } catch {}
    }
    this.coverOk.delete(game.key);
    return null;
  }
  async hasCover(game) {
    if (this.coverOk.has(game.key)) return true;
    const r = await this.loadCover(game);
    if (r) { await r.body?.cancel(); return true; }
    this.badCovers.add(game.key);
    return false;
  }

  // ----- users -----
  rememberUser(user) {
    const u = this.state.users[user.id];
    if (!u || u.name !== user.name || u.avatar !== user.avatar) { this.state.users[user.id] = { name: user.name, avatar: user.avatar }; return true; }
    return false;
  }

  // ----- Daily -----
  async dailyGame(date) {
    const saved = this.state.answers[date];
    if (saved) return BY_KEY.get(saved.key) || saved;
    const used = new Set(Object.values(this.state.answers).map(a => a.key));
    for (let attempt = 0; attempt < 15; attempt++) {
      let c = POOL.filter(g => !used.has(g.key) && !this.badCovers.has(g.key));
      if (!c.length) c = POOL.filter(g => !this.badCovers.has(g.key));
      if (!c.length) return null;
      const pick = c[(await sha32(this.cfg.salt + date + ':' + attempt)) % c.length];
      if (!(await this.hasCover(pick))) continue;
      this.state.answers[date] = { key: pick.key, name: pick.name, year: pick.year, series: pick.series, cover: pick.cover };
      await this.save();
      return pick;
    }
    return null;
  }

  // ----- Unlimited: each player works through their own shuffled deck, so repeats only come after all games -----
  async practiceFor(userId) {
    const ps = this.state.practice;
    let p = ps[userId];
    if (!p) p = ps[userId] = { seed: randomSeed(), pos: 0, guesses: [], done: false, won: false };
    const daily = this.state.answers[this.today()]?.key;
    for (let tries = 0; tries < POOL.length + 1; tries++) {
      if (p.pos >= POOL.length) Object.assign(p, { seed: randomSeed(), pos: 0 });
      const g = POOL[deck(p.seed)[p.pos]];
      if (g.key !== daily && !this.badCovers.has(g.key) && (p.guesses.length || await this.hasCover(g))) return { game: g, rec: p, pid: `p-${p.seed}-${p.pos}` };
      p.pos++; p.guesses = []; p.done = p.won = false;
    }
    throw httpError(502, 'Could not load any cover images');
  }
  nextPractice(userId) {
    const p = this.state.practice[userId];
    if (p) { p.pos++; p.guesses = []; p.done = p.won = false; }
  }

  // ----- Streak battle rooms (one per Discord activity session) -----
  room(roomId, guildId, channelId) {
    const rooms = this.state.rooms;
    let r = rooms[roomId];
    if (!r) r = rooms[roomId] = { round: 1, seed: randomSeed(), started: Date.now(), players: {}, postedRound: 0 };
    if (guildId) r.guild = guildId;
    if (channelId) r.channel = channelId;
    // tidy up rooms nobody has used for 3 days
    for (const [id, x] of Object.entries(rooms)) if (Date.now() - (x.touched || x.started) > 3 * DAY_MS) delete rooms[id];
    r.touched = Date.now();
    return r;
  }
  async streakFor(user, roomId, guildId, channelId) {
    const r = this.room(roomId, guildId, channelId);
    let p = r.players[user.id];
    if (!p) p = r.players[user.id] = { idx: 0, guesses: [], streak: 0, out: false, joined: Date.now() };
    p.name = user.name; p.avatar = user.avatar;
    const order = deck(r.seed);
    for (let tries = 0; tries < 20; tries++) {
      const g = POOL[order[p.idx % order.length]];
      if (p.out || p.guesses.length || (!this.badCovers.has(g.key) && await this.hasCover(g))) return { game: g, rec: p, room: r, pid: `s-${r.round}-${p.idx}` };
      p.idx++;
    }
    throw httpError(502, 'Could not load any cover images');
  }
  roomView(r, userId) {
    const players = Object.entries(r.players)
      .map(([id, p]) => ({ id, name: p.name, avatar: p.avatar, streak: p.streak, out: p.out, tries: p.guesses.length, ended: p.ended || null }))
      .sort((a, b) => (b.streak - a.streak) || (a.out - b.out) || ((a.ended || 9e15) - (b.ended || 9e15)));
    const allOut = players.length > 0 && players.every(p => p.out);
    const me = r.players[userId];
    return {
      round: r.round, started: r.started, players, allOut,
      canNewRound: !!me && me.out && (allOut || Date.now() - r.started > ROUND_IDLE_MS),
    };
  }

  // ----- puzzle dispatcher -----
  async puzzleFor(mode, user, q) {
    if (this.rememberUser(user)) this.save();
    if (mode === 'practice') return { mode, ...(await this.practiceFor(user.id)) };
    if (mode === 'streak') {
      if (!q.room) throw httpError(400, 'missing room');
      return { mode, ...(await this.streakFor(user, q.room, q.guild, q.channel)) };
    }
    const date = this.today();
    const game = await this.dailyGame(date);
    if (!game) throw httpError(502, 'Could not load any cover images');
    const day = (this.state.daily[date] ||= {});
    const rec = (day[user.id] ||= { guesses: [], done: false, won: false, guilds: [] });
    rec.name = user.name; rec.avatar = user.avatar;
    if (q.guild && !rec.guilds.includes(q.guild)) rec.guilds.push(q.guild);
    return { mode, game, rec, date, pid: `d-${date}` };
  }

  stats(userId) {
    const s = this.state.stats[userId];
    if (!s) return { played: 0, wins: 0, streak: 0, maxStreak: 0, dist: [0, 0, 0, 0, 0, 0], bestRun: 0 };
    const t = this.today();
    const alive = s.lastWin === t || s.lastWin === prevDay(t);
    return { played: s.played, wins: s.wins, streak: alive ? s.streak : 0, maxStreak: s.maxStreak, dist: s.dist, bestRun: s.bestRun || 0 };
  }
  statRec(userId) {
    return (this.state.stats[userId] ||= { played: 0, wins: 0, streak: 0, maxStreak: 0, dist: [0, 0, 0, 0, 0, 0], lastWin: null, bestRun: 0 });
  }

  finishDaily(date, userId, rec) {
    rec.finishedAt = Date.now();
    const s = this.statRec(userId);
    s.played++;
    if (rec.won) {
      s.wins++;
      s.streak = s.lastWin === prevDay(date) ? s.streak + 1 : 1;
      s.maxStreak = Math.max(s.maxStreak, s.streak);
      s.lastWin = date;
      s.dist[rec.guesses.length - 1]++;
    } else s.streak = 0;
    const keep = dayNum(date) - KEEP_DAYS;
    for (const key of ['daily', 'posts', 'revealed']) for (const d of Object.keys(this.state[key])) if (dayNum(d) < keep) delete this.state[key][d];
  }

  leaderboard(date, guildId) {
    const day = this.state.daily[date] || {};
    return Object.entries(day)
      .filter(([, r]) => r.guesses.length && (!guildId || r.guilds.includes(guildId)))
      .map(([id, r]) => ({
        id, name: r.name, avatar: r.avatar, guesses: r.guesses.length, done: r.done, won: r.won,
        finishedAt: r.finishedAt || null, started: r.startedAt || null,
        pattern: r.guesses.map(g => (g.correct ? 'c' : g.close ? 'y' : g.skip ? 's' : 'x')).join(''),
        tried: r.guesses.map(g => (g.skip ? null : g.text)),
      }))
      .sort((a, b) => (b.won - a.won) || (b.done - a.done) || (a.won ? a.guesses - b.guesses : 0) || ((a.finishedAt || 9e15) - (b.finishedAt || 9e15)));
  }

  publicState(pz, user, extra = {}) {
    const { mode, game, rec, pid } = pz;
    const out = {
      mode, pid, maxGuesses: MAX, guesses: rec.guesses, done: mode === 'streak' ? rec.out : rec.done, won: mode === 'streak' ? false : rec.won,
      answer: null, ...extra,
    };
    if (out.done) out.answer = { name: game.name, year: game.year };
    if (mode === 'daily') {
      out.date = pz.date; out.puzzleNo = this.puzzleNo(pz.date); out.resetInMs = this.msUntilReset(); out.stats = this.stats(user.id);
    }
    if (mode === 'streak') {
      const v = this.roomView(pz.room, user.id);
      Object.assign(out, { round: v.round, streak: rec.streak, best: this.stats(user.id).bestRun, canNewRound: v.canNewRound, stillPlaying: v.players.filter(p => !p.out).length });
    }
    return out;
  }

  // ----- auth -----
  async getUser(request) {
    const h = request.headers.get('authorization') || '';
    if (h.startsWith('Bearer ')) {
      const token = h.slice(7);
      const hit = this.tokens.get(token);
      if (hit && hit.exp > Date.now()) return hit.user;
      const r = await fetch('https://discord.com/api/v10/users/@me', { headers: { Authorization: `Bearer ${token}` } });
      if (!r.ok) return null;
      const u = await r.json();
      const user = { id: u.id, name: u.global_name || u.username, avatar: u.avatar ? `https://cdn.discordapp.com/avatars/${u.id}/${u.avatar}.png?size=128` : null };
      this.tokens.set(token, { user, exp: Date.now() + 10 * 60 * 1000 });
      if (this.tokens.size > 2000) this.tokens.delete(this.tokens.keys().next().value);
      return user;
    }
    if (this.cfg.allowGuest && h.startsWith('Guest ')) {
      const id = h.slice(6).replace(/[^a-zA-Z0-9-]/g, '').slice(0, 40);
      if (id) return { id: 'guest-' + id, name: 'Guest ' + id.slice(0, 4).toUpperCase(), avatar: null };
    }
    return null;
  }

  // ----- Discord REST -----
  async discord(method, path, body, file) {
    for (let i = 0; i < 3; i++) {
      const init = { method, headers: { Authorization: `Bot ${this.cfg.botToken}` } };
      if (file) {
        const fd = new FormData();
        fd.append('payload_json', JSON.stringify(body));
        fd.append('files[0]', new Blob([file.bytes], { type: file.type }), file.name);
        init.body = fd;
      } else if (body) {
        init.headers['Content-Type'] = 'application/json';
        init.body = JSON.stringify(body);
      }
      const r = await fetch('https://discord.com/api/v10' + path, init);
      if (r.status !== 429) return r;
      const j = await r.json().catch(() => ({}));
      await new Promise(res => setTimeout(res, (j.retry_after || 1) * 1000 + 100));
    }
    throw new Error('rate limited');
  }
  playButton(label = 'Play now!') {
    if (!this.cfg.publicKey) return [];
    return [{ type: 1, components: [{ type: 2, style: 1, label, custom_id: 'cg_play' }] }];
  }
  // Create or edit the one message we keep per key (daily: date+channel). Returns the message id.
  async upsertMessage(slot, channelId, body, file) {
    if (slot.id) {
      const r = await this.discord('PATCH', `/channels/${channelId}/messages/${slot.id}`, body, file);
      if (r.ok) return slot.id;
      if (r.status !== 404) { console.warn('edit failed', r.status, await r.text()); return slot.id; }
    }
    const r = await this.discord('POST', `/channels/${channelId}/messages`, body, file);
    if (!r.ok) { console.warn('post failed', r.status, await r.text()); return null; }
    slot.id = (await r.json()).id;
    return slot.id;
  }
  queue(channelId, fn) {
    const prev = this.queues.get(channelId) || Promise.resolve();
    const next = prev.then(fn).catch(e => console.warn(e.message));
    this.queues.set(channelId, next);
    this.ctx.waitUntil(next);
    return next;
  }
  postSlot(date, channelId, guildId) {
    const day = (this.state.posts[date] ||= {});
    let slot = day[channelId];
    if (typeof slot === 'string') slot = day[channelId] = { id: slot };
    if (!slot) slot = day[channelId] = {};
    if (guildId) slot.guild = guildId;
    return slot;
  }

  // Text line shown above the picture, Wordle-style ("Fil was playing").
  dailyContent(date, guildId, actorName) {
    const players = this.leaderboard(date, guildId);
    const solved = players.filter(p => p.won).length;
    const head = actorName ? `**${actorName.replace(/[*_~`|]/g, '')}** was playing` : `**${this.cfg.appName} #${this.puzzleNo(date)}**`;
    return `${head}\n-# ${players.length} player${players.length === 1 ? '' : 's'} · ${solved} solved · new cover every day`;
  }

  // Text-only message, used the moment someone starts (the picture from the game window replaces it a second later).
  queueDailyText(date, guildId, channelId, actorName) {
    if (!this.botOn || !channelId) return;
    this.queue(channelId, async () => {
      const slot = this.postSlot(date, channelId, guildId);
      if (slot.hasImage) return; // the picture version is already there; the game window keeps it updated
      const E = { c: '🟩', y: '🟨', x: '⬛', s: '⬜' };
      const lines = this.leaderboard(date, guildId).slice(0, 20)
        .map(p => `${[...p.pattern].map(c => E[c]).join('')}  **${p.name}** · ${p.won ? `${p.guesses}/6` : p.done ? 'X/6' : 'playing…'}`);
      const body = { content: `${this.dailyContent(date, guildId, actorName)}\n\n${lines.join('\n')}`, components: this.playButton(), allowed_mentions: { parse: [] } };
      if (await this.upsertMessage(slot, channelId, body)) await this.save();
      await this.ensureRevealAlarm();
    });
  }

  // ----- results picture upload (drawn by the game window) -----
  async uploadResults(user, q, request) {
    if (!this.botOn) return { posted: false, reason: 'bot off' };
    const kind = q.kind === 'streak' ? 'streak' : 'daily';
    const bytes = new Uint8Array(await request.arrayBuffer());
    if (bytes.length < 100 || bytes.length > 4_000_000 || bytes[0] !== 0x89 || bytes[1] !== 0x50) throw httpError(400, 'expected a PNG picture');
    const file = { bytes, type: 'image/png', name: 'cover-guess.png' };
    if (kind === 'daily') {
      const date = this.today();
      const rec = this.state.daily[date]?.[user.id];
      if (!q.channel || !rec?.guesses.length) throw httpError(403, 'play first');
      await this.queue(q.channel, async () => {
        const slot = this.postSlot(date, q.channel, q.guild);
        const body = {
          content: this.dailyContent(date, q.guild, user.name), embeds: [],
          attachments: [{ id: 0, filename: file.name }], components: this.playButton(), allowed_mentions: { parse: [] },
        };
        if (await this.upsertMessage(slot, q.channel, body, file)) { slot.hasImage = true; await this.save(); }
        await this.ensureRevealAlarm();
      });
      return { posted: true };
    }
    // streak round results
    const r = q.room && this.state.rooms[q.room];
    if (!r || !r.channel || !r.players[user.id]) throw httpError(403, 'not in this room');
    const v = this.roomView(r, user.id);
    if (!v.allOut || r.postedRound >= r.round) return { posted: false, reason: 'round not finished or already posted' };
    r.postedRound = r.round;
    await this.save();
    await this.queue(r.channel, async () => {
      const winner = v.players[0];
      const body = {
        content: `**Streak battle – round ${r.round}** 🏆 **${winner.name}** wins with **${winner.streak}** in a row!`,
        attachments: [{ id: 0, filename: file.name }], components: this.playButton('Play again'), allowed_mentions: { parse: [] },
      };
      await this.upsertMessage({}, r.channel, body, file);
    });
    return { posted: true };
  }

  // ----- daily reset: reveal yesterday's answer + everyone's guesses in each channel -----
  async ensureRevealAlarm() {
    const want = Date.now() + this.msUntilReset() + 30_000;
    const cur = await this.ctx.storage.getAlarm();
    if (!cur || cur < Date.now() || cur > want + 60_000) await this.ctx.storage.setAlarm(want);
  }
  async alarm() {
    const today = this.today();
    for (const date of Object.keys(this.state.posts)) {
      if (date >= today) continue;
      const answer = this.state.answers[date];
      if (!answer) continue;
      const game = BY_KEY.get(answer.key) || answer;
      for (const [channelId, slotRaw] of Object.entries(this.state.posts[date])) {
        if (this.state.revealed[date]?.[channelId]) continue;
        (this.state.revealed[date] ||= {})[channelId] = true;
        await this.save();
        const slot = typeof slotRaw === 'string' ? { id: slotRaw } : slotRaw;
        await this.postReveal(date, channelId, slot.guild || null, game).catch(e => console.warn('reveal failed', e.message));
      }
    }
  }
  async postReveal(date, channelId, guildId, game) {
    const players = this.leaderboard(date, guildId);
    if (!players.length) return;
    const medal = ['🥇', '🥈', '🥉'];
    let wi = 0;
    const lines = players.slice(0, 25).map(p => {
      const badge = p.won ? (medal[wi++] || '✅') : '❌';
      const tries = p.tried.map((t, i) => (t == null ? '*skip*' : p.won && i === p.tried.length - 1 ? `**${t}**` : `~~${t}~~`)).join(' → ');
      return `${badge} **${p.name}** · ${p.won ? `${p.guesses}/6` : 'X/6'}\n-# ${tries || '—'}`;
    });
    const cover = await this.loadCover(game);
    const bytes = cover ? new Uint8Array(await cover.arrayBuffer()) : null;
    const embed = {
      color: 0x538d4e,
      title: `${game.name}${game.year ? ` (${game.year})` : ''}`,
      description: lines.join('\n').slice(0, 4000),
      footer: { text: `${this.cfg.appName} #${this.puzzleNo(date)} · today's cover is ready` },
    };
    if (bytes) embed.thumbnail = { url: 'attachment://answer.jpg' };
    const body = {
      content: `**Yesterday's cover was…**`, embeds: [embed], components: this.playButton('Play today\'s'), allowed_mentions: { parse: [] },
      ...(bytes ? { attachments: [{ id: 0, filename: 'answer.jpg' }] } : {}),
    };
    await this.upsertMessage({}, channelId, body, bytes ? { bytes, type: 'image/jpeg', name: 'answer.jpg' } : null);
  }

  // ----- interactions (Play button) -----
  async verifySignature(request, raw) {
    const key = this.cfg.publicKey;
    const sig = request.headers.get('x-signature-ed25519');
    const ts = request.headers.get('x-signature-timestamp');
    if (!key || !sig || !ts) return false;
    const hex = h => new Uint8Array(h.match(/../g).map(b => parseInt(b, 16)));
    try {
      const k = await crypto.subtle.importKey('raw', hex(key), { name: 'Ed25519' }, false, ['verify']);
      return await crypto.subtle.verify('Ed25519', k, hex(sig), new TextEncoder().encode(ts + raw));
    } catch { return false; }
  }
  async interactions(request) {
    const raw = await request.text();
    if (!(await this.verifySignature(request, raw))) return new Response('invalid request signature', { status: 401 });
    const i = JSON.parse(raw);
    let reply;
    if (i.type === 1) reply = { type: 1 };                                     // PING
    else if (i.type === 3 && i.data?.custom_id === 'cg_play') reply = { type: 12 }; // Play button -> launch
    else if (i.type === 2) reply = { type: 12 };
    else reply = { type: 4, data: { content: 'Unknown action', flags: 64 } };
    return new Response(JSON.stringify(reply), { headers: { 'Content-Type': 'application/json' } });
  }

  // ----- router -----
  async fetch(request) {
    try { return await this.route(request); }
    catch (e) {
      console.error(e);
      return fail(e.status || 500, e.status ? e.message : 'server error');
    }
  }

  async route(request) {
    const url = new URL(request.url);
    // Paths may arrive as /api/x, /.proxy/api/x or /x depending on how Discord's URL mapping is set.
    const p = url.pathname.replace(/^\/\.proxy/, '').replace(/^\/api(?=\/|$)/, '') || '/';
    const M = request.method;

    if (p === '/interactions' && M === 'POST') return this.interactions(request);
    if (p === '/' && M === 'GET') return new Response(`${this.cfg.appName} backend is running ✔`, { headers: CORS });

    if (p === '/config' && M === 'GET') {
      return json(200, { appName: this.cfg.appName, clientId: this.cfg.clientId, allowGuest: this.cfg.allowGuest, maxGuesses: MAX, features: ['unlimited', 'streak', 'pid', 'results-image'] });
    }

    if (p === '/token' && M === 'POST') {
      const { code } = await request.json().catch(() => ({}));
      if (!code) return fail(400, 'missing code');
      const r = await fetch('https://discord.com/api/oauth2/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: this.cfg.clientId, client_secret: this.cfg.clientSecret, grant_type: 'authorization_code', code }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j.access_token) return fail(401, 'token exchange failed – check DISCORD_CLIENT_ID / DISCORD_CLIENT_SECRET');
      return json(200, { access_token: j.access_token });
    }

    // Avatar pictures for the results image (served from here so the game window can draw them).
    if (p === '/avatar' && M === 'GET') {
      const id = (url.searchParams.get('u') || '').replace(/[^\w-]/g, '');
      const u = this.state.users[id];
      const src = u?.avatar || defaultAvatar(id);
      const r = await fetch(src, { cf: { cacheTtl: 86400, cacheEverything: true } }).catch(() => null);
      if (!r || !r.ok) return fail(404, 'no avatar');
      return new Response(r.body, { headers: { 'Content-Type': r.headers.get('content-type') || 'image/png', 'Cache-Control': 'public, max-age=3600', ...CORS } });
    }

    const user = await this.getUser(request);
    if (!user) return fail(401, 'not authenticated');

    const mode = ['practice', 'streak'].includes(url.searchParams.get('mode')) ? url.searchParams.get('mode') : 'daily';
    const digits = k => (url.searchParams.get(k) || '').replace(/\D/g, '').slice(0, 25) || null;
    const q = {
      guild: digits('guild'), channel: digits('channel'),
      room: (url.searchParams.get('room') || '').replace(/[^\w-]/g, '').slice(0, 80) || null,
      pid: url.searchParams.get('pid') || null, kind: url.searchParams.get('kind'),
    };

    if (p === '/me' && M === 'GET') return json(200, user);
    if (p === '/games' && M === 'GET') return json(200, NAMES, { 'Cache-Control': 'public, max-age=3600' });

    if (p === '/state' && M === 'GET') {
      const pz = await this.puzzleFor(mode, user, q);
      await this.save();
      return json(200, this.publicState(pz, user));
    }

    if (p === '/cover' && M === 'GET') {
      const pz = await this.puzzleFor(mode, user, q);
      if (q.pid && q.pid !== pz.pid) return fail(409, 'stale'); // the game window is showing an old puzzle
      const r = await this.loadCover(pz.game);
      if (!r) return fail(502, 'Could not load the cover image');
      return new Response(r.body, { headers: { 'Content-Type': r.headers.get('content-type'), 'Cache-Control': 'no-store', 'X-Pid': pz.pid, ...CORS } });
    }

    if (p === '/guess' && M === 'POST') {
      const body = await request.json().catch(() => ({}));
      const pz = await this.puzzleFor(mode, user, q);
      const { game, rec } = pz;
      if (body.pid && body.pid !== pz.pid) return json(409, { error: 'stale', state: this.publicState(pz, user) });
      const finished = mode === 'streak' ? rec.out : rec.done;
      if (finished) return fail(409, 'already finished');
      let entry;
      if (body.skip) entry = { text: null, skip: true, correct: false };
      else {
        const g = BY_NAME.get(normalize(body.guess || ''));
        if (!g) return fail(400, 'Pick a game from the list');
        if (rec.guesses.some(x => x.text && normalize(x.text) === normalize(g.name))) return fail(400, 'You already guessed that');
        const correct = g.key === game.key;
        entry = { text: g.name, skip: false, correct, close: !correct && !!g.series && g.series === game.series };
      }
      rec.guesses.push(entry);
      const extra = {};

      if (mode === 'streak') {
        const s = this.statRec(user.id);
        if (entry.correct) {
          rec.streak++; s.bestRun = Math.max(s.bestRun || 0, rec.streak);
          extra.solved = { name: game.name, year: game.year, tries: rec.guesses.length };
          rec.idx++; rec.guesses = [];
          await this.save();
          const next = await this.puzzleFor('streak', user, q); // loads (and checks) the next cover
          await this.save();
          return json(200, this.publicState(next, user, extra));
        }
        if (rec.guesses.length >= MAX) {
          rec.out = true; rec.ended = Date.now();
          const v = this.roomView(pz.room, user.id);
          if (v.allOut && pz.room.channel && pz.room.postedRound < pz.room.round) extra.postRoundImage = true; // last one out draws the results
        }
        await this.save();
        return json(200, this.publicState(pz, user, extra));
      }

      if (mode === 'daily') {
        if (rec.guesses.length === 1) rec.startedAt = Date.now();
        if (entry.correct) { rec.done = true; rec.won = true; } else if (rec.guesses.length >= MAX) rec.done = true;
        if (rec.done) this.finishDaily(pz.date, user.id, rec);
        await this.save();
        if (q.channel && this.botOn) {
          extra.postImage = true; // the game window draws the Wordle-style picture and sends it to /results/image
          if (rec.guesses.length === 1) this.queueDailyText(pz.date, q.guild, q.channel, user.name);
        }
        return json(200, this.publicState(pz, user, extra));
      }

      // practice
      if (entry.correct) { rec.done = true; rec.won = true; } else if (rec.guesses.length >= MAX) rec.done = true;
      await this.save();
      return json(200, this.publicState(pz, user));
    }

    if (p === '/practice/new' && M === 'POST') {
      await this.practiceFor(user.id);
      this.nextPractice(user.id);
      const pz = await this.puzzleFor('practice', user, q);
      await this.save();
      return json(200, this.publicState(pz, user));
    }

    if (p === '/streak/new' && M === 'POST') {
      if (!q.room) return fail(400, 'missing room');
      const r = this.room(q.room, q.guild, q.channel);
      const v = this.roomView(r, user.id);
      if (r.players[user.id] && !v.canNewRound) return fail(409, 'Wait for everyone to finish');
      Object.assign(r, { round: r.round + 1, seed: randomSeed(), started: Date.now() });
      for (const pl of Object.values(r.players)) Object.assign(pl, { idx: 0, guesses: [], streak: 0, out: false, ended: null });
      const pz = await this.puzzleFor('streak', user, q);
      await this.save();
      return json(200, this.publicState(pz, user));
    }

    if (p === '/room' && M === 'GET') {
      if (!q.room || !this.state.rooms[q.room]) return json(200, { round: 0, players: [], allOut: false, canNewRound: false });
      return json(200, this.roomView(this.state.rooms[q.room], user.id));
    }

    if (p === '/leaderboard' && M === 'GET') {
      const date = this.today();
      return json(200, { date, puzzleNo: this.puzzleNo(date), players: this.leaderboard(date, q.guild).map(({ tried, ...x }) => x) });
    }

    // Data for the results picture (names/answers stay hidden: only colours)
    if (p === '/results' && M === 'GET') {
      if (q.kind === 'streak') {
        const r = q.room && this.state.rooms[q.room];
        if (!r) return fail(404, 'no room');
        const v = this.roomView(r, user.id);
        return json(200, { kind: 'streak', title: `Streak battle · Round ${r.round}`, players: v.players.map(({ id, name, streak, out }) => ({ id, name, streak, out })) });
      }
      const date = this.today();
      return json(200, {
        kind: 'daily', title: `${this.cfg.appName} No. ${this.puzzleNo(date)}`,
        players: this.leaderboard(date, q.guild).map(({ id, name, pattern, won, done, guesses }) => ({ id, name, pattern, won, done, guesses })),
      });
    }

    if (p === '/results/image' && M === 'POST') return json(200, await this.uploadResults(user, q, request));

    return fail(404, 'not found');
  }
}
