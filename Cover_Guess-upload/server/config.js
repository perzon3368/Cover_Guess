import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Load .env if present (values already set in the environment win).
try { process.loadEnvFile(path.join(ROOT, '.env')); } catch {}

const env = process.env;
const bool = (v, d = false) => (v == null || v === '' ? d : /^(1|true|yes|on)$/i.test(v));

const hasIgdb = !!(env.IGDB_CLIENT_ID && env.IGDB_CLIENT_SECRET);

export const config = {
  port: Number(env.PORT) || 3001,
  appName: env.APP_NAME || 'Cover Guess',
  discordClientId: env.DISCORD_CLIENT_ID || '',
  discordClientSecret: env.DISCORD_CLIENT_SECRET || '',
  // Wordle-style daily results message in the channel (needs the bot token; public key adds a Play button)
  botToken: env.DISCORD_BOT_TOKEN || '',
  publicKey: env.DISCORD_PUBLIC_KEY || '',
  postResults: bool(env.POST_RESULTS, true),
  // Lets the game be played in a normal browser (outside Discord) as a guest. Handy for testing.
  allowGuest: bool(env.ALLOW_GUEST, false),
  igdbClientId: env.IGDB_CLIENT_ID || '',
  igdbClientSecret: env.IGDB_CLIENT_SECRET || '',
  igdbPoolSize: Math.min(2000, Number(env.IGDB_POOL_SIZE) || 600),
  igdbMinRatings: Number(env.IGDB_MIN_RATINGS) || 150,
  gameSource: (env.GAME_SOURCE || (hasIgdb ? 'igdb' : 'steam')).toLowerCase(),
  timezone: env.TIMEZONE || 'Europe/London',
  maxGuesses: 6,
  salt: env.PUZZLE_SALT || 'cover-guess',
};
