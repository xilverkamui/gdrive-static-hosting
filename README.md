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
- **UI login has two modes.** *Password mode* (default) is a single layer: use a long, random password. A wrong password adds a 1 second delay, and a login lasts 30 minutes. *Access mode* (optional) hands the login to Cloudflare Access (email code or Google; stronger) and switches the password off; see [Optional: Cloudflare Access](#optional-cloudflare-access-instead-of-the-password). There is deliberately **no mode with no login at all**.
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
| `ROOTS` | Variable | JSON map of alias → folder ID, e.g. `{"certificates":"1AbC...","archive":"1XyZ..."}`. Use double quotes only, and folder IDs only (the part after `/folders/`, not the full URL). Type "Text" or "JSON" both work |
| `CLIENT_ID` | Variable | OAuth Client ID |
| `CLIENT_SECRET` | **Secret** | OAuth Client secret |
| `REFRESH_TOKEN` | **Secret** | Refresh token from step 1 |
| `UI_PASSWORD` | **Secret** (password mode) | UI login password (long and random) |
| `SESSION_SECRET` | **Secret** (password mode) | A long random string (32+ characters, e.g. `openssl rand -hex 32` or a password manager). The Worker uses it as a private "stamp" to sign the login cookie, so nobody can forge a login. You never type it anywhere. Treat it like a password |
| `MAX_MB` | Variable, optional | Per-file size limit in megabytes, default `25` (decimals allowed, e.g. `0.5`) |
| `ALLOWED_HOSTS` | Variable, optional | Comma-separated domains allowed to embed files. Empty = hotlink protection off |
| `CACHE_TTL_MINUTES` | Variable, optional | Minutes. Path→file cache and `Cache-Control`, default `60` |
| `SESSION_MINUTES` | Variable, optional | Login session length in password mode, default `30` (fixed from the moment you log in) |
| `AUTH_MODE` | Variable, optional | `password` (default) or `access`. Any other value is a configuration error |
| `ACCESS_TEAM_DOMAIN` | Variable, access mode | `<team>.cloudflareaccess.com` (the team name alone also works) |
| `ACCESS_AUD` | Variable, access mode | The Access application's Audience (AUD) tag |
| `DEFAULT_LANG` | Variable, optional | Fallback UI language, `id` (default) or `en` |

Aliases may only contain letters, digits, `-` and `_`, and must not start with `_`. Changing `UI_PASSWORD` or `SESSION_SECRET` signs everyone out.

### 4. Domain

Attach a **Custom Domain** to the Worker, using a dedicated subdomain of a domain managed in Cloudflare (for example `files.yourdomain.com`). Then **disable the `workers.dev` route** so the Worker cannot be reached through another address. For a LinkedIn link that must last for years, a URL on your own domain is much safer than `workers.dev`.

## Optional: Cloudflare Access instead of the password

Password mode needs nothing except this Worker. **Access mode** replaces the password with [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/policies/access/): you log in with a one-time code sent to your email (or a Google/GitHub login), Cloudflare handles retries and keeps logs, and the Worker no longer needs `UI_PASSWORD` or `SESSION_SECRET`.

**This is optional.** Cloudflare may ask you to add a payment method when you create the Zero Trust account, even though the Free plan costs nothing (as far as I know it covers up to 50 users, but I could not verify the current sign-up terms, so check the pricing page). If you do not want to enter a card, stay on password mode.

Public file links are **not** affected: Access only guards `/_ui*`, so links you share (LinkedIn and so on) keep opening without any login. Never protect the whole hostname, or those links stop working.

**Before you start:** attach a Custom Domain to the Worker first (see Setup). The Access application needs a hostname on a domain in your Cloudflare account, and the path rule `_ui*` only makes sense on your own hostname. Using `*.workers.dev` for this is not covered by this guide and was not verified.

**Do not use the one-click "Protect" / "Protect all Workers" Access options in the Workers dashboard.** They protect the whole hostname, and your public file links would then ask for a login. Create the application below instead, limited to the `_ui*` path.

1. In the Cloudflare dashboard open **Zero Trust** (it may be labeled *Cloudflare One*). On first use, create the organization: pick a team name (it becomes `<team>.cloudflareaccess.com`) and choose the **Free** plan.
2. Go to **Access controls → Applications → Create new application**. On the **Self-hosted and private** tab choose **Public DNS** (it protects a hostname and path on a domain in your account). The **Workers** option and the "Add Workers" destination protect a Worker as a whole, which is not what you want here. Then fill in:
   - **Destinations → Public hostnames**: *Subdomain* `files`, *Domain* your domain (for example `yourdomain.com`), *Path* `_ui*`. This covers `/_ui` and everything under it. If the form rejects the wildcard, add two public hostnames: `_ui` and `_ui/*`.
   - **Access policies → Create new policy**: action **Allow**, rule **Emails** set to your own email address. Policies are deny-by-default, so with no policy nobody gets in, not even you.
   - **Authentication → identity providers**: pick **One-time PIN** (a code sent to your email, nothing to set up in Google). Avoid a Google or GitHub login method unless its OAuth client is working: if the client was deleted, login fails with `Error 401: deleted_client`. "Apply instant authentication" is fine when only one provider is selected.
   - **Session Duration** (under additional settings, if shown): how long before Cloudflare asks you to log in again (for example 24 hours).
   - Save the application.
3. Copy the application's **Application Audience (AUD) Tag**: **Access controls → Applications → Configure** on your application, then look under **Basic information** or **Additional settings** (the tab name differs between dashboard versions). The tag does not change unless you delete and recreate the application.
4. Set these Worker variables: `AUTH_MODE` = `access`, `ACCESS_TEAM_DOMAIN` = `<team>.cloudflareaccess.com`, `ACCESS_AUD` = the AUD tag. `UI_PASSWORD` and `SESSION_SECRET` are not used in this mode.
5. Test it. A good order is to test Access first, **before** step 4:
   - Open a public file URL in a private window. It must still open without any login.
   - Open `/_ui/` in a private window. You should land on the Cloudflare Access login page first. With `AUTH_MODE` still `password`, the Worker's own password page comes after it. That proves Access is on the right path.
   - Then do step 4. After that, a single Access login opens the UI.
   - **Log out** in the UI sends you to Cloudflare's logout page.

These steps follow the Cloudflare documentation as of December 2026. Creating the application, the policy and finding the AUD tag were confirmed on a real dashboard; the full login flow with `AUTH_MODE=access` has not been confirmed yet. Menu names change often, so if a label differs, follow the closest one.

**Access sits in front of the Worker.** While the Access application exists, `/_ui*` needs the Access login no matter what `AUTH_MODE` says. `AUTH_MODE=password` does not turn Access off; you would log in twice. To use only the password, delete or disable the Access application.

**Why it stays safe:** in access mode the Worker does not just assume Access is in front of it. It checks the signed token Access attaches (signature, issuer, audience, expiry). If the Access path is mistyped or bypassed, the UI shows "Access denied" instead of opening.

**Troubleshooting**
- "Access denied" after you logged in: check `ACCESS_AUD` and `ACCESS_TEAM_DOMAIN`, and that the application covers `/_ui*` on the same hostname the Worker uses.
- "UI is not configured": `ACCESS_TEAM_DOMAIN` or `ACCESS_AUD` is missing.
- Google error page with `Error 401: deleted_client`: the Google login method behind the application uses an OAuth client that no longer exists. Switch the application to **One-time PIN**, or recreate the client and update the login method.
- To go back to the password: set `AUTH_MODE` to `password` (or delete it) and set `UI_PASSWORD` and `SESSION_SECRET`.

## Troubleshooting: "Server misconfigured"

The page shows only this generic text on purpose. The real reason is written to the Worker log, without any secret or folder ID. To read it, open the Worker in the Cloudflare dashboard, go to **Observability / Logs** (real-time logs), reload the page, and look for a line starting with `config error:`. With wrangler: `npx wrangler tail`. Menu names may differ a little.

Common reasons:

| Log message | Fix |
|---|---|
| `ROOTS is not valid JSON ...` | Use double quotes only, no trailing comma, nothing pasted around it |
| `ROOTS must be a JSON object` | Use `{...}`, not a list or a plain string |
| `Invalid ROOTS alias: ...` | Aliases: letters, digits, `-`, `_`; must start with a letter or digit |
| `Invalid folder id for alias: ...` | Folder ID only, not the full URL, no spaces |
| `AUTH_MODE must be "password" or "access"` | Fix the value or remove the variable |
| `ACCESS_TEAM_DOMAIN must look like ...` | Use `<team>.cloudflareaccess.com` or just the team name |

## Usage

1. Put files in a Drive folder (this works from a phone).
2. Open `https://files.yourdomain.com/_ui/`, log in, browse to the folder, and click **Copy link**.
3. For sensitive files: on the UI home page click **Create** under "Random folder name", create a folder with that name in Drive, put the file inside, then copy the link from the UI.

## Behavior worth knowing

- Opening the bare hostname (`https://files.yourdomain.com/`) redirects to `/_ui/`, which asks for login. Public file links are unaffected, and folder URLs still return the same 404 as any missing path.
- File names are matched by Drive. If two files in one folder have the same name, the **newest** one is served.
- Native Google Docs/Sheets/Slides and Drive shortcuts are not supported. Upload them as PDF or regular files.
- A file replaced in Drive may keep showing the old version until `CACHE_TTL_MINUTES` expires (60 minutes by default). Lowering `CACHE_TTL_MINUTES` makes updates appear sooner but adds Drive API calls.
- File contents are not cached in the Worker. Every download calls the Drive API. That is fine for light use, not for heavy traffic.
- `Range` requests are forwarded, so large PDFs can open progressively in the browser.
- The UI always reads Drive directly (no cache), so new files show up immediately.

## Development

```
npm test
```

Requires Node 20 or newer. Tests use a mocked Google Drive and OAuth, with no network access. See `CLAUDE.md` for contribution rules.
