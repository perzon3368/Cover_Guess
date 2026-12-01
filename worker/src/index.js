// Cover Guess – Cloudflare Worker backend.
// Everything runs inside one Durable Object ("Game"), which keeps the saved state (answers, progress,
// stats, results-message ids) in its built-in storage. The game page itself is hosted on GitHub Pages.
import { DurableObject } from 'cloudflare:workers';
import STEAM from '../../data/steam-games.json';

const MAX = 6;
const DAY_MS = 86400000;
const KEEP_DAYS = 14;

// ---------- helpers ----------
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
  key: `steam:${appid}`, appid, name, year, series: series || null, display: name, cover: steamCovers(appid),
}));
const BY_NAME = new Map(POOL.map(g => [normalize(g.name), g]));
const NAMES = POOL.map(g => g.name).sort((a, b) => a.localeCompare(b));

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

async function sha32(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return new DataView(buf).getUint32(0);
}

// ---------- Worker entry ----------
export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { headers: CORS });
    const id = env.GAME.idFromName('main');
    return env.GAME.get(id).fetch(request);
  },
};

// ---------- Durable Object ----------
export class Game extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.env = env;
    this.practice = new Map();   // userId -> { game, guesses, done, won }
    this.tokens = new Map();     // access_token -> { user, exp }
    this.coverOk = new Map();    // game key -> working image URL
    this.badCovers = new Set();
    this.queues = new Map();     // channelId -> promise chain
    ctx.blockConcurrencyWhile(async () => {
      this.state = (await ctx.storage.get('state')) || { answers: {}, daily: {}, stats: {}, posts: {}, firstDate: null };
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
    const urls = this.coverOk.has(game.key) ? [this.coverOk.get(game.key)] : (Array.isArray(game.cover) ? game.cover : [game.cover]);
    for (const u of urls) {
      try {
        const r = await fetch(u, { cf: { cacheTtl: 7 * 86400, cacheEverything: true } });
        const type = r.headers.get('content-type') || '';
        if (r.ok && type.startsWith('image/')) { this.coverOk.set(game.key, u); return r; }
      } catch {}
    }
    this.coverOk.delete(game.key);
    return null;
  }
  async hasCover(game) {
    if (this.coverOk.has(game.key)) return true;
    const r = await this.loadCover(game);
    if (r) { await r.body?.cancel(); return true; }
    return false;
  }

  // ----- puzzles -----
  async dailyGame(date) {
    const saved = this.state.answers[date];
    if (saved) return POOL.find(g => g.key === saved.key) || saved;
    const used = new Set(Object.values(this.state.answers).map(a => a.key));
    for (let attempt = 0; attempt < 15; attempt++) {
      let c = POOL.filter(g => !used.has(g.key) && !this.badCovers.has(g.key));
      if (!c.length) c = POOL.filter(g => !this.badCovers.has(g.key));
      if (!c.length) return null;
      const pick = c[(await sha32(this.cfg.salt + date + ':' + attempt)) % c.length];
      if (!(await this.hasCover(pick))) { this.badCovers.add(pick.key); continue; }
      this.state.answers[date] = { key: pick.key, name: pick.name, year: pick.year, series: pick.series, cover: pick.cover };
      await this.save();
      return pick;
    }
    return null;
  }

  async newPractice(userId) {
    const daily = await this.dailyGame(this.today());
    let c = POOL.filter(g => g.key !== daily?.key && !this.badCovers.has(g.key));
    for (let i = 0; i < 10 && c.length; i++) {
      const g = c[Math.floor(Math.random() * c.length)];
      if (await this.hasCover(g)) {
        const p = { game: g, guesses: [], done: false, won: false };
        this.practice.set(userId, p);
        return p;
      }
      this.badCovers.add(g.key);
      c = c.filter(x => x !== g);
    }
    throw httpError(502, 'Could not load any cover images');
  }

  async puzzleFor(mode, user, guildId) {
    if (mode === 'practice') {
      const p = this.practice.get(user.id) || await this.newPractice(user.id);
      return { game: p.game, rec: p };
    }
    const date = this.today();
    const game = await this.dailyGame(date);
    if (!game) throw httpError(502, 'Could not load any cover images');
    const day = (this.state.daily[date] ||= {});
    const rec = (day[user.id] ||= { guesses: [], done: false, won: false, guilds: [] });
    let dirty = rec.name !== user.name || rec.avatar !== user.avatar;
    rec.name = user.name; rec.avatar = user.avatar;
    if (guildId && !rec.guilds.includes(guildId)) { rec.guilds.push(guildId); dirty = true; }
    if (dirty) await this.save();
    return { game, rec, date };
  }

  stats(userId) {
    const s = this.state.stats[userId];
    if (!s) return { played: 0, wins: 0, streak: 0, maxStreak: 0, dist: [0, 0, 0, 0, 0, 0] };
    const t = this.today();
    const alive = s.lastWin === t || s.lastWin === prevDay(t);
    return { played: s.played, wins: s.wins, streak: alive ? s.streak : 0, maxStreak: s.maxStreak, dist: s.dist };
  }

  finishDaily(date, userId, rec) {
    rec.finishedAt = Date.now();
    const s = (this.state.stats[userId] ||= { played: 0, wins: 0, streak: 0, maxStreak: 0, dist: [0, 0, 0, 0, 0, 0], lastWin: null });
    s.played++;
    if (rec.won) {
      s.wins++;
      s.streak = s.lastWin === prevDay(date) ? s.streak + 1 : 1;
      s.maxStreak = Math.max(s.maxStreak, s.streak);
      s.lastWin = date;
      s.dist[rec.guesses.length - 1]++;
    } else s.streak = 0;
    const keep = dayNum(date) - KEEP_DAYS;
    for (const d of Object.keys(this.state.daily)) if (dayNum(d) < keep) delete this.state.daily[d];
    for (const d of Object.keys(this.state.posts || {})) if (dayNum(d) < keep) delete this.state.posts[d];
  }

  leaderboard(date, guildId) {
    const day = this.state.daily[date] || {};
    return Object.entries(day)
      .filter(([, r]) => r.guesses.length && (!guildId || r.guilds.includes(guildId)))
      .map(([id, r]) => ({
        id, name: r.name, avatar: r.avatar, guesses: r.guesses.length, done: r.done, won: r.won, finishedAt: r.finishedAt || null,
        pattern: r.guesses.map(g => (g.correct ? 'c' : g.close ? 'y' : g.skip ? 's' : 'x')).join(''),
      }))
      .sort((a, b) => (b.won - a.won) || (b.done - a.done) || (a.won ? a.guesses - b.guesses : 0) || ((a.finishedAt || 9e15) - (b.finishedAt || 9e15)));
  }

  publicState(mode, { game, rec, date }, user) {
    const out = {
      mode, maxGuesses: MAX, guesses: rec.guesses, done: rec.done, won: rec.won,
      answer: rec.done ? { name: game.display || game.name, year: game.year } : null,
    };
    if (mode === 'daily') {
      out.date = date; out.puzzleNo = this.puzzleNo(date); out.resetInMs = this.msUntilReset(); out.stats = this.stats(user.id);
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
      const user = { id: u.id, name: u.global_name || u.username, avatar: u.avatar ? `https://cdn.discordapp.com/avatars/${u.id}/${u.avatar}.png?size=64` : null };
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

  // ----- Discord results message -----
  async discord(method, path, body) {
    for (let i = 0; i < 3; i++) {
      const r = await fetch('https://discord.com/api/v10' + path, {
        method, headers: { Authorization: `Bot ${this.cfg.botToken}`, 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      });
      if (r.status !== 429) return r;
      const j = await r.json().catch(() => ({}));
      await new Promise(res => setTimeout(res, (j.retry_after || 1) * 1000 + 100));
    }
    throw new Error('rate limited');
  }

  buildMessage(date, guildId) {
    const E = { c: '🟩', y: '🟨', x: '⬛', s: '⬜' };
    const COLOR = { won: 0x6aaa64, lost: 0x787c7e, playing: 0xc9b458 };
    const players = this.leaderboard(date, guildId);
    const won = players.filter(p => p.won), done = players.filter(p => p.done);
    // Discord's default avatar when someone has no profile picture
    const avatarOf = p => p.avatar || `https://cdn.discordapp.com/embed/avatars/${/^\d+$/.test(p.id) ? Number((BigInt(p.id) >> 22n) % 6n) : 0}.png`;
    const card = p => {
      const medal = p.won ? (['🥇', '🥈', '🥉'][won.indexOf(p)] || '✅') : p.done ? '❌' : '🎮';
      const sq = [...p.pattern].map(c => E[c] || '⬜').join('') || '▫️';
      const score = p.won ? `${p.guesses}/6` : p.done ? 'X/6' : 'playing…';
      return {
        author: { name: `${medal}  ${p.name}`.slice(0, 256), icon_url: avatarOf(p) },
        description: `${sq}  **${score}**`,
        color: p.won ? COLOR.won : p.done ? COLOR.lost : COLOR.playing,
      };
    };
    // A message can hold 10 cards: show the top 9 as cards, sum up the rest in the 10th.
    const embeds = players.slice(0, players.length > 10 ? 9 : 10).map(card);
    if (players.length > 10) {
      const rest = players.slice(9).map(p => `${p.won ? `${p.guesses}/6` : p.done ? 'X/6' : '…'} ${p.name}`);
      embeds.push({ description: `**+${rest.length} more:** ${rest.join(' · ')}`.slice(0, 4000), color: COLOR.lost });
    }
    const msg = {
      content: `## 🖼️ ${this.cfg.appName} #${this.puzzleNo(date)}\n` +
        `-# ${players.length} player${players.length === 1 ? '' : 's'} · ${won.length} solved · ${done.length - won.length} out of guesses · new cover every day`,
      embeds,
      allowed_mentions: { parse: [] },
    };
    if (this.cfg.publicKey) {
      msg.components = [{ type: 1, components: [{ type: 2, style: 3, label: 'Play', emoji: { name: '🎮' }, custom_id: 'cg_play' }] }];
    }
    return msg;
  }

  async upsertResults(date, guildId, channelId) {
    const body = this.buildMessage(date, guildId);
    this.state.posts ||= {};
    const existing = this.state.posts[date]?.[channelId];
    if (existing) {
      const r = await this.discord('PATCH', `/channels/${channelId}/messages/${existing}`, body);
      if (r.ok) return;
      if (r.status !== 404) { console.warn('edit failed', r.status, await r.text()); return; }
    }
    const r = await this.discord('POST', `/channels/${channelId}/messages`, body);
    if (!r.ok) { console.warn('post failed', r.status, await r.text()); return; }
    (this.state.posts[date] ||= {})[channelId] = (await r.json()).id;
    await this.save();
  }

  queueResults(date, guildId, channelId) {
    if (!this.cfg.botToken || !this.cfg.postResults || !channelId) return;
    const prev = this.queues.get(channelId) || Promise.resolve();
    const next = prev.then(() => this.upsertResults(date, guildId, channelId)).catch(e => console.warn(e.message));
    this.queues.set(channelId, next);
    this.ctx.waitUntil(next);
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
    if (i.type === 1) reply = { type: 1 };                                    // PING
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
      return json(200, { appName: this.cfg.appName, clientId: this.cfg.clientId, allowGuest: this.cfg.allowGuest, maxGuesses: MAX });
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

    const user = await this.getUser(request);
    if (!user) return fail(401, 'not authenticated');

    const mode = url.searchParams.get('mode') === 'practice' ? 'practice' : 'daily';
    const digits = k => (url.searchParams.get(k) || '').replace(/\D/g, '').slice(0, 25) || null;
    const guildId = digits('guild'), channelId = digits('channel');

    if (p === '/me' && M === 'GET') return json(200, user);
    if (p === '/games' && M === 'GET') return json(200, NAMES, { 'Cache-Control': 'public, max-age=3600' });

    if (p === '/state' && M === 'GET') return json(200, this.publicState(mode, await this.puzzleFor(mode, user, guildId), user));

    if (p === '/cover' && M === 'GET') {
      const { game } = await this.puzzleFor(mode, user, guildId);
      const r = await this.loadCover(game);
      if (!r) return fail(502, 'Could not load the cover image');
      return new Response(r.body, { headers: { 'Content-Type': r.headers.get('content-type'), 'Cache-Control': 'no-store', ...CORS } });
    }

    if (p === '/guess' && M === 'POST') {
      const body = await request.json().catch(() => ({}));
      const pz = await this.puzzleFor(mode, user, guildId);
      const { game, rec, date } = pz;
      if (rec.done) return fail(409, 'already finished');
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
      if (entry.correct) { rec.done = true; rec.won = true; }
      else if (rec.guesses.length >= MAX) rec.done = true;
      if (mode === 'daily') {
        if (rec.done) this.finishDaily(date, user.id, rec);
        await this.save();
        if (rec.guesses.length === 1 || rec.done) this.queueResults(date, guildId, channelId);
      }
      return json(200, this.publicState(mode, pz, user));
    }

    if (p === '/practice/new' && M === 'POST') {
      await this.newPractice(user.id);
      return json(200, this.publicState('practice', await this.puzzleFor('practice', user, guildId), user));
    }

    if (p === '/leaderboard' && M === 'GET') {
      const date = this.today();
      return json(200, { date, puzzleNo: this.puzzleNo(date), players: this.leaderboard(date, guildId) });
    }

    return fail(404, 'not found');
  }
}
