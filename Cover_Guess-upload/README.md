# Cover Guess – a daily "guess the game from its cover" Discord Activity

Everyone in the server gets the same pixelated game cover each day (it resets at midnight, UK time by default).
Each wrong guess or skip makes the cover sharper. You get 6 tries.

- 🟩 correct · 🟨 same series (e.g. another Resident Evil) · ⬛ wrong · ⬜ skipped
- **Daily**: one cover per day, plus stats, streaks and a "Today in this server" leaderboard
- **Practice**: unlimited random covers that don't count towards stats
- Games: about 185 popular Steam games built in, with covers loaded from Steam. You can also use IGDB or your own list.

You need **Node.js 20.12 or newer** (the LTS version from nodejs.org is fine).

---

## 1. Test it in your browser first (real covers, no Discord)

**Windows:** double-click `Play-Test.bat`. It starts the server and opens http://localhost:3001.
**Mac/Linux:** run `./play-test.sh`.

That's all you need. No `npm install` and no keys. You play as a guest. Close the window to stop it.
To start over, delete `data/state.json`.

Optional: run `npm run check-steam` once. It checks that every Steam ID in `data/steam-games.json` matches the right game and has a cover image.

---

## 2. Put it on your Discord server

**Recommended (always online, free):** follow **SETUP-CLOUDFLARE.md**. GitHub Pages hosts the game page, and a free Cloudflare Worker (`worker/`) runs the backend.

**Alternative (runs on your PC):** follow **SETUP-DISCORD.md** and use **Start-Discord.bat**.
Like Wordle, people launch it from the App Launcher, and a daily results message with a Play button appears in the channel.

---

## Choosing the games

Set `GAME_SOURCE` in `.env`. You can combine sources, for example `steam,custom`.

| Source | What you get | Setup |
|---|---|---|
| `steam` (default) | ~185 popular games | Nothing. Edit `data/steam-games.json` to add or remove games: `[appId, "Name", year, "series-or-null"]`. The app ID is the number in the game's Steam store link. |
| `igdb` | Top ~600 games across every platform, including Nintendo and PlayStation exclusives | Register an app at https://dev.twitch.tv/console and add `IGDB_CLIENT_ID` and `IGDB_CLIENT_SECRET` |
| `custom` | Anything you like | Copy `data/custom-games.example.json` to `data/custom-games.json` and put images in `covers/` |

The day's answer is saved when it's first picked, so editing the list never changes today's puzzle.
Games aren't repeated until the whole list has been used.

## Tweaking
- **How fast the cover sharpens:** `LEVELS` at the top of `public/app.js`. Each number is how many blocks across the cover is at that attempt.
- **Colours:** at the top of `public/style.css`.
- **Reset time:** `TIMEZONE` in `.env`.

## Files
```
server/server.js     HTTP server: Discord login, puzzles, covers, leaderboard
server/games.js      loads games from Steam list / IGDB / custom list
server/store.js      saves answers, progress and stats to data/state.json
public/              the game page (index.html, app.js, style.css)
client/sdk-entry.js  bundled into public/vendor/discord-sdk.js by `npm run build`
tools/check-steam.mjs checks the Steam list
```
