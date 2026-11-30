// Cover Guess – client. Runs inside Discord (via the Embedded App SDK) or in a normal browser as a guest.
const $ = id => document.getElementById(id);
const params = new URLSearchParams(location.search);
const IN_DISCORD = params.has('frame_id');
const CFG_API = (window.CG_CONFIG && window.CG_CONFIG.apiUrl || '').replace(/\/+$/, '');
const API = IN_DISCORD ? '/.proxy/api' : CFG_API ? CFG_API + '/api' : '/api';

// Pixel columns across the cover for each attempt (index = guesses used). Final reveal is full resolution.
const LEVELS = [6, 9, 14, 21, 32, 48];

const S = {
  auth: '', guildId: null, me: null, mode: 'daily',
  state: null, games: [], img: null, boardTimer: null, tickTimer: null,
};

// ---------- api ----------
async function api(path, opts = {}) {
  const r = await fetch(API + path, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(S.auth ? { Authorization: S.auth } : {}), ...(opts.headers || {}) },
  });
  if (!r.ok) {
    const j = await r.json().catch(() => ({}));
    throw Object.assign(new Error(j.error || `HTTP ${r.status}`), { status: r.status });
  }
  return r;
}
const getJSON = async p => (await api(p)).json();
const postJSON = async (p, body) => (await api(p, { method: 'POST', body: JSON.stringify(body || {}) })).json();
const q = (extra = '') => `?mode=${S.mode}${S.guildId ? `&guild=${S.guildId}` : ''}${S.channelId ? `&channel=${S.channelId}` : ''}${extra}`;

// ---------- auth ----------
async function login(cfg) {
  if (IN_DISCORD) {
    $('bootMsg').textContent = 'Signing in with Discord…';
    const { DiscordSDK } = await import('./vendor/discord-sdk.js');
    const sdk = new DiscordSDK(cfg.clientId);
    await sdk.ready();
    const { code } = await sdk.commands.authorize({
      client_id: cfg.clientId, response_type: 'code', state: '', prompt: 'none', scope: ['identify'],
    });
    const { access_token } = await postJSON('/token', { code });
    await sdk.commands.authenticate({ access_token });
    S.auth = 'Bearer ' + access_token;
    S.guildId = sdk.guildId || null;
    S.channelId = sdk.channelId || null;
    S.sdk = sdk;
    return;
  }
  if (!cfg.allowGuest) throw new Error('Open this as an Activity inside Discord.');
  let id;
  try { id = localStorage.getItem('cg-guest'); } catch {}
  if (!id) { id = Math.random().toString(36).slice(2, 10); try { localStorage.setItem('cg-guest', id); } catch {} }
  S.auth = 'Guest ' + id;
  S.guildId = params.get('guild') || 'browser';
}

// ---------- cover rendering ----------
const canvas = $('cover');
const ctx = canvas.getContext('2d');
const scratch = document.createElement('canvas');

async function loadCover() {
  $('coverLoading').hidden = false;
  S.img = null;
  const blob = await (await api('/cover' + q(`&t=${Date.now()}`))).blob();
  const url = URL.createObjectURL(blob);
  const img = new Image();
  await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = url; });
  S.img = img;
  $('coverLoading').hidden = true;
  draw();
}

function draw(reveal = false, step = false) {
  const img = S.img; if (!img) return;
  const W = canvas.width = 600, H = canvas.height = 800;
  // cover-fit the image into a 3:4 frame
  const scale = Math.max(W / img.width, H / img.height);
  const dw = img.width * scale, dh = img.height * scale, dx = (W - dw) / 2, dy = (H - dh) / 2;
  const st = S.state;
  if (st.done) {
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(img, dx, dy, dw, dh);
    if (reveal) animate('reveal');
    return;
  }
  const cols = LEVELS[Math.min(st.guesses.length, LEVELS.length - 1)];
  const rows = Math.round(cols * H / W);
  scratch.width = cols; scratch.height = rows;
  const sctx = scratch.getContext('2d');
  sctx.imageSmoothingEnabled = true; sctx.imageSmoothingQuality = 'high';
  sctx.drawImage(img, dx * cols / W, dy * rows / H, dw * cols / W, dh * rows / H);
  ctx.imageSmoothingEnabled = false;
  ctx.clearRect(0, 0, W, H);
  ctx.drawImage(scratch, 0, 0, W, H);
  if (step) animate('step');
}
function animate(cls) {
  const w = canvas.parentElement;
  w.classList.remove('reveal', 'step'); void w.offsetWidth; w.classList.add(cls);
}

// ---------- render ----------
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const kind = g => (g.correct ? 'c' : g.close ? 'y' : g.skip ? 's' : 'x');

let flashTimer;
function flash(text) {
  const el = $('msg');
  clearTimeout(flashTimer);
  el.textContent = text; el.hidden = !text;
  if (text) flashTimer = setTimeout(() => (el.hidden = true), 1800);
}

function render(reveal = false, step = false) {
  const st = S.state;
  $('meta').textContent = st.mode === 'daily' ? `#${st.puzzleNo} · ${st.date}` : 'Practice – unlimited covers';

  $('pips').innerHTML = Array.from({ length: st.maxGuesses }, (_, i) => {
    const g = st.guesses[i];
    return `<span class="pip ${g ? kind(g) : ''} ${!g && i === st.guesses.length && !st.done ? 'now' : ''}"></span>`;
  }).join('');

  $('history').innerHTML = st.guesses.map(g => `<li class="${kind(g)}"><span class="tag">${g.correct ? '✓' : g.skip ? '»' : '✕'}</span>${g.skip ? 'Skipped' : esc(g.text)}${g.close ? '<span class="note">Same series</span>' : ''}</li>`).reverse().join('');
  const wrap = canvas.parentElement;
  wrap.classList.toggle('won', st.done && st.won);
  wrap.classList.toggle('lost', st.done && !st.won);

  $('play').hidden = st.done;
  $('result').hidden = !st.done;
  $('skipBtn').textContent = st.guesses.length === st.maxGuesses - 1 ? 'Give up' : 'Skip';
  if (st.done) {
    $('result').className = 'result ' + (st.won ? 'won' : 'lost');
    $('resultTitle').textContent = st.won ? `Got it in ${st.guesses.length}/${st.maxGuesses}!` : 'Out of guesses';
    $('answer').innerHTML = `It was <b>${esc(st.answer.name)}</b>${st.answer.year ? ` (${st.answer.year})` : ''}`;
    $('againBtn').hidden = st.mode !== 'practice';
    $('shareBtn').hidden = st.mode !== 'daily';
    $('shareText').hidden = true;
  }
  $('statsCard').hidden = st.mode !== 'daily';
  if (st.stats) renderStats(st.stats);
  tick();
  draw(reveal, step);
}

function renderStats(s) {
  const pct = s.played ? Math.round((s.wins / s.played) * 100) : 0;
  $('stats').innerHTML = [[s.played, 'Played'], [pct + '%', 'Win %'], [s.streak, 'Streak'], [s.maxStreak, 'Best']]
    .map(([v, l]) => `<div><b>${v}</b><span>${l}</span></div>`).join('');
  const max = Math.max(1, ...s.dist);
  const last = S.state?.done && S.state.won ? S.state.guesses.length - 1 : -1;
  $('dist').innerHTML = s.dist.map((n, i) =>
    `<div class="row"><span>${i + 1}</span><div class="bar ${i === last ? 'hi' : ''}" style="width:${Math.max(8, (n / max) * 100)}%">${n}</div></div>`).join('');
}

function tick() {
  clearInterval(S.tickTimer);
  const st = S.state;
  if (!st || st.mode !== 'daily' || !st.done) { $('next').textContent = ''; return; }
  const end = Date.now() + st.resetInMs;
  const upd = () => {
    const ms = Math.max(0, end - Date.now());
    if (ms === 0) { clearInterval(S.tickTimer); $('next').textContent = 'A new cover is ready!'; return; }
    const h = Math.floor(ms / 3.6e6), m = Math.floor(ms / 6e4) % 60, s = Math.floor(ms / 1e3) % 60;
    $('next').textContent = `Next cover in ${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  };
  upd(); S.tickTimer = setInterval(upd, 1000);
}

async function loadBoard() {
  try {
    const b = await getJSON('/leaderboard' + q());
    const el = $('board');
    if (!b.players.length) { el.innerHTML = '<li class="empty">Nobody has played yet.</li>'; return; }
    let rank = 0;
    el.innerHTML = b.players.map(p => {
      const r = p.won ? ++rank : '';
      const initials = esc((p.name || '?').slice(0, 1).toUpperCase());
      const av = p.avatar ? `<img src="${esc(p.avatar)}" alt="" onerror="this.replaceWith(document.createTextNode('${initials}'))">` : initials;
      const sq = Array.from({ length: 6 }, (_, i) => `<i class="${p.pattern[i] || ''}"></i>`).join('');
      const score = p.won ? `${p.guesses}/6` : p.done ? 'X/6' : '…';
      return `<li class="${S.me && p.id === S.me.id ? 'me' : ''}"><span class="rank">${r}</span><span class="av">${av}</span><span class="who">${esc(p.name)}</span><span class="sq">${sq}</span><span class="score">${score}</span></li>`;
    }).join('');
  } catch (e) { console.warn('leaderboard', e); }
}

// ---------- autocomplete ----------
const norm = s => s.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
let normGames = [];
let active = -1;
let shown = [];

function suggest() {
  const v = norm($('guess').value);
  const list = $('suggest');
  if (!v) { list.hidden = true; shown = []; return; }
  const starts = [], has = [];
  for (const g of normGames) {
    if (g.n.startsWith(v) || g.n.includes(' ' + v)) starts.push(g);
    else if (g.n.includes(v)) has.push(g);
    if (starts.length >= 8) break;
  }
  shown = [...starts, ...has].slice(0, 8);
  active = shown.length ? 0 : -1;
  if (!shown.length) { list.innerHTML = '<li class="none">No matching game</li>'; list.hidden = false; return; }
  const raw = $('guess').value.trim();
  const re = raw ? new RegExp('(' + raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ')', 'i') : null;
  list.innerHTML = shown.map((g, i) => `<li data-i="${i}" class="${i === active ? 'active' : ''}">${re ? esc(g.name).replace(re, '<mark>$1</mark>') : esc(g.name)}</li>`).join('');
  list.hidden = false;
}
function setActive(i) {
  active = (i + shown.length) % shown.length;
  [...$('suggest').children].forEach((li, j) => li.classList.toggle('active', j === active));
  $('suggest').children[active]?.scrollIntoView({ block: 'nearest' });
}
function choose(i) {
  if (!shown[i]) return;
  $('guess').value = shown[i].name;
  $('suggest').hidden = true;
  submitGuess();
}

// ---------- actions ----------
let busy = false;
async function submitGuess(skip = false) {
  if (busy || !S.state || S.state.done) return;
  const text = $('guess').value.trim();
  if (!skip) {
    const exact = normGames.find(g => g.n === norm(text));
    if (!exact) {
      if (shown[active]) { $('guess').value = shown[active].name; return submitGuess(); }
      flash('Pick a game from the list'); return;
    }
    $('guess').value = exact.name;
  }
  busy = true; flash('');
  try {
    S.state = await postJSON('/guess' + q(), skip ? { skip: true } : { guess: $('guess').value });
    $('guess').value = ''; $('suggest').hidden = true;
    render(S.state.done, !S.state.done);
    if (S.state.mode === 'daily') loadBoard();
  } catch (e) {
    flash(e.message);
  } finally { busy = false; }
}

function shareText() {
  const st = S.state;
  const squares = st.guesses.map(g => (g.correct ? '🟩' : g.close ? '🟨' : g.skip ? '⬜' : '⬛')).join('');
  return `${document.title} #${st.puzzleNo} ${st.won ? st.guesses.length : 'X'}/${st.maxGuesses}\n🎮 ${squares}`;
}
async function copyShare() {
  const txt = shareText();
  try { await navigator.clipboard.writeText(txt); $('shareBtn').textContent = 'Copied!'; setTimeout(() => ($('shareBtn').textContent = 'Copy result'), 1500); }
  catch { const ta = $('shareText'); ta.value = txt; ta.hidden = false; ta.select(); }
}

async function switchMode(mode) {
  S.mode = mode;
  document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t.dataset.mode === mode));
  flash('');
  S.state = await getJSON('/state' + q());
  render();
  await loadCover();
}

// ---------- boot ----------
async function boot() {
  try {
    const cfg = await (await fetch(API + '/config')).json();
    document.title = cfg.appName; $('appName').textContent = cfg.appName;
    await login(cfg);
    $('bootMsg').textContent = 'Loading games…';
    S.me = await getJSON('/me');
    S.games = await getJSON('/games' + q());
    normGames = S.games.map(name => ({ name, n: norm(name) }));
    await switchMode('daily');
    $('boot').hidden = true;
    loadBoard();
    S.boardTimer = setInterval(loadBoard, 15000);
  } catch (e) {
    console.error(e);
    $('boot').classList.add('err');
    $('bootMsg').textContent = 'Could not start: ' + e.message;
  }
}

$('guess').addEventListener('input', () => { flash(''); suggest(); });
$('guess').addEventListener('keydown', e => {
  const open = !$('suggest').hidden && shown.length;
  if (e.key === 'ArrowDown' && open) { e.preventDefault(); setActive(active + 1); }
  else if (e.key === 'ArrowUp' && open) { e.preventDefault(); setActive(active - 1); }
  else if (e.key === 'Enter') { e.preventDefault(); open ? choose(active) : submitGuess(); }
  else if (e.key === 'Escape') $('suggest').hidden = true;
});
$('suggest').addEventListener('mousedown', e => { const li = e.target.closest('li[data-i]'); if (li) { e.preventDefault(); choose(+li.dataset.i); } });
$('guess').addEventListener('blur', () => setTimeout(() => ($('suggest').hidden = true), 120));
$('guessBtn').addEventListener('click', () => submitGuess());
$('skipBtn').addEventListener('click', () => submitGuess(true));
$('shareBtn').addEventListener('click', copyShare);
$('againBtn').addEventListener('click', async () => {
  S.state = await postJSON('/practice/new' + q());
  render(); await loadCover(); $('guess').focus();
});
document.querySelectorAll('.tab').forEach(t => t.addEventListener('click', () => { if (t.dataset.mode !== S.mode) switchMode(t.dataset.mode).catch(e => (flash(e.message))); }));

boot();
