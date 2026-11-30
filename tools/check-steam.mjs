// Checks data/steam-games.json against Steam: right game for each app ID, and a cover image exists.
// Run: npm run check-steam
import fs from 'node:fs';
import { steamCovers, normalize } from '../server/games.js';

const list = JSON.parse(fs.readFileSync(new URL('../data/steam-games.json', import.meta.url)));
let bad = 0;
for (const [id, name] of list) {
  let steamName = '?';
  try {
    const r = await fetch(`https://store.steampowered.com/api/appdetails?appids=${id}&filters=basic`);
    steamName = (await r.json())?.[id]?.data?.name ?? '(not found)';
  } catch (e) { steamName = '(error ' + e.message + ')'; }
  let cover = null;
  for (const u of steamCovers(id)) {
    try { const r = await fetch(u, { method: 'HEAD' }); if (r.ok) { cover = u; break; } } catch {}
  }
  const a = normalize(name), b = normalize(steamName);
  const nameOk = a === b || b.includes(a) || a.includes(b);
  if (!nameOk || !cover) {
    bad++;
    console.log(`✗ ${id}  list: "${name}"  steam: "${steamName}"${cover ? '' : '  (no cover image)'}`);
  }
  await new Promise(r => setTimeout(r, 350)); // be gentle with Steam
}
console.log(bad ? `\n${bad} entr${bad === 1 ? 'y needs' : 'ies need'} a look (fix the ID or remove the line).` : '\nAll games look good.');
