// Cover Guess – client. Runs inside Discord (via the Embedded App SDK) or in a normal browser as a guest.
const $ = id => document.getElementById(id);
const params = new URLSearchParams(location.search);
const IN_DISCORD = params.has('frame_id');
const CFG_API = (window.CG_CONFIG && window.CG_CONFIG.apiUrl || '').replace(/\/+$/, '');
const API = IN_DISCORD ? '/.proxy/api' : CFG_API ? CFG_API + '/api' : '/api';

// Pixel columns across the cover for each attempt (index = guesses used). Final reveal is full resolution.
const LEVELS = [6, 9, 14, 21, 32, 48];
const MODE_LABEL = { daily: 'Daily', practice: 'Unlimited', streak: 'Streak battle' };

const S = {
  auth: '', guildId: null, channelId: null, room: null, me: null, mode: 'daily', features: [],
  state: null, games: [], img: null, coverPid: null, coverSeq: 0, holdReveal: false,
  boardTimer: null, tickTimer: null, roomTimer: null, room_: null,
};
const has = f => S.features.includes(f);

// ---------- api ----------
async function api(path, opts = {}) {
  const r = await fetch(API + path, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(S.auth ? { Authorization: S.auth } : {}), ...(opts.headers || {}) },
  });
  if (!r.ok) {
    const j = await r.json().catch(() => ({}));
    throw Object.assign(new Error(j.error || `HTTP ${r.status}`), { status: r.status, body: j });
  }
  return r;
}
const getJSON = async p => (await api(p)).json();
const postJSON = async (p, body) => (await api(p, { method: 'POST', body: JSON.stringify(body || {}) })).json();
const q = (extra = '', mode = S.mode) =>
  `?mode=${mode}${S.guildId ? `&guild=${S.guildId}` : ''}${S.channelId ? `&channel=${S.channelId}` : ''}${S.room ? `&room=${encodeURIComponent(S.room)}` : ''}${extra}`;
const avatarURL = id => `${API}/avatar?u=${encodeURIComponent(id)}`;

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
    S.room = sdk.instanceId || (S.channelId ? 'c' + S.channelId : null); // everyone in this activity session shares a Streak room
    S.sdk = sdk;
    return;
  }
  if (!cfg.allowGuest) throw new Error('Open this as an Activity inside Discord.');
  let id;
  try { id = localStorage.getItem('cg-guest'); } catch {}
  if (!id) { id = Math.random().toString(36).slice(2, 10); try { localStorage.setItem('cg-guest', id); } catch {} }
  S.auth = 'Guest ' + id;
  S.guildId = params.get('guild') || null;
  S.channelId = params.get('channel') || null;
  S.room = params.get('room') || 'browser';
}

// ---------- cover ----------
const canvas = $('cover');
const ctx = canvas.getContext('2d');
const scratch = document.createElement('canvas');

// Loads the cover for the puzzle in S.state. If the server says the puzzle changed, refresh and retry.
async function loadCover(retry = true) {
  const seq = ++S.coverSeq;
  const pid = S.state?.pid || null;
  $('coverLoading').hidden = false;
  try {
    const r = await api('/cover' + q(`&t=${Date.now()}${pid ? `&pid=${encodeURIComponent(pid)}` : ''}`));
    const blob = await r.blob();
    const img = new Image();
    await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = URL.createObjectURL(blob); });
    if (seq !== S.coverSeq) return; // a newer load started meanwhile
    S.img = img; S.coverPid = pid;
    $('coverLoading').hidden = true;
    draw();
  } catch (e) {
    if (seq !== S.coverSeq) return;
    if (e.status === 409 && retry) { await refreshState(); return loadCover(false); }
    $('coverLoading').textContent = 'Could not load the cover';
    throw e;
  }
}

function syncCover() {
  if (S.holdReveal) return;
  if (S.state?.pid && S.state.pid !== S.coverPid) loadCover().catch(e => flash(e.message));
  else draw();
}

function draw(reveal = false, step = false) {
  const img = S.img; if (!img) return;
  const W = canvas.width = 600, H = canvas.height = 800;
  const scale = Math.max(W / img.width, H / img.height);
  const dw = img.width * scale, dh = img.height * scale, dx = (W - dw) / 2, dy = (H - dh) / 2;
  const st = S.state;
  if (st.done || S.holdReveal) {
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
function flash(text, ms = 1800) {
  const el = $('msg');
  clearTimeout(flashTimer);
  el.textContent = text; el.hidden = !text;
  if (text) flashTimer = setTimeout(() => (el.hidden = true), ms);
}

function render(reveal = false, step = false) {
  const st = S.state;
  $('meta').textContent =
    st.mode === 'daily' ? `#${st.puzzleNo} · ${st.date}` :
    st.mode === 'streak' ? `Round ${st.round} · 🔥 ${st.streak} in a row${st.best ? ` · best ${st.best}` : ''}` :
    'Unlimited – a new cover every time';

  $('pips').innerHTML = Array.from({ length: st.maxGuesses }, (_, i) => {
    const g = st.guesses[i];
    return `<span class="pip ${g ? kind(g) : ''} ${!g && i === st.guesses.length && !st.done ? 'now' : ''}"></span>`;
  }).join('');

  $('history').innerHTML = st.guesses.map(g => `<li class="${kind(g)}"><span class="tag">${g.correct ? '✓' : g.skip ? '»' : '✕'}</span>${g.skip ? 'Skipped' : esc(g.text)}${g.close ? '<span class="note">Same series</span>' : ''}</li>`).reverse().join('');
  const wrap = canvas.parentElement;
  wrap.classList.toggle('won', !!(st.done && st.won) || S.holdReveal);
  wrap.classList.toggle('lost', !!(st.done && !st.won));

  $('play').hidden = st.done;
  $('result').hidden = !st.done;
  $('skipBtn').textContent = st.guesses.length === st.maxGuesses - 1 ? 'Give up' : 'Skip';
  if (st.done) {
    $('result').className = 'result ' + (st.won ? 'won' : 'lost');
    const ans = `It was <b>${esc(st.answer.name)}</b>${st.answer.year ? ` (${st.answer.year})` : ''}`;
    if (st.mode === 'streak') {
      $('resultTitle').textContent = `Run over – ${st.streak} in a row`;
      $('answer').innerHTML = ans;
      $('againBtn').hidden = false;
      $('againBtn').disabled = !st.canNewRound;
      $('againBtn').textContent = st.canNewRound ? 'New round' : `Waiting for ${st.stillPlaying} player${st.stillPlaying === 1 ? '' : 's'}…`;
    } else {
      $('resultTitle').textContent = st.won ? `Got it in ${st.guesses.length}/${st.maxGuesses}!` : 'Out of guesses';
      $('answer').innerHTML = ans;
      $('againBtn').hidden = st.mode !== 'practice';
      $('againBtn').disabled = false;
      $('againBtn').textContent = 'New cover';
    }
    $('shareBtn').hidden = st.mode !== 'daily';
    $('shareText').hidden = true;
  }
  $('statsCard').hidden = st.mode !== 'daily';
  $('boardTitle').textContent = st.mode === 'streak' ? `Streak battle · round ${st.round}` : 'Today in this server';
  $('legend').hidden = st.mode === 'streak';
  if (st.stats) renderStats(st.stats);
  tick();
  if (S.holdReveal) return;
  if (st.pid && st.pid !== S.coverPid) syncCover(); else draw(reveal, step);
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

const avatarHTML = p => {
  const initial = esc((p.name || '?').slice(0, 1).toUpperCase());
  return `<img src="${avatarURL(p.id)}" alt="" onerror="this.replaceWith(document.createTextNode('${initial}'))">`;
};

async function loadBoard() {
  if (S.mode === 'streak') return loadRoom();
  try {
    const b = await getJSON('/leaderboard' + q('', 'daily'));
    const el = $('board');
    if (!b.players.length) { el.innerHTML = '<li class="empty">Nobody has played yet.</li>'; return; }
    let rank = 0;
    el.innerHTML = b.players.map(p => {
      const r = p.won ? ++rank : '';
      const sq = Array.from({ length: 6 }, (_, i) => `<i class="${p.pattern[i] || ''}"></i>`).join('');
      const score = p.won ? `${p.guesses}/6` : p.done ? 'X/6' : '…';
      return `<li class="${S.me && p.id === S.me.id ? 'me' : ''}"><span class="rank">${r}</span><span class="av">${avatarHTML(p)}</span><span class="who">${esc(p.name)}</span><span class="sq">${sq}</span><span class="score">${score}</span></li>`;
    }).join('');
  } catch (e) { console.warn('leaderboard', e); }
}

// Streak battle scoreboard (live)
async function loadRoom() {
  if (S.mode !== 'streak' || !S.state) return;
  try {
    const r = await getJSON('/room' + q());
    S.room_ = r;
    if (r.round && S.state.round && r.round !== S.state.round) { await refreshState(); flash(`Round ${r.round} started!`); return; }
    const el = $('board');
    el.innerHTML = r.players.length ? r.players.map((p, i) => `
      <li class="${S.me && p.id === S.me.id ? 'me' : ''}${p.out ? ' out' : ''}">
        <span class="rank">${i + 1}</span><span class="av">${avatarHTML(p)}</span>
        <span class="who">${esc(p.name)}</span>
        <span class="status">${p.out ? 'out' : 'playing'}</span>
        <span class="streak">${p.streak}</span></li>`).join('') : '<li class="empty">Nobody here yet.</li>';
    if (S.state.done && (S.state.canNewRound !== r.canNewRound || S.state.stillPlaying !== r.players.filter(p => !p.out).length)) {
      S.state.canNewRound = r.canNewRound;
      S.state.stillPlaying = r.players.filter(p => !p.out).length;
      render();
    }
  } catch (e) { console.warn('room', e); }
}

// ---------- Wordle-style results picture (drawn here, posted by the bot) ----------
const PIC = {
  bg: '#121213', border: '#3a3a3c', text: '#ffffff', dim: '#818384',
  green: '#538d4e', yellow: '#b59f3b', wrong: '#3a3a3c', skip: '#d7dadc', empty: '#121213', emptyLine: '#3a3a3c',
  font: '"Helvetica Neue", Helvetica, Arial, system-ui, sans-serif',
};
function loadImg(src) {
  return new Promise(res => { const i = new Image(); i.crossOrigin = 'anonymous'; i.onload = () => res(i); i.onerror = () => res(null); i.src = src; });
}
function rr(c, x, y, w, h, r) { c.beginPath(); c.roundRect ? c.roundRect(x, y, w, h, r) : c.rect(x, y, w, h); }

async function drawResultsPicture(data) {
  const CW = 92, CH = data.kind === 'streak' ? 168 : 182, GAP = 12, PAD = 24, TOP = 58, PER = 5, SC = 2;
  const MAXC = 15;
  let players = data.players;
  if (players.length > MAXC) players = [...players.slice(0, MAXC - 1), { more: players.length - (MAXC - 1) }];
  const n = Math.max(1, players.length), cols = Math.min(PER, n), rows = Math.ceil(n / PER);
  const W = Math.max(PAD * 2 + cols * CW + (cols - 1) * GAP, 300), H = TOP + rows * CH + (rows - 1) * GAP + PAD;
  const cv = document.createElement('canvas'); cv.width = W * SC; cv.height = H * SC;
  const c = cv.getContext('2d'); c.scale(SC, SC);
  c.fillStyle = PIC.bg; c.fillRect(0, 0, W, H);
  c.fillStyle = PIC.text; c.textAlign = 'center'; c.textBaseline = 'alphabetic';
  c.font = `600 16px ${PIC.font}`; c.fillText(data.title, W / 2, 34);

  const avatars = await Promise.all(players.map(p => (p.more ? null : loadImg(avatarURL(p.id)))));
  const x0 = (W - (cols * CW + (cols - 1) * GAP)) / 2;
  const topStreak = data.kind === 'streak' ? Math.max(...data.players.map(p => p.streak)) : 0;
  players.forEach((p, i) => {
    const x = x0 + (i % PER) * (CW + GAP), y = TOP + Math.floor(i / PER) * (CH + GAP);
    const winner = data.kind === 'streak' && !p.more && p.streak === topStreak && topStreak > 0;
    rr(c, x + 0.5, y + 0.5, CW - 1, CH - 1, 14); c.lineWidth = 1; c.strokeStyle = winner ? PIC.green : PIC.border; c.stroke();
    if (p.more) { c.fillStyle = PIC.dim; c.font = `600 22px ${PIC.font}`; c.fillText(`+${p.more}`, x + CW / 2, y + CH / 2 + 8); return; }
    // avatar
    const R = 30, cx = x + CW / 2, cy = y + 12 + R;
    c.save(); c.beginPath(); c.arc(cx, cy, R, 0, Math.PI * 2); c.closePath(); c.clip();
    if (avatars[i]) c.drawImage(avatars[i], cx - R, cy - R, R * 2, R * 2);
    else { c.fillStyle = '#5865f2'; c.fillRect(cx - R, cy - R, R * 2, R * 2); c.fillStyle = '#fff'; c.font = `600 24px ${PIC.font}`; c.fillText((p.name || '?')[0].toUpperCase(), cx, cy + 8); }
    c.restore();
    if (data.kind === 'streak') {
      c.fillStyle = winner ? PIC.green : PIC.text; c.font = `700 40px ${PIC.font}`; c.fillText(String(p.streak), cx, y + 126);
      c.fillStyle = PIC.dim; c.font = `500 11px ${PIC.font}`; c.fillText('in a row', cx, y + 146);
      return;
    }
    // Wordle-style grid: one row per try
    const SQ = 12, G = 3, gw = 5 * SQ + 4 * G, gx = x + (CW - gw) / 2, gy = y + 84;
    const colour = { c: PIC.green, y: PIC.yellow, x: PIC.wrong, s: PIC.skip };
    for (let r = 0; r < 6; r++) for (let k = 0; k < 5; k++) {
      const sx = gx + k * (SQ + G), sy = gy + r * (SQ + G), res = p.pattern[r];
      if (res) { c.fillStyle = colour[res]; c.fillRect(sx, sy, SQ, SQ); }
      else { c.fillStyle = PIC.empty; c.fillRect(sx, sy, SQ, SQ); c.strokeStyle = PIC.emptyLine; c.lineWidth = 1; c.strokeRect(sx + 0.5, sy + 0.5, SQ - 1, SQ - 1); }
    }
  });
  return new Promise(res => cv.toBlob(res, 'image/png'));
}

let postBusy = false, postAgain = null;
async function postResultsPicture(kindName) {
  if (!has('results-image')) return;
  if (postBusy) { postAgain = kindName; return; }
  postBusy = true;
  try {
    const data = await getJSON('/results' + q(`&kind=${kindName}`, kindName === 'streak' ? 'streak' : 'daily'));
    if (!data.players.length) return;
    const blob = await drawResultsPicture(data);
    await api('/results/image' + q(`&kind=${kindName}`, kindName === 'streak' ? 'streak' : 'daily'), { method: 'POST', body: blob, headers: { 'Content-Type': 'image/png' } });
  } catch (e) { console.warn('results picture', e); }
  finally {
    postBusy = false;
    if (postAgain) { const k = postAgain; postAgain = null; postResultsPicture(k); }
  }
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
  const starts = [], hasIt = [];
  for (const g of normGames) {
    if (g.n.startsWith(v) || g.n.includes(' ' + v)) starts.push(g);
    else if (g.n.includes(v)) hasIt.push(g);
    if (starts.length >= 8) break;
  }
  shown = [...starts, ...hasIt].slice(0, 8);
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
async function refreshState() {
  S.state = await getJSON('/state' + q());
  render();
}

let busy = false;
async function submitGuess(skip = false) {
  if (busy || !S.state || S.state.done || S.holdReveal) return;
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
  const mode = S.mode;
  try {
    const body = skip ? { skip: true } : { guess: $('guess').value };
    if (S.state.pid) body.pid = S.state.pid;
    const next = await postJSON('/guess' + q(), body);
    if (mode !== S.mode) return;
    $('guess').value = ''; $('suggest').hidden = true;

    if (next.solved) {
      // Streak: show the solved cover in full for a moment, then move on to the next one
      S.state = { ...S.state, guesses: [...S.state.guesses, { correct: true, text: next.solved.name }] };
      S.holdReveal = true;
      render(); draw(true);
      flash(`✓ ${next.solved.name} – ${next.streak} in a row!`, 1500);
      await new Promise(r => setTimeout(r, 1300));
      S.holdReveal = false;
      S.state = next;
      render();
    } else {
      S.state = next;
      render(next.done, !next.done);
    }
    if (next.postImage) postResultsPicture('daily');
    if (next.postRoundImage) postResultsPicture('streak');
    loadBoard();
  } catch (e) {
    if (e.status === 409 && e.body?.state) {
      S.state = e.body.state; render();
      flash('That cover had changed – here is the right one');
    } else flash(e.message);
  } finally { busy = false; }
}

function shareText() {
  const st = S.state;
  const squares = st.guesses.map(g => (g.correct ? '🟩' : g.close ? '🟨' : g.skip ? '⬜' : '⬛')).join('');
  return `${document.title} #${st.puzzleNo} ${st.won ? st.guesses.length : 'X'}/${st.maxGuesses}\n🎮 ${squares}`;
}
async function copyShare() {
  const txt = shareText();
  try { await navigator.clipboard.writeText(txt); flash('Copied results to clipboard'); }
  catch { const ta = $('shareText'); ta.value = txt; ta.hidden = false; ta.select(); }
}

async function switchMode(mode) {
  S.mode = mode;
  S.holdReveal = false;
  document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t.dataset.mode === mode));
  flash('');
  S.coverPid = null; S.img = null;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  $('board').innerHTML = '';
  S.state = await getJSON('/state' + q());
  render();
  if (!S.state.pid) await loadCover(); // older servers without puzzle ids
  loadBoard();
  clearInterval(S.roomTimer);
  if (mode === 'streak') S.roomTimer = setInterval(loadRoom, 3000);
}

// ---------- boot ----------
async function boot() {
  try {
    const cfg = await (await fetch(API + '/config')).json();
    S.features = cfg.features || [];
    document.title = cfg.appName; $('appName').textContent = cfg.appName;
    document.querySelector('.tab[data-mode=streak]').hidden = !has('streak');
    await login(cfg);
    $('bootMsg').textContent = 'Loading games…';
    S.me = await getJSON('/me');
    S.games = await getJSON('/games' + q());
    normGames = S.games.map(name => ({ name, n: norm(name) }));
    await switchMode('daily');
    $('boot').hidden = true;
    S.boardTimer = setInterval(() => { if (S.mode !== 'streak') loadBoard(); }, 15000);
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
  if ($('againBtn').disabled) return;
  try {
    S.state = await postJSON((S.mode === 'streak' ? '/streak/new' : '/practice/new') + q());
    render();
    if (!S.state.pid) await loadCover();
    loadBoard();
    $('guess').focus();
  } catch (e) { flash(e.message); }
});
document.querySelectorAll('.tab').forEach(t => t.addEventListener('click', () => { if (t.dataset.mode !== S.mode) switchMode(t.dataset.mode).catch(e => (flash(e.message))); }));

boot();
