// Cover Guess – Cloudflare Worker backend.
// Everything runs inside one Durable Object ("Game"), which keeps all saved state (answers, progress,
// Unlimited decks, daily Streak lists, stats, results-message ids) in its built-in storage.
// The game page itself is hosted on GitHub Pages. The Wordle-style results picture is drawn by the
// player's game window (proper fonts, no CPU limits) and uploaded here, then posted by the bot.
import { DurableObject } from 'cloudflare:workers';
import STEAM from '../../data/steam-games.json';

const MAX = 6;
const DAY_MS = 86400000;
const KEEP_DAYS = 14;
const INDIE_WEIGHT = 3; // the daily cover picks indie/niche games 3x as often as big releases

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
const POOL = STEAM.map(([appid, name, year, series, indie]) => ({
  key: `steam:${appid}`, appid, name, year, series: series || null, indie: !!indie, cover: steamCovers(appid),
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

// ---------- admin page ----------
const ADMIN_PAGE = appName => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${appName} – admin</title><style>
:root{--g:#6aaa64;--y:#c9b458;--x:#787c7e;--l:#d3d6da;--t:#1a1a1b;--r:#e05a5a}
*{box-sizing:border-box}body{margin:0;font:15px/1.5 "Helvetica Neue",Arial,sans-serif;color:var(--t);background:#fff}
main{max-width:760px;margin:0 auto;padding:20px 16px 40px}h1{font-size:24px;margin:0 0 4px}h2{font-size:13px;text-transform:uppercase;letter-spacing:.08em;margin:26px 0 10px}
.muted{color:var(--x)}.card{border:1px solid var(--l);border-radius:4px;padding:14px 16px;margin-top:12px}
input{font:inherit;padding:10px 12px;border:2px solid var(--l);border-radius:4px;width:100%;max-width:320px}
button{font:inherit;font-weight:800;font-size:13px;text-transform:uppercase;letter-spacing:.04em;border:0;border-radius:4px;padding:0 16px;min-height:44px;cursor:pointer;background:var(--l);color:var(--t)}
button.go{background:var(--g);color:#fff}button.warn{background:var(--t);color:#fff}button.small{min-height:32px;padding:0 10px;font-size:11px}
.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}table{width:100%;border-collapse:collapse}td{padding:7px 4px;border-top:1px solid var(--l)}td:last-child{text-align:right}
.tag{display:inline-block;padding:1px 7px;border-radius:3px;font-size:12px;font-weight:700;color:#fff}.won{background:var(--g)}.lost{background:var(--x)}.play{background:var(--y)}
#msg{position:fixed;top:14px;left:50%;transform:translateX(-50%);background:var(--t);color:#fff;font-weight:700;padding:10px 16px;border-radius:4px;display:none}
.answer{filter:blur(6px);cursor:pointer}.answer.show{filter:none}
</style></head><body><main>
<h1>${appName} – admin</h1><p class="muted">Only for you. Resets apply to today's puzzles for everyone, in every server.</p>
<div id="login" class="card"><label for="pw"><b>Admin password</b></label><div class="row" style="margin-top:8px"><input id="pw" type="password" autocomplete="current-password"><button class="go" id="enter">Open</button></div><p id="err" class="muted"></p></div>
<div id="panel" hidden>
<div class="card"><div class="row" style="justify-content:space-between"><div><b id="day"></b><div class="muted" id="sub"></div></div><button class="small" id="refresh">Refresh</button></div>
<p style="margin:10px 0 0">Today's daily cover: <span class="answer" id="ans" title="Click to show"></span></p></div>
<h2>Reset for everyone</h2>
<div class="card"><div class="row" style="justify-content:space-between"><div><b>New daily cover</b><div class="muted">Picks a different cover and clears today's daily for everyone. Their stats are corrected so nothing counts twice.</div></div><button class="warn" data-act="new-daily">New cover</button></div></div>
<div class="card"><div class="row" style="justify-content:space-between"><div><b>New streak list</b><div class="muted">Makes a new streak list and gives everyone a fresh run today.</div></div><button class="warn" data-act="new-streak">New list</button></div></div>
<h2>Today's daily players</h2><div class="card"><table id="daily"></table></div>
<h2>Today's streak players</h2><div class="card"><table id="streak"></table></div>
</div></main><div id="msg"></div>
<script>
const $=id=>document.getElementById(id);let key='';try{key=sessionStorage.getItem('cg-admin')||''}catch{}
const esc=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function toast(t){const m=$('msg');m.textContent=t;m.style.display='block';clearTimeout(toast.t);toast.t=setTimeout(()=>m.style.display='none',2600)}
async function call(path,body){const r=await fetch(path,{method:body?'POST':'GET',headers:{'x-admin-key':key,'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined});const j=await r.json().catch(()=>({}));if(!r.ok)throw new Error(j.error||('HTTP '+r.status));return j}
function show(s){$('login').hidden=true;$('panel').hidden=false;$('day').textContent='Cover Guess #'+s.puzzleNo+' · '+s.date;
$('sub').textContent=s.games+' games · daily reset '+s.dailyResets+'× · streak reset '+s.streakResets+'× today';$('ans').textContent=s.answer||'(not picked yet)';$('ans').classList.remove('show');
$('daily').innerHTML=s.daily.length?s.daily.map(p=>'<tr><td>'+esc(p.name)+'</td><td><span class="tag '+(p.won?'won':p.done?'lost':'play')+'">'+(p.won?p.tries+'/6':p.done?'X/6':'playing')+'</span></td><td><button class="small" data-act="reset-daily-player" data-user="'+esc(p.id)+'">Let them retry</button></td></tr>').join(''):'<tr><td class="muted">Nobody yet.</td></tr>';
$('streak').innerHTML=s.streak.length?s.streak.map(p=>'<tr><td>'+esc(p.name)+'</td><td><span class="tag '+(p.out?'lost':'play')+'">'+p.streak+' in a row'+(p.out?' · out':'')+'</span></td><td><button class="small" data-act="reset-streak-player" data-user="'+esc(p.id)+'">Fresh run</button></td></tr>').join(''):'<tr><td class="muted">Nobody yet.</td></tr>'}
async function load(){try{show(await call('admin/status'))}catch(e){$('panel').hidden=true;$('login').hidden=false;$('err').textContent=e.message}}
$('enter').onclick=()=>{key=$('pw').value;try{sessionStorage.setItem('cg-admin',key)}catch{}load()};$('pw').onkeydown=e=>{if(e.key==='Enter')$('enter').click()};
$('refresh').onclick=load;$('ans').onclick=()=>$('ans').classList.toggle('show');
document.addEventListener('click',async e=>{const b=e.target.closest('button[data-act]');if(!b)return;
const big=b.dataset.act.startsWith('new-');if(big&&!confirmBox(b))return;b.disabled=true;
try{const j=await call('admin/action',{action:b.dataset.act,user:b.dataset.user});toast(j.message);show(j.status)}catch(err){toast(err.message)}finally{b.disabled=false}});
function confirmBox(b){if(b.dataset.armed){delete b.dataset.armed;b.textContent=b.dataset.label;return true}
b.dataset.label=b.textContent;b.dataset.armed='1';b.textContent='Click again to confirm';setTimeout(()=>{if(b.dataset.armed){delete b.dataset.armed;b.textContent=b.dataset.label}},4000);return false}
if(key)load();
</script></body></html>`;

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
      s.practice ||= {}; s.streaks ||= {}; s.streakPosts ||= {}; s.users ||= {}; s.dailyGen ||= {}; s.streakGen ||= {}; s.retired ||= [];
      delete s.rooms; // old resettable streak rooms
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
    const used = new Set([...Object.values(this.state.answers).map(a => a.key), ...(this.state.retired || [])]);
    const gen = this.state.dailyGen?.[date] || 0;
    for (let attempt = 0; attempt < 15; attempt++) {
      let c = POOL.filter(g => !used.has(g.key) && !this.badCovers.has(g.key));
      if (!c.length) c = POOL.filter(g => !this.badCovers.has(g.key));
      if (!c.length) return null;
      // weighted pick: indie games count INDIE_WEIGHT times, so the daily is usually something more niche
      const total = c.reduce((n, g) => n + (g.indie ? INDIE_WEIGHT : 1), 0);
      let roll = (await sha32(this.cfg.salt + date + (gen ? `:g${gen}` : '') + ':' + attempt)) % total, pick = c[c.length - 1];
      for (const g of c) { roll -= g.indie ? INDIE_WEIGHT : 1; if (roll < 0) { pick = g; break; } }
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
    if (p.key && BY_KEY.has(p.key)) return { game: BY_KEY.get(p.key), rec: p, pid: `p-${p.seed}-${p.pos}` };
    for (let tries = 0; tries < POOL.length + 1; tries++) {
      if (p.pos >= POOL.length) Object.assign(p, { seed: randomSeed(), pos: 0, seen: [] });
      const g = POOL[deck(p.seed)[p.pos]];
      p.seen ||= [];
      if (g.key !== daily && !this.badCovers.has(g.key) && !p.seen.includes(g.key) && await this.hasCover(g)) {
        p.key = g.key; p.seen.push(g.key);
        return { game: g, rec: p, pid: `p-${p.seed}-${p.pos}` };
      }
      p.pos++; p.guesses = []; p.done = p.won = false;
    }
    throw httpError(502, 'Could not load any cover images');
  }
  nextPractice(userId) {
    const p = this.state.practice[userId];
    if (p) { p.pos++; p.key = null; p.guesses = []; p.done = p.won = false; }
  }

  // ----- Streak battle: one premade list per day, the same for everyone. One run each – fail and you're out until tomorrow. -----
  async streakSeed(date) { const gen = this.state.streakGen?.[date] || 0; return sha32(this.cfg.salt + ':streak:' + date + (gen ? `:g${gen}` : '')); }
  async streakFor(user, date, guildId) {
    const day = (this.state.streaks[date] ||= {});
    let p = day[user.id];
    if (!p) p = day[user.id] = { idx: 0, guesses: [], streak: 0, out: false, guilds: [], started: Date.now() };
    p.name = user.name; p.avatar = user.avatar;
    if (guildId && !p.guilds.includes(guildId)) p.guilds.push(guildId);
    if (p.key && BY_KEY.has(p.key)) return { game: BY_KEY.get(p.key), rec: p, date, pid: `s-${date}-${this.state.streakGen?.[date] || 0}-${p.idx}` };
    const order = deck(await this.streakSeed(date));
    const daily = this.state.answers[date]?.key; // never spoil today's daily cover
    for (let tries = 0; tries < 25; tries++) {
      const g = POOL[order[p.idx % order.length]];
      if (g.key !== daily && !this.badCovers.has(g.key) && await this.hasCover(g)) { p.key = g.key; return { game: g, rec: p, date, pid: `s-${date}-${this.state.streakGen?.[date] || 0}-${p.idx}` }; }
      p.idx++;
    }
    throw httpError(502, 'Could not load any cover images');
  }
  streakBoard(date, guildId) {
    return Object.entries(this.state.streaks[date] || {})
      .filter(([, p]) => (p.guesses.length || p.streak || p.out) && (!guildId || p.guilds.includes(guildId)))
      .map(([id, p]) => ({ id, name: p.name, avatar: p.avatar, streak: p.streak, out: p.out, ended: p.ended || null }))
      .sort((a, b) => (b.streak - a.streak) || (b.out - a.out) || ((a.ended || 9e15) - (b.ended || 9e15)));
  }

  // ----- puzzle dispatcher -----
  async puzzleFor(mode, user, q) {
    if (this.rememberUser(user)) this.save();
    if (mode === 'practice') return { mode, ...(await this.practiceFor(user.id)) };
    if (mode === 'streak') {
      const date = this.today();
      await this.dailyGame(date);
      return { mode, ...(await this.streakFor(user, date, q.guild)) };
    }
    const date = this.today();
    const game = await this.dailyGame(date);
    if (!game) throw httpError(502, 'Could not load any cover images');
    const day = (this.state.daily[date] ||= {});
    const rec = (day[user.id] ||= { guesses: [], done: false, won: false, guilds: [] });
    rec.name = user.name; rec.avatar = user.avatar;
    if (q.guild && !rec.guilds.includes(q.guild)) rec.guilds.push(q.guild);
    return { mode, game, rec, date, pid: `d-${date}-${this.state.dailyGen?.[date] || 0}` };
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
    for (const key of ['daily', 'posts', 'revealed', 'streaks', 'streakPosts']) for (const d of Object.keys(this.state[key])) if (dayNum(d) < keep) delete this.state[key][d];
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
      Object.assign(out, { date: pz.date, streak: rec.streak, best: this.stats(user.id).bestRun, resetInMs: this.msUntilReset() });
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
    // Streak battle: one message per channel per day, updated whenever someone's run ends
    const date = this.today();
    const rec = this.state.streaks[date]?.[user.id];
    if (!q.channel || !rec?.out) throw httpError(403, 'finish your run first');
    await this.queue(q.channel, async () => {
      const board = this.streakBoard(date, q.guild);
      const top = board[0];
      const slot = ((this.state.streakPosts[date] ||= {})[q.channel] ||= {});
      slot.guild = q.guild;
      const body = {
        content: `**${user.name.replace(/[*_~`|]/g, '')}** finished with **${rec.streak}** in a row` +
          (top ? `\n-# 🏆 Leading today: **${top.name.replace(/[*_~`|]/g, '')}** with ${top.streak} · one run each, new list every day` : ''),
        attachments: [{ id: 0, filename: file.name }], components: this.playButton('Play now!'), allowed_mentions: { parse: [] },
      };
      if (await this.upsertMessage(slot, q.channel, body, file)) await this.save();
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
    const champ = this.streakBoard(date, guildId)[0];
    if (champ && champ.streak > 0) lines.push(`\n🔥 Streak battle champion: **${champ.name}** with **${champ.streak}** in a row`);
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

  // ----- admin (only for whoever knows ADMIN_PASSWORD) -----
  isAdmin(request) {
    const want = this.env.ADMIN_PASSWORD || '';
    const got = request.headers.get('x-admin-key') || '';
    if (!want || got.length !== want.length) return false;
    let diff = 0; for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ got.charCodeAt(i);
    return diff === 0;
  }
  // take back a finished daily from someone's stats, so playing again doesn't count twice
  undoDailyStats(userId, rec, date) {
    const s = this.state.stats[userId];
    if (!s || !rec.done) return;
    s.played = Math.max(0, s.played - 1);
    if (rec.won) {
      s.wins = Math.max(0, s.wins - 1);
      const i = rec.guesses.length - 1; if (s.dist[i]) s.dist[i]--;
      if (s.lastWin === date) { s.streak = Math.max(0, s.streak - 1); s.lastWin = s.streak > 0 ? prevDay(date) : null; }
    }
  }
  async markOldMessages(posts, note) {
    for (const [channelId, slot] of Object.entries(posts || {})) {
      const id = typeof slot === 'string' ? slot : slot.id;
      if (id && this.botOn) await this.discord('PATCH', `/channels/${channelId}/messages/${id}`, { content: note, components: [] }).catch(() => {});
    }
  }
  adminStatus() {
    const date = this.today();
    const ans = this.state.answers[date];
    const daily = Object.entries(this.state.daily[date] || {}).filter(([, r]) => r.guesses.length)
      .map(([id, r]) => ({ id, name: r.name, tries: r.guesses.length, done: r.done, won: r.won }));
    const streak = Object.entries(this.state.streaks[date] || {}).filter(([, p]) => p.guesses.length || p.streak || p.out)
      .map(([id, p]) => ({ id, name: p.name, streak: p.streak, out: p.out }));
    return { date, puzzleNo: this.puzzleNo(date), answer: ans ? `${ans.name}${ans.year ? ` (${ans.year})` : ''}` : null,
      dailyResets: this.state.dailyGen[date] || 0, streakResets: this.state.streakGen[date] || 0, daily, streak, games: POOL.length };
  }
  async adminAction(body) {
    const date = this.today();
    const who = String(body.user || '');
    if (body.action === 'new-daily') {
      for (const [id, rec] of Object.entries(this.state.daily[date] || {})) this.undoDailyStats(id, rec, date);
      if (this.state.answers[date]) this.state.retired.push(this.state.answers[date].key);
      delete this.state.answers[date]; delete this.state.daily[date];
      this.state.dailyGen[date] = (this.state.dailyGen[date] || 0) + 1;
      const old = this.state.posts[date]; delete this.state.posts[date];
      await this.save();
      await this.dailyGame(date);
      await this.markOldMessages(old, '♻️ **Today\'s cover was reset** – a new one is ready. Open the game to play it!');
      return 'Everyone now has a new daily cover.';
    }
    if (body.action === 'new-streak') {
      delete this.state.streaks[date];
      this.state.streakGen[date] = (this.state.streakGen[date] || 0) + 1;
      const old = this.state.streakPosts[date]; delete this.state.streakPosts[date];
      await this.save();
      await this.markOldMessages(old, '♻️ **Today\'s streak battle was reset** – new list, everyone gets a fresh run!');
      return 'Everyone now has a new streak list and a fresh run.';
    }
    if (body.action === 'reset-daily-player') {
      const rec = this.state.daily[date]?.[who];
      if (!rec) return 'That player has no daily game today.';
      this.undoDailyStats(who, rec, date);
      delete this.state.daily[date][who];
      await this.save();
      return `${rec.name} can play today's cover again.`;
    }
    if (body.action === 'reset-streak-player') {
      const rec = this.state.streaks[date]?.[who];
      if (!rec) return 'That player has no streak run today.';
      delete this.state.streaks[date][who];
      await this.save();
      return `${rec.name} gets a fresh streak run.`;
    }
    throw httpError(400, 'unknown action');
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

    if (p === '/admin' && M === 'GET') return new Response(ADMIN_PAGE(this.cfg.appName), { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
    if (p === '/admin/status' && M === 'GET') {
      if (!this.env.ADMIN_PASSWORD) return fail(503, 'Set ADMIN_PASSWORD in Cloudflare first');
      if (!this.isAdmin(request)) return fail(401, 'Wrong password');
      await this.dailyGame(this.today());
      return json(200, this.adminStatus());
    }
    if (p === '/admin/action' && M === 'POST') {
      if (!this.env.ADMIN_PASSWORD) return fail(503, 'Set ADMIN_PASSWORD in Cloudflare first');
      if (!this.isAdmin(request)) return fail(401, 'Wrong password');
      const message = await this.adminAction(await request.json().catch(() => ({})));
      return json(200, { message, status: this.adminStatus() });
    }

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

    // Checks the game list against Steam (name + cover), 40 games per page: /check-games?page=1
    if (p === '/check-games' && M === 'GET') {
      const page = Math.max(1, parseInt(url.searchParams.get('page') || '1', 10) || 1), per = 40;
      const slice = POOL.slice((page - 1) * per, page * per);
      const pages = Math.ceil(POOL.length / per);
      const rows = await Promise.all(slice.map(async g => {
        let steamName = '?';
        try { const r = await fetch(`https://store.steampowered.com/api/appdetails?appids=${g.appid}&filters=basic`); steamName = (await r.json())?.[g.appid]?.data?.name ?? '(not found on Steam)'; }
        catch { steamName = '(Steam did not answer)'; }
        const a = normalize(g.name), b = normalize(steamName);
        const ok = a === b || b.includes(a) || a.includes(b);
        return `${ok ? '✔' : '✘'} ${g.appid}  ${g.name}${ok ? '' : `   ← Steam says: ${steamName}`}`;
      }));
      const bad = rows.filter(r => r.startsWith('✘'));
      const text = `Cover Guess – game list check, page ${page} of ${pages}\n` +
        `${bad.length ? `${bad.length} problem(s) on this page:\n${bad.join('\n')}\n` : 'No problems on this page.\n'}\n` +
        `All games on this page:\n${rows.join('\n')}\n\n` + (page < pages ? `Next page: ?page=${page + 1}` : 'That was the last page.');
      return new Response(text, { headers: { 'Content-Type': 'text/plain; charset=utf-8', ...CORS } });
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
          rec.idx++; rec.key = null; rec.guesses = [];
          await this.save();
          const next = await this.puzzleFor('streak', user, q); // loads (and checks) the next cover
          await this.save();
          return json(200, this.publicState(next, user, extra));
        }
        if (rec.guesses.length >= MAX) {
          rec.out = true; rec.ended = Date.now();
          if (q.channel && this.botOn) extra.postStreakImage = true; // the game window draws the results picture
          this.ctx.waitUntil(this.ensureRevealAlarm());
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

    if (p === '/streakboard' && M === 'GET') {
      const date = this.today();
      return json(200, { date, players: this.streakBoard(date, q.guild) });
    }

    if (p === '/leaderboard' && M === 'GET') {
      const date = this.today();
      return json(200, { date, puzzleNo: this.puzzleNo(date), players: this.leaderboard(date, q.guild).map(({ tried, ...x }) => x) });
    }

    // Data for the results picture (names/answers stay hidden: only colours)
    if (p === '/results' && M === 'GET') {
      if (q.kind === 'streak') {
        const date = this.today();
        return json(200, { kind: 'streak', title: `Streak Battle No. ${this.puzzleNo(date)}`, players: this.streakBoard(date, q.guild).map(({ id, name, streak, out }) => ({ id, name, streak, out })) });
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
