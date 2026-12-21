// gdrive-static-hosting — Cloudflare Worker
//
// Serves small files from private Google Drive folders at clean URLs:
//   https://files.example.com/<alias>/<path/to/file.pdf>
//
// - Public zone : exact file path -> file. Folder URLs, missing paths, videos and
//                 oversized files all return the same 404 (no directory listing).
// - UI zone     : /_ui/ (password login) to browse folders and copy public URLs.
// - Several Drive folders can be exposed through one Worker (ROOTS variable).
//
// Single file, no dependencies, so it can be pasted into the Cloudflare dashboard.

const DRIVE = 'https://www.googleapis.com/drive/v3/files';
const FOLDER_MIME = 'application/vnd.google-apps.folder';

const DEFAULTS = {
  MAX_MB: 25, // per-file size limit, in megabytes (1 MB = 1024 * 1024 bytes)
  CACHE_TTL_MINUTES: 60, // path -> file id cache and browser Cache-Control, in minutes
  LOGIN_DELAY_MS: 1000, // delay after a wrong password
  SESSION_MINUTES: 30, // password-mode login session length
};

const VIDEO_EXT = new Set([
  'mp4', 'm4v', 'mkv', 'mov', 'avi', 'wmv', 'flv', 'webm', 'mpg', 'mpeg',
  'ts', 'm2ts', 'mts', '3gp', 'ogv', 'vob',
]);

const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'avif']);

const MIME_BY_EXT = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  svg: 'image/svg+xml',
  ico: 'image/x-icon',
  html: 'text/html',
  htm: 'text/html',
  css: 'text/css',
  js: 'text/javascript',
  mjs: 'text/javascript',
  json: 'application/json',
  txt: 'text/plain',
  md: 'text/plain',
  csv: 'text/csv',
  xml: 'application/xml',
  zip: 'application/zip',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

// Sec-Fetch-Dest values that mean "embedded in another page" (not a direct visit).
const EMBED_DESTS = new Set([
  'image', 'script', 'style', 'font', 'audio', 'video', 'track', 'object',
  'embed', 'iframe', 'frame', 'manifest',
]);

class ConfigError extends Error {}

// ---------------------------------------------------------------- config

function loadConfig(env) {
  const num = (v, d) => {
    if (v === undefined || v === null || v === '') return d;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : d;
  };

  // The dashboard's "JSON" variable type hands the Worker an object, "Text" hands it a string.
  // Accept both so the choice of type does not matter.
  let parsed = env.ROOTS;
  if (parsed === undefined || parsed === null || parsed === '') {
    parsed = {};
  } else if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      throw new ConfigError('ROOTS is not valid JSON (check quotes, commas and that nothing else is pasted around it)');
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ConfigError('ROOTS must be a JSON object');
  }
  const roots = {};
  for (const [alias, id] of Object.entries(parsed)) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(alias)) {
      throw new ConfigError(`Invalid ROOTS alias: ${alias}`);
    }
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(id)) {
      throw new ConfigError(`Invalid folder id for alias: ${alias}`);
    }
    roots[alias] = id;
  }

  const allowedHosts = String(env.ALLOWED_HOSTS || '')
    .split(',')
    .map((h) => h.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^\.+/, '').replace(/\/.*$/, ''))
    .filter(Boolean);

  return {
    roots,
    allowedHosts,
    maxBytes: Math.round(num(env.MAX_MB, DEFAULTS.MAX_MB) * 1024 * 1024),
    cacheTtl: Math.round(num(env.CACHE_TTL_MINUTES, DEFAULTS.CACHE_TTL_MINUTES) * 60), // seconds internally
    loginDelayMs: num(env.LOGIN_DELAY_MS, DEFAULTS.LOGIN_DELAY_MS),
    sessionMinutes: num(env.SESSION_MINUTES, DEFAULTS.SESSION_MINUTES),
    defaultLang: env.DEFAULT_LANG === 'en' ? 'en' : 'id',
    ...loadAuthConfig(env),
  };
}

// AUTH_MODE: "password" (default) or "access" (Cloudflare Access). There is deliberately no
// mode that turns authentication off. Unknown values are a config error, not a silent fallback.
function loadAuthConfig(env) {
  const authMode = String(env.AUTH_MODE || 'password').trim().toLowerCase();
  if (authMode !== 'password' && authMode !== 'access') {
    throw new ConfigError('AUTH_MODE must be "password" or "access"');
  }
  let accessTeam = '';
  if (authMode === 'access') {
    let t = String(env.ACCESS_TEAM_DOMAIN || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    if (t) {
      if (!t.includes('.')) t += '.cloudflareaccess.com'; // allow just the team name
      if (!/^[a-z0-9-]+\.cloudflareaccess\.com$/.test(t)) {
        throw new ConfigError('ACCESS_TEAM_DOMAIN must look like <team>.cloudflareaccess.com');
      }
      accessTeam = t;
    }
  }
  return { authMode, accessTeam, accessAud: authMode === 'access' ? String(env.ACCESS_AUD || '').trim() : '' };
}

// ---------------------------------------------------------------- caches

// Cloudflare Cache API in production; in-memory fallback for tests / local runs.
// (The module exports only `default`; tests get fresh state by importing the file anew.)
const memCache = new Map();
let tokenCache = null;

const cacheUrl = (key) => `https://cache.invalid/${encodeURIComponent(key)}`;
const hasCacheApi = () => typeof caches !== 'undefined' && caches.default;

async function cacheGet(key) {
  if (hasCacheApi()) {
    const res = await caches.default.match(new Request(cacheUrl(key)));
    return res ? res.json() : null;
  }
  const hit = memCache.get(key);
  if (hit && hit.exp > Date.now()) return hit.val;
  memCache.delete(key);
  return null;
}

async function cachePut(key, val, ttl) {
  if (ttl <= 0) return;
  if (hasCacheApi()) {
    await caches.default.put(
      new Request(cacheUrl(key)),
      new Response(JSON.stringify(val), { headers: { 'Cache-Control': `max-age=${ttl}` } }),
    );
    return;
  }
  memCache.set(key, { val, exp: Date.now() + ttl * 1000 });
}

// ---------------------------------------------------------------- Drive API

class DriveError extends Error {}

async function accessToken(env, force = false) {
  if (!force && tokenCache && tokenCache.exp > Date.now() + 60_000) return tokenCache.token;
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: env.CLIENT_ID || '',
      client_secret: env.CLIENT_SECRET || '',
      refresh_token: env.REFRESH_TOKEN || '',
      grant_type: 'refresh_token',
    }),
  });
  if (!res.ok) throw new DriveError(`token refresh failed (${res.status})`);
  const json = await res.json();
  tokenCache = { token: json.access_token, exp: Date.now() + (json.expires_in || 3600) * 1000 };
  return tokenCache.token;
}

async function driveFetch(env, url, init = {}) {
  let res;
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await accessToken(env, attempt > 0);
    res = await fetch(url, {
      ...init,
      headers: { ...(init.headers || {}), Authorization: `Bearer ${token}` },
    });
    if (res.status !== 401) break;
  }
  return res;
}

const escQuery = (s) => s.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
const FILE_FIELDS = 'id,name,mimeType,size,modifiedTime';

async function findChild(env, parentId, name) {
  const params = new URLSearchParams({
    q: `'${parentId}' in parents and name = '${escQuery(name)}' and trashed = false`,
    fields: `files(${FILE_FIELDS})`,
    pageSize: '10',
    orderBy: 'modifiedTime desc',
    supportsAllDrives: 'true',
    includeItemsFromAllDrives: 'true',
  });
  const res = await driveFetch(env, `${DRIVE}?${params}`);
  if (!res.ok) throw new DriveError(`list failed (${res.status})`);
  const { files = [] } = await res.json();
  return files[0] || null; // duplicate names: newest wins
}

async function listChildren(env, folderId) {
  const items = [];
  let pageToken = '';
  for (let page = 0; page < 5; page++) {
    const params = new URLSearchParams({
      q: `'${folderId}' in parents and trashed = false`,
      fields: `nextPageToken,files(${FILE_FIELDS})`,
      pageSize: '1000',
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
    });
    if (pageToken) params.set('pageToken', pageToken);
    const res = await driveFetch(env, `${DRIVE}?${params}`);
    if (!res.ok) throw new DriveError(`list failed (${res.status})`);
    const json = await res.json();
    items.push(...(json.files || []));
    pageToken = json.nextPageToken || '';
    if (!pageToken) break;
  }
  items.sort((a, b) => {
    const fa = a.mimeType === FOLDER_MIME ? 0 : 1;
    const fb = b.mimeType === FOLDER_MIME ? 0 : 1;
    return fa - fb || a.name.localeCompare(b.name);
  });
  return items;
}

// Walk `segs` below the root folder of `alias`. Returns a Drive file object, or null.
async function resolvePath(env, cfg, alias, segs, { fresh = false } = {}) {
  const key = `r:${alias}/${segs.join('/')}`;
  if (!fresh) {
    const hit = await cacheGet(key);
    if (hit) return hit;
  }
  let node = { id: cfg.roots[alias], name: alias, mimeType: FOLDER_MIME };
  for (const seg of segs) {
    if (node.mimeType !== FOLDER_MIME) return null;
    node = await findChild(env, node.id, seg);
    if (!node) return null;
  }
  if (!fresh) await cachePut(key, node, cfg.cacheTtl);
  return node;
}

// ---------------------------------------------------------------- helpers

function parsePath(pathname) {
  const raw = pathname.split('/').filter((s) => s !== '');
  if (raw.length > 12) return null;
  const segs = [];
  for (const r of raw) {
    let s;
    try {
      s = decodeURIComponent(r);
    } catch {
      return null;
    }
    if (!s || s === '.' || s === '..' || s.length > 255 || /[/\\\u0000-\u001f]/.test(s)) return null;
    segs.push(s);
  }
  return segs;
}

const extOf = (name) => {
  const i = name.lastIndexOf('.');
  return i > 0 ? name.slice(i + 1).toLowerCase() : '';
};

// Returns null if the file may be served, otherwise a reason code
// (folder | unsupported | video | too_large). The UI maps codes to text via I18N.
function blockReason(node, cfg) {
  const mime = node.mimeType || '';
  if (mime === FOLDER_MIME) return 'folder';
  if (mime.startsWith('application/vnd.google-apps.')) return 'unsupported';
  if (VIDEO_EXT.has(extOf(node.name)) || mime.startsWith('video/')) return 'video';
  if (node.size === undefined) return 'unsupported';
  if (Number(node.size) > cfg.maxBytes) return 'too_large';
  return null;
}

function contentType(node) {
  let type = MIME_BY_EXT[extOf(node.name)];
  if (!type) {
    const m = node.mimeType || '';
    type = m && !m.startsWith('application/vnd.google-apps.') ? m : 'application/octet-stream';
  }
  if (type.startsWith('text/') || type === 'application/json' || type === 'application/xml' || type === 'image/svg+xml') {
    type += '; charset=utf-8';
  }
  return type;
}

function contentDisposition(name) {
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_');
  const utf8 = encodeURIComponent(name).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  return `inline; filename="${ascii}"; filename*=UTF-8''${utf8}`;
}

const notFound = () =>
  new Response('Not found', {
    status: 404,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Robots-Tag': 'noindex, nofollow',
    },
  });

function hotlinkBlocked(request, url, cfg) {
  if (!cfg.allowedHosts.length) return false;
  const dest = request.headers.get('Sec-Fetch-Dest');
  if (!dest || !EMBED_DESTS.has(dest)) return false; // direct visit or non-browser client
  const ref = request.headers.get('Referer');
  if (!ref) return false;
  let host;
  try {
    host = new URL(ref).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (host === url.hostname.toLowerCase()) return false;
  return !cfg.allowedHosts.some((h) => host === h || host.endsWith(`.${h}`));
}

// ---------------------------------------------------------------- public zone

async function servePublic(request, env, cfg, url) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET, HEAD' } });
  }
  const segs = parsePath(url.pathname);
  if (!segs || segs.length < 2) return notFound();
  const [alias, ...rest] = segs;
  if (!Object.hasOwn(cfg.roots, alias)) return notFound();

  if (hotlinkBlocked(request, url, cfg)) {
    return new Response('Forbidden', { status: 403, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  }

  const node = await resolvePath(env, cfg, alias, rest);
  if (!node || blockReason(node, cfg)) return notFound();

  const headers = new Headers({
    'Content-Type': contentType(node),
    'Content-Disposition': contentDisposition(node.name),
    'Cache-Control': `public, max-age=${cfg.cacheTtl}`,
    'X-Content-Type-Options': 'nosniff',
    'X-Robots-Tag': 'noindex, nofollow',
    'Accept-Ranges': 'bytes',
  });

  if (request.method === 'HEAD') {
    headers.set('Content-Length', String(node.size));
    return new Response(null, { status: 200, headers });
  }

  const range = request.headers.get('Range');
  const res = await driveFetch(env, `${DRIVE}/${encodeURIComponent(node.id)}?alt=media&supportsAllDrives=true`, {
    headers: range ? { Range: range } : {},
  });
  if (res.status === 416) {
    return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${node.size}` } });
  }
  if (res.status !== 200 && res.status !== 206) {
    if (res.status === 404) return notFound();
    throw new DriveError(`media failed (${res.status})`);
  }
  if (res.status === 206) {
    const cr = res.headers.get('Content-Range');
    if (cr) headers.set('Content-Range', cr);
  } else {
    headers.set('Content-Length', String(node.size));
  }
  return new Response(res.body, { status: res.status, headers });
}

// ---------------------------------------------------------------- Cloudflare Access (optional)

// When AUTH_MODE=access, Cloudflare Access sits in front of /_ui* and adds a signed JWT in the
// Cf-Access-Jwt-Assertion header. The Worker does not just trust that Access exists: it verifies
// the signature (RS256, keys from the team's certs endpoint), issuer, audience and expiry, so a
// mistyped Access path or a bypassed route fails closed instead of exposing the UI.

const dec = new TextDecoder();

function b64urlToBytes(str) {
  const pad = '='.repeat((4 - (str.length % 4)) % 4);
  const bin = atob(str.replace(/-/g, '+').replace(/_/g, '/') + pad);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

let jwksCache = null; // { team, keys: Map<kid, CryptoKey>, fetched }

async function loadJwks(team, force) {
  const now = Date.now();
  const same = jwksCache && jwksCache.team === team;
  if (same && !force && now - jwksCache.fetched < 3_600_000) return jwksCache; // fresh for 1 hour
  if (same && force && now - jwksCache.fetched < 60_000) return jwksCache; // throttle forced refetches

  const res = await fetch(`https://${team}/cdn-cgi/access/certs`);
  if (!res.ok) throw new Error(`access certs fetch failed (${res.status})`);
  const { keys = [] } = await res.json();
  const map = new Map();
  for (const jwk of keys) {
    if (jwk.kty !== 'RSA' || typeof jwk.kid !== 'string') continue;
    try {
      map.set(
        jwk.kid,
        await crypto.subtle.importKey(
          'jwk',
          { kty: 'RSA', n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
          { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
          false,
          ['verify'],
        ),
      );
    } catch {
      /* skip unusable key */
    }
  }
  jwksCache = { team, keys: map, fetched: now };
  return jwksCache;
}

async function hasValidAccessToken(request, cfg) {
  const token = request.headers.get('Cf-Access-Jwt-Assertion');
  if (!token || token.length > 8192) return false;
  const parts = token.split('.');
  if (parts.length !== 3) return false;

  let header, payload, signature;
  try {
    header = JSON.parse(dec.decode(b64urlToBytes(parts[0])));
    payload = JSON.parse(dec.decode(b64urlToBytes(parts[1])));
    signature = b64urlToBytes(parts[2]);
  } catch {
    return false;
  }
  if (!header || typeof header !== 'object' || header.alg !== 'RS256' || typeof header.kid !== 'string') return false;
  if (!payload || typeof payload !== 'object') return false;

  let jwks = await loadJwks(cfg.accessTeam, false);
  let key = jwks.keys.get(header.kid);
  if (!key) {
    jwks = await loadJwks(cfg.accessTeam, true); // maybe the keys rotated
    key = jwks.keys.get(header.kid);
  }
  if (!key) return false;

  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, signature, enc.encode(`${parts[0]}.${parts[1]}`));
  if (!ok) return false;

  const now = Date.now() / 1000;
  if (typeof payload.exp !== 'number' || payload.exp <= now) return false;
  if (typeof payload.nbf === 'number' && payload.nbf > now + 30) return false;
  if (payload.iss !== `https://${cfg.accessTeam}`) return false;
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  return aud.includes(cfg.accessAud);
}

// ---------------------------------------------------------------- sessions

const enc = new TextEncoder();

async function hmacHex(secret, message) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(message)));
  return Array.from(sig, (b) => b.toString(16).padStart(2, '0')).join('');
}

function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Session token = "<expiry>.<hmac>". The password is part of the signed message,
// so changing UI_PASSWORD (or SESSION_SECRET) logs everyone out.
const sessionSig = (env, exp) => hmacHex(env.SESSION_SECRET, `session:${exp}:${env.UI_PASSWORD}`);

async function makeSession(env, minutes) {
  const exp = Math.floor(Date.now() / 1000) + Math.floor(minutes * 60);
  return `${exp}.${await sessionSig(env, exp)}`;
}

async function hasValidSession(request, env) {
  const cookie = request.headers.get('Cookie') || '';
  const m = cookie.match(/(?:^|;\s*)sid=([^;]+)/);
  if (!m) return false;
  const [expStr, sig] = m[1].split('.');
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || !sig || exp < Date.now() / 1000) return false;
  return safeEqual(sig, await sessionSig(env, exp));
}

async function passwordOk(env, given) {
  const a = await hmacHex(env.SESSION_SECRET, `pw:${given}`);
  const b = await hmacHex(env.SESSION_SECRET, `pw:${env.UI_PASSWORD}`);
  return safeEqual(a, b);
}

const sessionCookie = (value, maxAge) =>
  `sid=${value}; Path=/_ui; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;

// ---------------------------------------------------------------- UI rendering

// Every UI string lives here, in both languages. Add a key to BOTH when adding text.
const I18N = {
  id: {
    home: 'Beranda',
    login: 'Masuk',
    password: 'Password',
    wrong_password: 'Password salah.',
    logout: 'Keluar',
    copied: 'Tersalin',
    not_configured: 'UI belum dikonfigurasi',
    not_configured_hint: 'Set UI_PASSWORD dan SESSION_SECRET di Worker.',
    access_not_configured_hint: 'Set ACCESS_TEAM_DOMAIN dan ACCESS_AUD di Worker.',
    access_denied: 'Akses ditolak',
    access_denied_hint: 'Token Cloudflare Access tidak ada atau tidak valid. Pastikan path /_ui* dilindungi Access, dan periksa ACCESS_TEAM_DOMAIN serta ACCESS_AUD.',
    no_roots: 'Belum ada root. Isi variabel ROOTS di Worker.',
    random_title: 'Nama folder acak',
    random_hint: 'Pakai sebagai nama folder di Drive untuk file yang URL-nya tidak boleh mudah ditebak.',
    random_placeholder: 'klik Buat',
    create: 'Buat',
    copy: 'Salin',
    copy_link: 'Salin link',
    filter: 'Filter nama…',
    col_name: 'Nama',
    col_size: 'Ukuran',
    col_modified: 'Diubah',
    empty_folder: 'Folder kosong.',
    reason_video: 'video',
    reason_too_large: 'terlalu besar',
    reason_unsupported: 'tidak didukung',
    folder_not_found: 'Folder tidak ditemukan',
    not_found: 'Tidak ditemukan',
    back: 'Kembali',
  },
  en: {
    home: 'Home',
    login: 'Log in',
    password: 'Password',
    wrong_password: 'Wrong password.',
    logout: 'Log out',
    copied: 'Copied',
    not_configured: 'UI is not configured',
    not_configured_hint: 'Set UI_PASSWORD and SESSION_SECRET on the Worker.',
    access_not_configured_hint: 'Set ACCESS_TEAM_DOMAIN and ACCESS_AUD on the Worker.',
    access_denied: 'Access denied',
    access_denied_hint: 'The Cloudflare Access token is missing or invalid. Make sure /_ui* is protected by Access, and check ACCESS_TEAM_DOMAIN and ACCESS_AUD.',
    no_roots: 'No roots yet. Set the ROOTS variable on the Worker.',
    random_title: 'Random folder name',
    random_hint: 'Use it as a folder name in Drive for files whose URL must not be easy to guess.',
    random_placeholder: 'click Create',
    create: 'Create',
    copy: 'Copy',
    copy_link: 'Copy link',
    filter: 'Filter by name…',
    col_name: 'Name',
    col_size: 'Size',
    col_modified: 'Modified',
    empty_folder: 'Folder is empty.',
    reason_video: 'video',
    reason_too_large: 'too large',
    reason_unsupported: 'unsupported',
    folder_not_found: 'Folder not found',
    not_found: 'Not found',
    back: 'Back',
  },
};

// Language order of precedence: lang cookie > Accept-Language > DEFAULT_LANG (id).
function pickLang(request, cfg) {
  const m = (request.headers.get('Cookie') || '').match(/(?:^|;\s*)lang=([a-z]{2})(?:;|$)/);
  if (m && Object.hasOwn(I18N, m[1])) return m[1];
  for (const part of (request.headers.get('Accept-Language') || '').split(',')) {
    const tag = part.trim().split(';')[0].toLowerCase().split('-')[0];
    if (Object.hasOwn(I18N, tag)) return tag;
  }
  return cfg.defaultLang;
}

const langCookie = (lang) => `lang=${lang}; Path=/_ui; Secure; SameSite=Lax; Max-Age=31536000`;

function langSwitcher(lang) {
  const items = Object.keys(I18N).map((l) =>
    l === lang ? `<b>${l.toUpperCase()}</b>` : `<a href="?lang=${l}">${l.toUpperCase()}</a>`,
  );
  return `<div class="lang">${items.join(' · ')}</div>`;
}

const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function makeNonce() {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return btoa(String.fromCharCode(...b)).replace(/[^A-Za-z0-9]/g, '');
}

const CSS = `
:root{color-scheme:light dark;--bg:#fff;--fg:#1d2430;--mut:#6b7686;--line:#e3e7ee;--acc:#2f6fed;--card:#f6f8fb}
@media(prefers-color-scheme:dark){:root{--bg:#12161c;--fg:#e6eaf0;--mut:#8f9aab;--line:#262d38;--acc:#6aa0ff;--card:#1a2029}}
*{box-sizing:border-box}body{margin:0;font:15px/1.5 system-ui,sans-serif;background:var(--bg);color:var(--fg)}
main{max-width:860px;margin:0 auto;padding:20px 16px 60px}
h1{font-size:20px;margin:0 0 12px}a{color:var(--acc);text-decoration:none}a:hover{text-decoration:underline}
.bar{display:flex;justify-content:space-between;align-items:center;gap:12px;margin-bottom:14px}
.crumbs{color:var(--mut);word-break:break-all}
input,button{font:inherit;color:inherit;background:var(--card);border:1px solid var(--line);border-radius:8px;padding:7px 10px}
button{cursor:pointer}button:hover{border-color:var(--acc)}
table{width:100%;border-collapse:collapse;margin-top:10px}td,th{padding:8px 6px;border-bottom:1px solid var(--line);text-align:left;vertical-align:middle}
th{color:var(--mut);font-weight:500;font-size:13px}.num{white-space:nowrap;color:var(--mut);font-size:13px}
.name{word-break:break-all}.th{width:36px;height:36px;object-fit:cover;border-radius:6px;vertical-align:middle;margin-right:8px}
.badge{font-size:12px;color:var(--mut);border:1px solid var(--line);border-radius:6px;padding:1px 6px}
.cards{display:grid;gap:10px;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));margin:12px 0 24px}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:14px}
.gen{display:flex;gap:8px;flex-wrap:wrap;margin-top:8px}.gen input{flex:1;min-width:180px;font-family:ui-monospace,monospace}
form.inline{display:inline}.login{max-width:360px;margin:12vh auto}.err{color:#d33}
.lang{text-align:right;font-size:13px;color:var(--mut);margin-bottom:8px}.lang b{color:var(--fg)}
`;

const SCRIPT = `
document.addEventListener('click',async e=>{
  const b=e.target.closest('[data-copy]');if(!b)return;
  const text=b.getAttribute('data-copy');if(!text)return;
  try{await navigator.clipboard.writeText(text)}catch{
    const t=document.createElement('textarea');t.value=text;document.body.appendChild(t);t.select();
    try{document.execCommand('copy')}catch{}t.remove()}
  const old=b.textContent;b.textContent=document.documentElement.dataset.copied||'OK';setTimeout(()=>{b.textContent=old},1200)});
const f=document.getElementById('filter');
if(f)f.addEventListener('input',()=>{const q=f.value.toLowerCase();
  document.querySelectorAll('tbody tr').forEach(r=>{r.hidden=!r.dataset.name.includes(q)})});
const g=document.getElementById('gen');
if(g)g.addEventListener('click',()=>{
  const A='abcdefghijkmnpqrstuvwxyz23456789',b=new Uint8Array(12);crypto.getRandomValues(b);
  const s=Array.from(b,x=>A[x&31]).join('');
  document.getElementById('genout').value=s;document.getElementById('gencopy').setAttribute('data-copy',s)});
`;

function renderPage(status, title, body, nonce, lang, extraHeaders = {}) {
  const html = `<!doctype html><html lang="${lang}" data-copied="${esc(I18N[lang].copied)}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow">
<title>${esc(title)}</title><style nonce="${nonce}">${CSS}</style></head><body><main>${langSwitcher(lang)}${body}</main>
<script nonce="${nonce}">${SCRIPT}</script></body></html>`;
  return new Response(html, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Robots-Tag': 'noindex, nofollow',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'same-origin',
      'Content-Security-Policy':
        `default-src 'none'; img-src 'self'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; ` +
        `form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
      ...extraHeaders,
    },
  });
}

const fmtSize = (n) => {
  if (n === undefined) return '';
  n = Number(n);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
};

const fmtDate = (iso) => (iso ? iso.slice(0, 10) : '');

const encPath = (parts) => parts.map(encodeURIComponent).join('/');

function loginPage(nonce, lang, error) {
  const T = I18N[lang];
  return renderPage(
    error ? 401 : 200,
    T.login,
    `<div class="login"><h1>${esc(T.login)}</h1>
<form method="post" action="/_ui/login">
<p><input type="password" name="password" placeholder="${esc(T.password)}" autocomplete="current-password" autofocus required style="width:100%"></p>
${error ? `<p class="err">${esc(T.wrong_password)}</p>` : ''}
<p><button type="submit">${esc(T.login)}</button></p></form></div>`,
    nonce,
    lang,
  );
}

const logoutForm = (T) =>
  `<form class="inline" method="post" action="/_ui/logout"><button type="submit">${esc(T.logout)}</button></form>`;

function homePage(cfg, nonce, lang) {
  const T = I18N[lang];
  const aliases = Object.keys(cfg.roots);
  const cards = aliases.length
    ? aliases.map((a) => `<a class="card" href="/_ui/browse/${encodeURIComponent(a)}">📁 ${esc(a)}</a>`).join('')
    : `<p>${esc(T.no_roots)}</p>`;
  return renderPage(
    200,
    'Files',
    `<div class="bar"><h1>Files</h1>${logoutForm(T)}</div>
<div class="cards">${cards}</div>
<h1>${esc(T.random_title)}</h1>
<p class="crumbs">${esc(T.random_hint)}</p>
<div class="gen"><input id="genout" readonly placeholder="${esc(T.random_placeholder)}"><button id="gen" type="button">${esc(T.create)}</button>
<button id="gencopy" type="button" data-copy="">${esc(T.copy)}</button></div>`,
    nonce,
    lang,
  );
}

function browsePage(url, cfg, alias, rest, items, nonce, lang) {
  const T = I18N[lang];
  const crumbs = [`<a href="/_ui/">${esc(T.home)}</a>`];
  [alias, ...rest].forEach((part, i) => {
    const href = `/_ui/browse/${encPath([alias, ...rest].slice(0, i + 1))}`;
    crumbs.push(`<a href="${esc(href)}">${esc(part)}</a>`);
  });

  const rows = items
    .map((it) => {
      const isFolder = it.mimeType === FOLDER_MIME;
      if (isFolder) {
        const href = `/_ui/browse/${encPath([alias, ...rest, it.name])}`;
        return `<tr data-name="${esc(it.name.toLowerCase())}"><td class="name">📁 <a href="${esc(href)}">${esc(it.name)}</a></td>
<td class="num"></td><td class="num">${esc(fmtDate(it.modifiedTime))}</td><td></td></tr>`;
      }
      const reason = blockReason(it, cfg);
      const publicUrl = `${url.origin}/${encPath([alias, ...rest, it.name])}`;
      const thumb =
        !reason && IMAGE_EXT.has(extOf(it.name))
          ? `<img class="th" loading="lazy" alt="" src="${esc(publicUrl)}">`
          : '📄 ';
      const link = reason
        ? `${esc(it.name)}`
        : `<a href="${esc(publicUrl)}" target="_blank" rel="noopener">${esc(it.name)}</a>`;
      const action = reason
        ? `<span class="badge">${esc(T[`reason_${reason}`])}</span>`
        : `<button type="button" data-copy="${esc(publicUrl)}">${esc(T.copy_link)}</button>`;
      return `<tr data-name="${esc(it.name.toLowerCase())}"><td class="name">${thumb}${link}</td>
<td class="num">${esc(fmtSize(it.size))}</td><td class="num">${esc(fmtDate(it.modifiedTime))}</td><td>${action}</td></tr>`;
    })
    .join('');

  return renderPage(
    200,
    `${alias}${rest.length ? '/' + rest.join('/') : ''}`,
    `<div class="bar"><div class="crumbs">${crumbs.join(' / ')}</div>${logoutForm(T)}</div>
<input id="filter" placeholder="${esc(T.filter)}" style="width:100%">
<table><thead><tr><th>${esc(T.col_name)}</th><th>${esc(T.col_size)}</th><th>${esc(T.col_modified)}</th><th></th></tr></thead>
<tbody>${rows || `<tr><td colspan="4">${esc(T.empty_folder)}</td></tr>`}</tbody></table>`,
    nonce,
    lang,
  );
}

// ---------------------------------------------------------------- UI zone

const redirect = (location, headers = {}) => new Response(null, { status: 302, headers: { Location: location, ...headers } });

async function handleUI(request, env, cfg, url) {
  const nonce = makeNonce();
  const lang = pickLang(request, cfg);
  const T = I18N[lang];

  // Language switch: /_ui/...?lang=en stores a cookie and redirects to the same path.
  const wanted = url.searchParams.get('lang');
  if (wanted && Object.hasOwn(I18N, wanted) && (request.method === 'GET' || request.method === 'HEAD')) {
    const remaining = new URLSearchParams(url.searchParams);
    remaining.delete('lang');
    const qs = remaining.toString();
    return redirect(url.pathname + (qs ? `?${qs}` : ''), { 'Set-Cookie': langCookie(wanted) });
  }

  const accessMode = cfg.authMode === 'access';
  const unconfigured = (hint) =>
    renderPage(503, T.not_configured, `<h1>${esc(T.not_configured)}</h1><p>${esc(hint)}</p>`, nonce, lang);

  if (accessMode) {
    if (!cfg.accessTeam || !cfg.accessAud) return unconfigured(T.access_not_configured_hint);
  } else if (!env.UI_PASSWORD || !env.SESSION_SECRET) {
    return unconfigured(T.not_configured_hint);
  }
  const path = url.pathname.replace(/\/+$/, '') || '/';

  if (accessMode) {
    // Password login is off. Cloudflare Access does the login; we only verify its token.
    if (path === '/_ui/login') return redirect('/_ui/');
    if (!(await hasValidAccessToken(request, cfg))) {
      return renderPage(
        403,
        T.access_denied,
        `<h1>${esc(T.access_denied)}</h1><p>${esc(T.access_denied_hint)}</p>`,
        nonce,
        lang,
      );
    }
  } else {
    if (path === '/_ui/login') {
      if (request.method === 'POST') {
        let given = '';
        try {
          given = String((await request.formData()).get('password') || '');
        } catch {
          /* treated as wrong password */
        }
        if (await passwordOk(env, given)) {
          const token = await makeSession(env, cfg.sessionMinutes);
          return redirect('/_ui/', { 'Set-Cookie': sessionCookie(token, Math.floor(cfg.sessionMinutes * 60)) });
        }
        if (cfg.loginDelayMs > 0) await new Promise((r) => setTimeout(r, cfg.loginDelayMs));
        return loginPage(nonce, lang, true);
      }
      return loginPage(nonce, lang, false);
    }

    if (!(await hasValidSession(request, env))) {
      return request.method === 'GET' || request.method === 'HEAD'
        ? redirect('/_ui/login')
        : new Response('Forbidden', { status: 403 });
    }
  }

  if (path === '/_ui/logout') {
    if (request.method !== 'POST') return redirect('/_ui/');
    return accessMode
      ? redirect('/cdn-cgi/access/logout')
      : redirect('/_ui/login', { 'Set-Cookie': sessionCookie('', 0) });
  }

  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET, HEAD' } });
  }

  if (path === '/_ui') return homePage(cfg, nonce, lang);

  const notFoundPage = (title) =>
    renderPage(404, title, `<h1>${esc(title)}</h1><p><a href="/_ui/">${esc(T.back)}</a></p>`, nonce, lang);

  if (path.startsWith('/_ui/browse/')) {
    const segs = parsePath(path.slice('/_ui/browse'.length));
    if (segs && segs.length && Object.hasOwn(cfg.roots, segs[0])) {
      const [alias, ...rest] = segs;
      const folder = await resolvePath(env, cfg, alias, rest, { fresh: true });
      if (folder && folder.mimeType === FOLDER_MIME) {
        const items = await listChildren(env, folder.id);
        return browsePage(url, cfg, alias, rest, items, nonce, lang);
      }
    }
    return notFoundPage(T.folder_not_found);
  }

  return notFoundPage(T.not_found);
}

// ---------------------------------------------------------------- entry point

export default {
  async fetch(request, env) {
    try {
      const cfg = loadConfig(env);
      const url = new URL(request.url);
      if (url.pathname === '/robots.txt') {
        return new Response('User-agent: *\nDisallow: /\n', { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
      }
      // The bare hostname has no content of its own: send the owner to the UI (which is login-protected).
      if (url.pathname === '/' && (request.method === 'GET' || request.method === 'HEAD')) {
        return new Response(null, { status: 302, headers: { Location: '/_ui/', 'Cache-Control': 'no-store' } });
      }
      if (url.pathname === '/_ui' || url.pathname.startsWith('/_ui/')) {
        return await handleUI(request, env, cfg, url);
      }
      return await servePublic(request, env, cfg, url);
    } catch (err) {
      if (err instanceof ConfigError) {
        console.error(`config error: ${err.message}`);
        return new Response('Server misconfigured', { status: 500 });
      }
      console.error(`upstream error: ${err && err.message}`);
      return new Response('Upstream error', { status: 502 });
    }
  },
};
