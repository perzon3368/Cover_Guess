# Putting Cover Guess on your Discord server (Wordle-style)

How it works once it's set up:
- Anyone opens the **App Launcher** (🚀 / the apps button by the chat box, or in a voice call) in any channel and picks **Cover Guess**.
- It opens in a window over Discord, just like Wordle.
- The bot posts **one results message per channel per day** and updates it as people play: everyone's 🟩🟨⬛⬜ squares and scores, plus a **Play** button that opens the game.
- Next day there's a new cover and a fresh results message.

You'll need about 15 minutes, Node.js (LTS from nodejs.org) and your PC left on while people play.
To keep it running without your PC, see "Keeping it online" at the bottom.

---

## 1. Create the app
1. Go to https://discord.com/developers/applications, click **New Application** and name it (for example "Cover Guess").
2. Optionally, upload an icon on **General Information**.
3. On **General Information**, copy the **Application ID** and the **Public Key**.

## 2. Get the secrets
1. **OAuth2**: click **Reset Secret** and copy the **Client Secret**.
2. Still on OAuth2, under **Redirects**, add `https://127.0.0.1` and save. It's a placeholder Discord requires.
3. **Bot**: click **Reset Token** and copy the token. Never share it.

## 3. Fill in `.env`
Double-click **Start-Discord.bat** once. It creates `.env` and opens it in Notepad. Fill in:
```
DISCORD_CLIENT_ID=<Application ID>
DISCORD_CLIENT_SECRET=<Client Secret>
DISCORD_BOT_TOKEN=<Bot token>
DISCORD_PUBLIC_KEY=<Public Key>
```
Save and close Notepad.

## 4. Start it
1. If you don't have cloudflared yet, install it once in a terminal: `winget install --id Cloudflare.cloudflared`.
2. Double-click **Start-Discord.bat**. The first run installs packages (about 1 minute).
3. A second window opens with the tunnel. Copy the address that looks like `https://something-random.trycloudflare.com`.

## 5. Tell Discord where it lives
In the Developer Portal:
1. **Activities → Settings**: turn on **Enable Activities**.
2. **Activities → URL Mappings**: set **Root Mapping** (`/`) to `something-random.trycloudflare.com` (no `https://`).
3. **General Information → Interactions Endpoint URL**: enter `https://something-random.trycloudflare.com/interactions` and save.
   Discord tests it straight away, so the server must be running. This is what makes the **Play** button work.

## 6. Add it to your server
1. **Installation**: make sure **Guild Install** is ticked.
2. Under **Default Install Settings → Guild Install**:
   - Scopes: `applications.commands` and `bot`
   - Permissions: **View Channels** and **Send Messages**
3. Copy the **Install Link**, open it, pick your server and authorise.

## 7. Play
In any text channel, or a voice call, open the App Launcher, pick **Cover Guess** and press **Launch**.
After your first guess, the results message appears in that channel.

---

## Good to know
- **Fewer than 25 members:** until Discord verifies your app, Activities only work in servers with fewer than 25 members.
  They're also only visible to you, your app team and **App Testers** (Developer Portal → App Testers).
- **The tunnel address changes every time you restart Start-Discord.bat.** When it does, update the URL Mapping and Interactions Endpoint (step 5).
- **No results message?** Check that the bot can see and post in that channel (channel settings → permissions).
- **Turning off results messages:** set `POST_RESULTS=false` in `.env`.
- **Turning off the Play button:** leave `DISCORD_PUBLIC_KEY` empty.

## Keeping it online
For a permanent address that doesn't change, run it on an always-on host (Railway, Render, Fly.io or a VPS) with `npm install && npm run build && npm start`.
Put the same `.env` values in the host's environment settings, and keep the `data/` folder persistent, because stats live there.
Then set the URL Mapping and Interactions Endpoint once.
