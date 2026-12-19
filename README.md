# gdrive-static-hosting

A small Cloudflare Worker that serves **small files** from Google Drive folders that stay **private**, through clean and stable URLs. Built for things like course certificates (linked from LinkedIn), a CV, and an archive of stickers/emoji.

```
https://files.yourdomain.com/certificates/dale-carnegie.pdf
https://files.yourdomain.com/archive/k7x2m9abcd34/cv.pdf
```

- Not video hosting. Videos are blocked.
- One Worker can serve several Drive folders (the `ROOTS` variable).
- A password-protected UI lets you browse folders and copy URLs.
- No dependencies, a single `worker.js` file.

> **Status:** tested against a mocked Google Drive (`npm test`). Not yet tested with real Google and Cloudflare accounts. The real test happens during the setup below.

## How it works

| Zone | URL | Access |
|---|---|---|
| Public files | `/<alias>/<path/to/file>` | Open if the path is exact. Folder URLs, missing paths, videos and oversized files all return the **same 404**. There is no directory listing. |
| UI | `/_ui/` | Password login. Shows every folder (including random-named ones), a **Copy link** button, and a random folder name generator. |
| Robots | `/robots.txt` | `Disallow: /` |

`<alias>` is a short name for one Drive folder, defined in the `ROOTS` variable. Aliases map to **folder IDs**, so you can rename or move a root folder in Drive without breaking URLs you already use.

The UI is available in **Indonesian and English**. It follows the browser's `Accept-Language`; the `ID | EN` switch at the top of every page overrides it and is remembered in a cookie. `DEFAULT_LANG` sets the fallback when the browser says nothing useful (default `id`).

## Security model (please read)

- **The URL is the key.** Anyone who knows a file's URL can open it. For sensitive files (a CV, for example) put them in a **randomly named folder**, generated in the UI (12 characters, about 60 bits). To revoke access, rename that folder in Drive and the old URL stops working immediately.
- Files at ordinary paths (`/certificates/name.pdf`) can be guessed. That is a deliberate trade-off for files that are fine to be public.
- `noindex` and `robots.txt` only ask search engines not to index files. They are not protection.
- The **UI password** is a single layer. Use a long, random password. A wrong password adds a 1 second delay. For an extra layer, put Cloudflare Access in front of `/_ui/*`.
- **Hotlink protection** (optional, off by default): set `ALLOWED_HOSTS` and images/scripts/CSS *embedded* from other sites are refused (403). Direct visits (clicking a link on LinkedIn, opening in a browser) are **never blocked**. This is a deterrent, not security: non-browser clients can fake the headers.
- HTML and SVG are served as-is (they can run scripts). That is fine as long as only you fill the folders. **Use a dedicated subdomain** (for example `files.`) so it does not share cookies with your main site.
- One Worker and one Google account serve every root. Do not mix personal archives with work files.

## Setup

### 1. Google Drive access (one time)

The Worker reads Drive with an OAuth refresh token (scope `drive.readonly`, read-only).

1. In the [Google Cloud Console](https://console.cloud.google.com/) pick a project (an existing one is fine) and enable the **Google Drive API**.
2. **OAuth consent screen**: set the publishing status to **In production**. If it stays on *Testing*, the refresh token expires after 7 days. An unverified app shows a warning when you grant access; that is normal for personal use.
3. **Credentials → Create credentials → OAuth client ID**, type *Web application*, and add this Authorized redirect URI: `https://developers.google.com/oauthplayground`. Note the **Client ID** and **Client secret**. (An OAuth client you already use for something else can be reused; just add that redirect URI.)
4. Open the [OAuth Playground](https://developers.google.com/oauthplayground), click the gear icon, tick **Use your own OAuth credentials**, and enter the Client ID and secret.
5. In *Step 1* enter the scope `https://www.googleapis.com/auth/drive.readonly`, click **Authorize APIs**, and sign in with the Google account that has access to your folders.
6. In *Step 2* click **Exchange authorization code for tokens** and copy the **Refresh token**.

Google's menu names may change. What matters: the `drive.readonly` scope and a long-lived refresh token.

Make sure that account can read every folder you plan to use (share the folder with it if needed). A folder ID is in its Drive URL: `https://drive.google.com/drive/folders/<FOLDER_ID>`.

### 2. Deploy the Worker

**Easiest (Cloudflare dashboard):** Workers & Pages → Create → Worker → open the editor, paste the contents of `worker.js`, Deploy.

**Or with wrangler:** `npm i -g wrangler`, then `wrangler deploy`. Keep non-secret variables in `wrangler.toml` (see the commented example in that file) so a deploy does not overwrite them. Set secrets with `wrangler secret put NAME`.

### 3. Worker variables

| Name | Type | Value |
|---|---|---|
| `ROOTS` | Variable | JSON map of alias → folder ID, e.g. `{"certificates":"1AbC...","archive":"1XyZ..."}` |
| `CLIENT_ID` | Variable | OAuth Client ID |
| `CLIENT_SECRET` | **Secret** | OAuth Client secret |
| `REFRESH_TOKEN` | **Secret** | Refresh token from step 1 |
| `UI_PASSWORD` | **Secret** | UI login password (long and random) |
| `SESSION_SECRET` | **Secret** | A long random string (32+ characters, e.g. `openssl rand -hex 32` or a password manager). The Worker uses it as a private "stamp" to sign the login cookie, so nobody can forge a login. You never type it anywhere. Treat it like a password |
| `MAX_BYTES` | Variable, optional | Per-file size limit, default `26214400` (25 MB) |
| `ALLOWED_HOSTS` | Variable, optional | Comma-separated domains allowed to embed files. Empty = hotlink protection off |
| `CACHE_TTL` | Variable, optional | Seconds. Path→file cache and `Cache-Control`, default `3600` |
| `SESSION_DAYS` | Variable, optional | Login session length, default `7` |
| `DEFAULT_LANG` | Variable, optional | Fallback UI language, `id` (default) or `en` |

Aliases may only contain letters, digits, `-` and `_`, and must not start with `_`. Changing `UI_PASSWORD` or `SESSION_SECRET` signs everyone out.

### 4. Domain

Attach a **Custom Domain** to the Worker, using a dedicated subdomain of a domain managed in Cloudflare (for example `files.yourdomain.com`). Then **disable the `workers.dev` route** so the Worker cannot be reached through another address. For a LinkedIn link that must last for years, a URL on your own domain is much safer than `workers.dev`.

## Usage

1. Put files in a Drive folder (this works from a phone).
2. Open `https://files.yourdomain.com/_ui/`, log in, browse to the folder, and click **Copy link**.
3. For sensitive files: on the UI home page click **Create** under "Random folder name", create a folder with that name in Drive, put the file inside, then copy the link from the UI.

## Behavior worth knowing

- File names are matched by Drive. If two files in one folder have the same name, the **newest** one is served.
- Native Google Docs/Sheets/Slides and Drive shortcuts are not supported. Upload them as PDF or regular files.
- A file replaced in Drive may keep showing the old version until `CACHE_TTL` expires (1 hour by default). Lowering `CACHE_TTL` makes updates appear sooner but adds Drive API calls.
- File contents are not cached in the Worker. Every download calls the Drive API. That is fine for light use, not for heavy traffic.
- `Range` requests are forwarded, so large PDFs can open progressively in the browser.
- The UI always reads Drive directly (no cache), so new files show up immediately.

## Development

```
npm test
```

Requires Node 20 or newer. Tests use a mocked Google Drive and OAuth, with no network access. See `CLAUDE.md` for contribution rules.
