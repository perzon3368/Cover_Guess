# Setup: GitHub Pages + Cloudflare Worker (always online, free)

How it fits together:
- **GitHub Pages** hosts the game page: `https://perzon3368.github.io/Cover_Guess/`. It rebuilds automatically on every push.
- **The Cloudflare Worker** is the backend that holds the secrets. It handles Discord sign-in, the daily answer, covers, stats, the leaderboard, the results message and the Play button.
- **Discord** loads the page from GitHub and talks to the Worker through its URL mappings.

---

## Part A – Cloudflare Worker (about 5 min)

1. Log in to https://dash.cloudflare.com.
2. Go to **Workers & Pages → Create application**, then click **Get started** next to **Import a repository**.
3. Click **Connect GitHub**. Allow Cloudflare access to the **Cover_Guess** repo (or all repos), then select **perzon3368/Cover_Guess**.
4. Configure the project:
   - **Project name:** `cover-guess`. It must be exactly this, because it has to match `worker/wrangler.toml`.
   - **Build command:** leave empty.
   - **Deploy command:** `npx wrangler deploy` (the default).
   - **Advanced settings → Root directory / Path:** `worker`
5. Click **Save and Deploy** and wait for the green tick (about 1 minute).
6. Copy your Worker address from the Worker's page. It looks like `https://cover-guess.<your-name>.workers.dev`.
   Opening it in a browser should show **"Cover Guess backend is running ✔"**.

> If Cloudflare asks you to pick a workers.dev subdomain the first time, pick anything. It becomes part of the address.

## Part B – Discord app (about 5 min)

1. Go to https://discord.com/developers/applications, click **New Application** and name it "Cover Guess".
2. On **General Information**, copy the **Application ID** and the **Public Key**.
3. **OAuth2**:
   - Click **Reset Secret** and copy the **Client Secret**.
   - Under **Redirects**, add `https://127.0.0.1` (a placeholder) and save.
4. **Bot**: click **Reset Token** and copy the token. Never share it or put it in GitHub.

## Part C – Give the Worker the Discord keys

1. In Cloudflare, open your **cover-guess** Worker and go to **Settings → Variables and Secrets → Add**.
2. Add these four, each with **Type: Secret**:

| Name | Value |
|---|---|
| `DISCORD_CLIENT_ID` | Application ID |
| `DISCORD_CLIENT_SECRET` | Client Secret |
| `DISCORD_BOT_TOKEN` | Bot token |
| `DISCORD_PUBLIC_KEY` | Public Key |

3. Click **Deploy** (or **Save and deploy**).

## Part D – Point Discord at GitHub + the Worker

In the Discord Developer Portal:

1. **Activities → Settings:** turn on **Enable Activities**.
2. **Activities → URL Mappings:**

| Prefix | Target |
|---|---|
| `/` (Root Mapping) | `perzon3368.github.io/Cover_Guess` |
| `/api` | `cover-guess.<your-name>.workers.dev` |

   Leave out `https://` and don't add a trailing slash.
3. **General Information → Interactions Endpoint URL:** `https://cover-guess.<your-name>.workers.dev/interactions`, then save.
   Discord tests it straight away. If it saves, the Play button is working.
4. **Installation:**
   - Tick **Guild Install**.
   - Under **Default Install Settings → Guild Install**, set the scopes to `applications.commands` and `bot`, and the permissions to **View Channels** and **Send Messages**.
5. Copy the **Install Link**, open it and add the app to your server.

## Part E – Optional: make the page work in a normal browser too

This lets you check the page outside Discord, at `https://perzon3368.github.io/Cover_Guess/`.

1. On GitHub, open `public/config.js` and click ✏️ to edit it.
2. Set `apiUrl: 'https://cover-guess.<your-name>.workers.dev'` and commit. The page rebuilds by itself in about 1 minute.

## Play
In any channel, or a voice call, open the **App Launcher**, pick **Cover Guess** and press **Launch**.
After your first guess, the daily results message appears in that channel.

---

### Troubleshooting
- **"Could not start: token exchange failed"**: one of the Discord secrets in Part C is wrong.
- **Blank screen in Discord**: check the Root Mapping in Part D. Also check that the GitHub page has been published:
  Actions tab → "Deploy game page" should be green. Settings → Pages → Source should be **GitHub Actions**.
- **No results message**: the bot needs **View Channels** and **Send Messages** in that channel.
- **Fewer than 25 members:** until Discord verifies your app, it only works in servers with fewer than 25 members.
  It's also only visible to you, your app team and **App Testers**.
- **Changing settings** such as the reset timezone or app name: edit `worker/wrangler.toml` on GitHub.
  Cloudflare redeploys automatically on every push.
