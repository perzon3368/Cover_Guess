// Wordle-style channel messages: one results message per channel per day, edited as people play,
// with a Play button that opens the Activity. Also handles Discord's interactions endpoint for that button.
import crypto from 'node:crypto';
import { config } from './config.js';
import * as store from './store.js';

const API = 'https://discord.com/api/v10';
const queues = new Map();   // channelId -> promise chain (one edit at a time per channel)
const timers = new Map();   // channelId -> debounce timer

export const botEnabled = () => !!(config.botToken && config.postResults);

async function discord(method, path, body) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await fetch(API + path, {
      method,
      headers: { Authorization: `Bot ${config.botToken}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (r.status === 429) { // rate limited – wait and retry
      const j = await r.json().catch(() => ({}));
      await new Promise(res => setTimeout(res, (j.retry_after || 1) * 1000 + 100));
      continue;
    }
    return r;
  }
  throw new Error('rate limited');
}

const EMOJI = { c: '🟩', y: '🟨', x: '⬛', s: '⬜' };

function buildMessage(date, guildId) {
  const players = store.leaderboard(date, guildId);
  const no = store.puzzleNumber(date);
  const done = players.filter(p => p.done);
  const won = players.filter(p => p.won);
  const lines = players.slice(0, 25).map((p, i) => {
    const who = /^\d+$/.test(p.id) ? `<@${p.id}>` : `**${p.name}**`;
    const squares = [...p.pattern].map(c => EMOJI[c] || '⬜').join('') || '▫️';
    const score = p.won ? `${p.guesses}/6` : p.done ? 'X/6' : 'playing…';
    const medal = p.won ? (['🥇', '🥈', '🥉'][won.indexOf(p)] || '✅') : p.done ? '❌' : '🎮';
    return `${medal} ${squares} ${who} · ${score}`;
  });
  if (players.length > 25) lines.push(`…and ${players.length - 25} more`);
  const header = `## 🖼️ ${config.appName} #${no}\n` +
    `${players.length} player${players.length === 1 ? '' : 's'} · ${won.length} solved · ${done.length - won.length} out of guesses`;
  const msg = {
    content: `${header}\n\n${lines.join('\n')}\n\n-# Guess the game from its pixelated cover. New cover every day.`,
    allowed_mentions: { parse: [] }, // show names without pinging anyone
  };
  if (config.publicKey) {
    msg.components = [{ type: 1, components: [{ type: 2, style: 3, label: 'Play', emoji: { name: '🎮' }, custom_id: 'cg_play' }] }];
  }
  return msg;
}

async function upsert(date, guildId, channelId) {
  const body = buildMessage(date, guildId);
  const existing = store.getPost(date, channelId);
  if (existing) {
    const r = await discord('PATCH', `/channels/${channelId}/messages/${existing}`, body);
    if (r.ok) return;
    if (r.status !== 404) { console.warn('[bot] edit failed', r.status, await r.text()); return; }
  }
  const r = await discord('POST', `/channels/${channelId}/messages`, body);
  if (!r.ok) { console.warn('[bot] post failed', r.status, await r.text()); return; }
  store.setPost(date, channelId, (await r.json()).id);
}

// Called after someone starts or finishes today's puzzle. Bursts are merged.
export function queueResults(date, guildId, channelId) {
  if (!botEnabled() || !channelId) return;
  clearTimeout(timers.get(channelId));
  timers.set(channelId, setTimeout(() => {
    timers.delete(channelId);
    const prev = queues.get(channelId) || Promise.resolve();
    const next = prev.then(() => upsert(date, guildId, channelId)).catch(e => console.warn('[bot]', e.message));
    queues.set(channelId, next);
  }, 1500));
}

// ---------- interactions endpoint (for the Play button) ----------
let pubKey = null;
function verify(req, raw) {
  if (!config.publicKey) return false;
  pubKey ||= crypto.createPublicKey({
    key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(config.publicKey, 'hex')]),
    format: 'der', type: 'spki',
  });
  const sig = req.headers['x-signature-ed25519'];
  const ts = req.headers['x-signature-timestamp'];
  if (!sig || !ts) return false;
  try { return crypto.verify(null, Buffer.concat([Buffer.from(ts), raw]), pubKey, Buffer.from(sig, 'hex')); }
  catch { return false; }
}

export async function handleInteraction(req, res) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks);
  if (!verify(req, raw)) { res.writeHead(401); return res.end('invalid request signature'); }
  const i = JSON.parse(raw.toString());
  let reply;
  if (i.type === 1) reply = { type: 1 };                                   // PING -> PONG
  else if (i.type === 3 && i.data?.custom_id === 'cg_play') reply = { type: 12 }; // button -> LAUNCH_ACTIVITY
  else if (i.type === 2) reply = { type: 12 };                             // any command -> launch too
  else reply = { type: 4, data: { content: 'Unknown action', flags: 64 } };
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(reply));
}
