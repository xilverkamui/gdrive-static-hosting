import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

// The Worker keeps module-level caches. Importing it with a unique query string gives each
// test a fresh module instance (and lets the Worker export only `default`).
let worker;
let importCounter = 0;

// ------------------------------------------------------------------ mock Google

const FOLDER = 'application/vnd.google-apps.folder';

// id -> { name, parent, mimeType, content? , size? }
function buildWorld() {
  const w = {};
  const add = (id, name, parent, mimeType, content) => {
    w[id] = { id, name, parent, mimeType };
    if (content !== undefined) {
      w[id].content = content;
      w[id].size = String(Buffer.byteLength(content));
    }
  };
  add('ROOT1', 'root1', null, FOLDER);
  add('ROOT2', 'root2', null, FOLDER);
  add('f-cert', 'sertifikat', 'ROOT1', FOLDER);
  add('f-rand', 'k7x2m9abcd34', 'ROOT1', FOLDER);
  add('f-empty', 'kosong', 'ROOT1', FOLDER);
  add('pdf1', 'dale carnegie.pdf', 'f-cert', 'application/pdf', '%PDF-1.4 hello world');
  add('cv1', 'cv.pdf', 'f-rand', 'application/pdf', '%PDF-1.4 my cv');
  add('img1', 'senang.png', 'ROOT2', 'image/png', 'PNGDATA');
  add('apos1', "o'neil.txt", 'ROOT2', 'text/plain', 'quote test');
  add('xss1', '<script>alert(1)</script>.txt', 'ROOT2', 'text/plain', 'x');
  add('uni1', 'sertifikat é.txt', 'ROOT2', 'text/plain', 'unicode');
  add('vid1', 'film.mp4', 'ROOT1', 'video/mp4', 'FAKEVIDEO');
  add('vid2', 'clip.bin', 'ROOT1', 'video/mp4', 'FAKEVIDEO'); // video by mime only
  add('big1', 'besar.pdf', 'ROOT1', 'application/pdf', 'x'.repeat(200));
  add('gdoc1', 'dokumen', 'ROOT1', 'application/vnd.google-apps.document');
  add('dup-old', 'dup.txt', 'ROOT1', 'text/plain', 'old');
  add('dup-new', 'dup.txt', 'ROOT1', 'text/plain', 'new');
  w['dup-old'].modifiedTime = '2026-01-01T00:00:00Z';
  w['dup-new'].modifiedTime = '2026-06-01T00:00:00Z';
  return w;
}

let world;
let calls;

function installMockFetch() {
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.hostname === 'oauth2.googleapis.com') {
      calls.token++;
      const body = new URLSearchParams(init.body);
      if (body.get('refresh_token') !== 'rt') return new Response('{}', { status: 400 });
      return Response.json({ access_token: 'tok', expires_in: 3600 });
    }
    assert.equal(url.hostname, 'www.googleapis.com');
    const auth = new Headers(init.headers).get('Authorization');
    if (auth !== 'Bearer tok') return new Response('unauthorized', { status: 401 });

    if (url.pathname === '/drive/v3/files') {
      calls.list++;
      const q = url.searchParams.get('q');
      const parent = q.match(/^'([^']+)' in parents/)[1];
      const nameMatch = q.match(/name = '((?:[^'\\]|\\.)*)'/);
      const name = nameMatch ? nameMatch[1].replace(/\\(.)/g, '$1') : null;
      const files = Object.values(world)
        .filter((f) => f.parent === parent && (name === null || f.name === name))
        .sort((a, b) => (b.modifiedTime || '').localeCompare(a.modifiedTime || ''))
        .map(({ id, name, mimeType, size, modifiedTime }) => ({ id, name, mimeType, size, modifiedTime }));
      return Response.json({ files });
    }

    const m = url.pathname.match(/^\/drive\/v3\/files\/([^/]+)$/);
    if (m && url.searchParams.get('alt') === 'media') {
      calls.media++;
      const f = world[m[1]];
      if (!f || f.content === undefined) return new Response('nf', { status: 404 });
      const buf = Buffer.from(f.content);
      const range = new Headers(init.headers).get('Range');
      if (range) {
        const [, s, e] = range.match(/bytes=(\d+)-(\d*)/);
        const start = Number(s);
        if (start >= buf.length) return new Response(null, { status: 416 });
        const end = e ? Math.min(Number(e), buf.length - 1) : buf.length - 1;
        return new Response(buf.subarray(start, end + 1), {
          status: 206,
          headers: { 'Content-Range': `bytes ${start}-${end}/${buf.length}` },
        });
      }
      return new Response(buf, { status: 200 });
    }
    return new Response('?', { status: 500 });
  };
}

const baseEnv = (over = {}) => ({
  ROOTS: JSON.stringify({ arsip: 'ROOT1', stiker: 'ROOT2' }),
  CLIENT_ID: 'cid',
  CLIENT_SECRET: 'cs',
  REFRESH_TOKEN: 'rt',
  MAX_BYTES: '100',
  LOGIN_DELAY_MS: '0',
  UI_PASSWORD: 'correct horse',
  SESSION_SECRET: 'sekret',
  ...over,
});

const get = (path, env = baseEnv(), headers = {}, method = 'GET') =>
  worker.fetch(new Request(`https://files.example.com${path}`, { method, headers }), env);

async function login(env = baseEnv()) {
  const res = await worker.fetch(
    new Request('https://files.example.com/_ui/login', {
      method: 'POST',
      body: new URLSearchParams({ password: env.UI_PASSWORD }),
    }),
    env,
  );
  const cookie = (res.headers.get('set-cookie') || '').split(';')[0];
  return { res, cookie };
}

beforeEach(async () => {
  worker = (await import(`../worker.js?fresh=${importCounter++}`)).default;
  world = buildWorld();
  calls = { token: 0, list: 0, media: 0 };
  installMockFetch();
});

// ------------------------------------------------------------------ public zone

test('serves a file with correct headers', async () => {
  const res = await get('/arsip/sertifikat/dale%20carnegie.pdf');
  assert.equal(res.status, 200);
  assert.equal(await res.text(), '%PDF-1.4 hello world');
  assert.equal(res.headers.get('content-type'), 'application/pdf');
  assert.equal(res.headers.get('content-length'), '20');
  assert.match(res.headers.get('content-disposition'), /^inline; filename="dale carnegie.pdf"/);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.match(res.headers.get('x-robots-tag'), /noindex/);
  assert.match(res.headers.get('cache-control'), /max-age=3600/);
});

test('second alias maps to a different root folder', async () => {
  const res = await get('/stiker/senang.png');
  assert.equal(res.status, 200);
  assert.equal(await res.text(), 'PNGDATA');
  assert.equal(res.headers.get('content-type'), 'image/png');
});

test('folder URL, missing path and unknown alias all return the same 404', async () => {
  const bodies = [];
  for (const p of ['/arsip/sertifikat', '/arsip/sertifikat/', '/arsip/nope.pdf', '/unknown/x.pdf', '/', '/arsip']) {
    const res = await get(p);
    assert.equal(res.status, 404, p);
    bodies.push(await res.text());
  }
  assert.equal(new Set(bodies).size, 1);
});

test('random folder path works only with the exact path', async () => {
  assert.equal((await get('/arsip/k7x2m9abcd34/cv.pdf')).status, 200);
  assert.equal((await get('/arsip/k7x2m9abcd34')).status, 404);
});

test('videos are blocked by extension and by Drive mime type', async () => {
  assert.equal((await get('/arsip/film.mp4')).status, 404);
  assert.equal((await get('/arsip/clip.bin')).status, 404);
});

test('files over MAX_BYTES and Google-native docs are not served', async () => {
  assert.equal((await get('/arsip/besar.pdf')).status, 404);
  assert.equal((await get('/arsip/dokumen')).status, 404);
  assert.equal((await get('/arsip/besar.pdf', baseEnv({ MAX_BYTES: '1000' }))).status, 200);
});

test('duplicate names: newest file wins', async () => {
  const res = await get('/arsip/dup.txt');
  assert.equal(await res.text(), 'new');
});

test('names with apostrophes, unicode and spaces resolve', async () => {
  const a = await get('/stiker/o%27neil.txt');
  assert.equal(a.status, 200);
  assert.equal(await a.text(), 'quote test');
  const u = await get('/stiker/sertifikat%20%C3%A9.txt');
  assert.equal(u.status, 200);
  assert.match(u.headers.get('content-disposition'), /filename\*=UTF-8''sertifikat%20%C3%A9\.txt/);
  assert.equal(u.headers.get('content-type'), 'text/plain; charset=utf-8');
});

test('bad paths are rejected without calling Drive', async () => {
  for (const p of ['/arsip/a%2Fb', '/arsip/a%5Cb', '/arsip/%00x', '/arsip/%E0%A4%A']) {
    assert.equal((await get(p)).status, 404, p);
  }
  assert.equal(calls.list, 0);
  assert.equal(calls.token, 0);
});

test('HEAD returns headers and no body, without downloading', async () => {
  const res = await get('/arsip/sertifikat/dale%20carnegie.pdf', baseEnv(), {}, 'HEAD');
  assert.equal(res.status, 200);
  assert.equal(await res.text(), '');
  assert.equal(res.headers.get('content-length'), '20');
  assert.equal(calls.media, 0);
});

test('Range requests are forwarded (206)', async () => {
  const res = await get('/arsip/sertifikat/dale%20carnegie.pdf', baseEnv(), { Range: 'bytes=0-3' });
  assert.equal(res.status, 206);
  assert.equal(await res.text(), '%PDF');
  assert.equal(res.headers.get('content-range'), 'bytes 0-3/20');
});

test('POST on a public URL is 405', async () => {
  const res = await get('/arsip/dup.txt', baseEnv(), {}, 'POST');
  assert.equal(res.status, 405);
});

test('path -> id resolution is cached', async () => {
  await get('/arsip/sertifikat/dale%20carnegie.pdf');
  const listAfterFirst = calls.list;
  await get('/arsip/sertifikat/dale%20carnegie.pdf');
  assert.equal(calls.list, listAfterFirst);
  assert.equal(calls.token, 1); // access token reused too
});

test('robots.txt disallows everything', async () => {
  const res = await get('/robots.txt');
  assert.match(await res.text(), /Disallow: \//);
});

test('invalid ROOTS gives 500 without details', async () => {
  const res = await get('/arsip/x.txt', baseEnv({ ROOTS: '{not json' }));
  assert.equal(res.status, 500);
  assert.equal(await res.text(), 'Server misconfigured');
  const res2 = await get('/arsip/x.txt', baseEnv({ ROOTS: JSON.stringify({ a: "x' or '1'='1" }) }));
  assert.equal(res2.status, 500);
});

test('Drive failure returns 502 without leaking details', async () => {
  const res = await get('/arsip/dup.txt', baseEnv({ REFRESH_TOKEN: 'wrong' }));
  assert.equal(res.status, 502);
  assert.equal(await res.text(), 'Upstream error');
});

// ------------------------------------------------------------------ hotlink

test('hotlink protection is off when ALLOWED_HOSTS is empty', async () => {
  const res = await get('/stiker/senang.png', baseEnv(), { 'Sec-Fetch-Dest': 'image', Referer: 'https://evil.test/' });
  assert.equal(res.status, 200);
});

test('hotlink: foreign embed is blocked, direct visits and unknown clients are not', async () => {
  const env = baseEnv({ ALLOWED_HOSTS: 'mydomain.com, https://other.org/' });
  const embed = (referer) => get('/stiker/senang.png', env, { 'Sec-Fetch-Dest': 'image', ...(referer ? { Referer: referer } : {}) });

  assert.equal((await embed('https://evil.test/page')).status, 403);
  assert.equal((await embed('https://mydomain.com/a')).status, 200);
  assert.equal((await embed('https://blog.mydomain.com/a')).status, 200);
  assert.equal((await embed('https://other.org/')).status, 200);
  assert.equal((await embed('https://files.example.com/_ui/')).status, 200); // own host
  assert.equal((await embed('https://notmydomain.com/')).status, 403);
  assert.equal((await embed(null)).status, 200); // no Referer: cannot tell

  const direct = await get('/stiker/senang.png', env, { 'Sec-Fetch-Dest': 'document', Referer: 'https://www.linkedin.com/' });
  assert.equal(direct.status, 200);
  const curl = await get('/stiker/senang.png', env, { Referer: 'https://evil.test/' });
  assert.equal(curl.status, 200);
});

// ------------------------------------------------------------------ UI

test('UI requires login and fails closed without secrets', async () => {
  const res = await get('/_ui/');
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/_ui/login');
  assert.equal((await get('/_ui/browse/arsip')).status, 302);

  const unconfigured = await get('/_ui/', baseEnv({ UI_PASSWORD: '' }));
  assert.equal(unconfigured.status, 503);
  const noSecret = await get('/_ui/login', baseEnv({ SESSION_SECRET: '' }));
  assert.equal(noSecret.status, 503);
});

test('wrong password gives 401 and no cookie', async () => {
  const res = await worker.fetch(
    new Request('https://files.example.com/_ui/login', { method: 'POST', body: new URLSearchParams({ password: 'nope' }) }),
    baseEnv(),
  );
  assert.equal(res.status, 401);
  assert.equal(res.headers.get('set-cookie'), null);
  assert.match(await res.text(), /Password salah/);
});

test('correct password sets a hardened cookie and unlocks the UI', async () => {
  const { res, cookie } = await login();
  assert.equal(res.status, 302);
  const setCookie = res.headers.get('set-cookie');
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /Secure/);
  assert.match(setCookie, /SameSite=Strict/);

  const home = await get('/_ui/', baseEnv(), { Cookie: cookie });
  assert.equal(home.status, 200);
  const html = await home.text();
  assert.match(html, /arsip/);
  assert.match(html, /stiker/);
  assert.match(home.headers.get('content-security-policy'), /nonce-/);
  assert.equal(home.headers.get('cache-control'), 'no-store');
});

test('tampered, expired or password-changed sessions are rejected', async () => {
  const { cookie } = await login();
  const [name, value] = cookie.split('=');
  const [exp, sig] = value.split('.');

  const tampered = `${name}=${Number(exp) + 99999}.${sig}`;
  assert.equal((await get('/_ui/', baseEnv(), { Cookie: tampered })).status, 302);

  const garbage = `${name}=abc.def`;
  assert.equal((await get('/_ui/', baseEnv(), { Cookie: garbage })).status, 302);

  const changed = baseEnv({ UI_PASSWORD: 'a different password' });
  assert.equal((await get('/_ui/', changed, { Cookie: cookie })).status, 302);

  const other = baseEnv({ SESSION_SECRET: 'rotated' });
  assert.equal((await get('/_ui/', other, { Cookie: cookie })).status, 302);

  const realNow = Date.now;
  Date.now = () => realNow() + 8 * 86400 * 1000;
  try {
    assert.equal((await get('/_ui/', baseEnv(), { Cookie: cookie })).status, 302);
  } finally {
    Date.now = realNow;
  }
});

test('browse lists folders first, escapes names, offers copy links', async () => {
  const { cookie } = await login();
  const res = await get('/_ui/browse/arsip', baseEnv(), { Cookie: cookie });
  assert.equal(res.status, 200);
  const html = await res.text();

  assert.match(html, /k7x2m9abcd34/); // random folders are visible in the UI
  assert.ok(html.indexOf('sertifikat') < html.indexOf('dup.txt')); // folders before files
  assert.match(html, /data-copy="https:\/\/files\.example\.com\/arsip\/dup\.txt"/);
  assert.match(html, /<span class="badge">video<\/span>/);
  assert.match(html, /<span class="badge">terlalu besar<\/span>/);
  assert.match(html, /<span class="badge">tidak didukung<\/span>/);
  assert.doesNotMatch(html, /data-copy="[^"]*film\.mp4/);
});

test('browse: escaping, thumbnails, nested folders and breadcrumbs', async () => {
  const { cookie } = await login();
  const html = await (await get('/_ui/browse/stiker', baseEnv(), { Cookie: cookie })).text();
  assert.doesNotMatch(html, /<script>alert/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;\.txt/);
  assert.match(html, /<img class="th"[^>]*src="https:\/\/files\.example\.com\/stiker\/senang\.png"/);
  assert.match(html, /o&#39;neil\.txt/);

  const nested = await get('/_ui/browse/arsip/sertifikat', baseEnv(), { Cookie: cookie });
  const nhtml = await nested.text();
  assert.match(nhtml, /data-copy="https:\/\/files\.example\.com\/arsip\/sertifikat\/dale%20carnegie\.pdf"/);
  assert.match(nhtml, /href="\/_ui\/browse\/arsip\/sertifikat"/);
});

test('browse: unknown alias, file path and missing folder give 404 pages', async () => {
  const { cookie } = await login();
  for (const p of ['/_ui/browse/nope', '/_ui/browse/arsip/dup.txt', '/_ui/browse/arsip/hilang', '/_ui/browse/']) {
    assert.equal((await get(p, baseEnv(), { Cookie: cookie })).status, 404, p);
  }
});

test('UI sees new Drive content immediately (no resolve cache)', async () => {
  const { cookie } = await login();
  await get('/_ui/browse/arsip/kosong', baseEnv(), { Cookie: cookie });
  world['late'] = { id: 'late', name: 'baru.txt', parent: 'f-empty', mimeType: 'text/plain', content: 'x', size: '1' };
  const html = await (await get('/_ui/browse/arsip/kosong', baseEnv(), { Cookie: cookie })).text();
  assert.match(html, /baru\.txt/);
});

test('logout clears the cookie; logout via GET does nothing', async () => {
  const { cookie } = await login();
  const res = await worker.fetch(
    new Request('https://files.example.com/_ui/logout', { method: 'POST', headers: { Cookie: cookie } }),
    baseEnv(),
  );
  assert.equal(res.status, 302);
  assert.match(res.headers.get('set-cookie'), /Max-Age=0/);

  const viaGet = await get('/_ui/logout', baseEnv(), { Cookie: cookie });
  assert.equal(viaGet.status, 302);
  assert.equal(viaGet.headers.get('set-cookie'), null);
});

test('POST to UI pages without a session is 403', async () => {
  const res = await worker.fetch(new Request('https://files.example.com/_ui/browse/arsip', { method: 'POST' }), baseEnv());
  assert.equal(res.status, 403);
});

test('"_ui" can never be an alias', async () => {
  const res = await get('/arsip/x.txt', baseEnv({ ROOTS: JSON.stringify({ _ui: 'ROOT1' }) }));
  assert.equal(res.status, 500);
});

// ------------------------------------------------------------------ UI language (id / en)

const html = async (res) => res.text();

test('default UI language is Indonesian, with a language switcher', async () => {
  const page = await html(await get('/_ui/login'));
  assert.match(page, /<html lang="id"/);
  assert.match(page, /<h1>Masuk<\/h1>/);
  assert.match(page, /<b>ID<\/b>/);
  assert.match(page, /href="\?lang=en"/);
});

test('Accept-Language selects English; first supported language wins', async () => {
  const en = await html(await get('/_ui/login', baseEnv(), { 'Accept-Language': 'en-US,en;q=0.9,id;q=0.8' }));
  assert.match(en, /<html lang="en"/);
  assert.match(en, /<h1>Log in<\/h1>/);
  const fr = await html(await get('/_ui/login', baseEnv(), { 'Accept-Language': 'fr-FR,fr;q=0.9,en;q=0.8' }));
  assert.match(fr, /<html lang="en"/);
  const id = await html(await get('/_ui/login', baseEnv(), { 'Accept-Language': 'id-ID,id;q=0.9,en;q=0.8' }));
  assert.match(id, /<html lang="id"/);
  const none = await html(await get('/_ui/login', baseEnv(), { 'Accept-Language': 'fr,de' }));
  assert.match(none, /<html lang="id"/); // unsupported -> DEFAULT_LANG
});

test('DEFAULT_LANG=en changes the fallback only', async () => {
  const en = await html(await get('/_ui/login', baseEnv({ DEFAULT_LANG: 'en' })));
  assert.match(en, /<html lang="en"/);
  const id = await html(await get('/_ui/login', baseEnv({ DEFAULT_LANG: 'en' }), { 'Accept-Language': 'id' }));
  assert.match(id, /<html lang="id"/);
  const junk = await html(await get('/_ui/login', baseEnv({ DEFAULT_LANG: 'zz' })));
  assert.match(junk, /<html lang="id"/);
});

test('lang cookie beats Accept-Language', async () => {
  const page = await html(await get('/_ui/login', baseEnv(), { Cookie: 'lang=id', 'Accept-Language': 'en' }));
  assert.match(page, /<html lang="id"/);
  const page2 = await html(await get('/_ui/login', baseEnv(), { Cookie: 'lang=en', 'Accept-Language': 'id' }));
  assert.match(page2, /<html lang="en"/);
});

test('?lang=en stores a cookie and redirects to the same path', async () => {
  const res = await get('/_ui/browse/arsip/sertifikat?lang=en&x=1');
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/_ui/browse/arsip/sertifikat?x=1');
  const cookie = res.headers.get('set-cookie');
  assert.match(cookie, /^lang=en;/);
  assert.match(cookie, /Path=\/_ui/);
  assert.match(cookie, /Secure/);

  const login = await get('/_ui/login?lang=en');
  assert.equal(login.headers.get('location'), '/_ui/login');
});

test('invalid ?lang values are ignored (no redirect, no cookie)', async () => {
  for (const v of ['xx', '__proto__', 'constructor', 'toString', '']) {
    const res = await get(`/_ui/login?lang=${v}`);
    assert.equal(res.status, 200, v);
    assert.equal(res.headers.get('set-cookie'), null, v);
  }
  const forged = await html(await get('/_ui/login', baseEnv(), { Cookie: 'lang=__proto__' }));
  assert.match(forged, /<html lang="id"/);
});

test('language switch works through POST-less GET only and never leaves /_ui', async () => {
  const res = await worker.fetch(new Request('https://files.example.com/_ui/login?lang=en', { method: 'POST' }), baseEnv());
  assert.notEqual(res.status, 302);
  const odd = await get('/_ui//evil.example?lang=en');
  assert.match(odd.headers.get('location'), /^\/_ui\//);
});

test('English UI: browse page, badges and copied text', async () => {
  const { cookie } = await login();
  const res = await get('/_ui/browse/arsip', baseEnv(), { Cookie: `${cookie}; lang=en` });
  const page = await res.text();
  assert.match(page, /<html lang="en" data-copied="Copied"/);
  assert.match(page, /<th>Name<\/th><th>Size<\/th><th>Modified<\/th>/);
  assert.match(page, /placeholder="Filter by name…"/);
  assert.match(page, /<span class="badge">too large<\/span>/);
  assert.match(page, /<span class="badge">unsupported<\/span>/);
  assert.match(page, />Copy link<\/button>/);
  assert.match(page, />Log out<\/button>/);
  assert.match(page, />Home<\/a>/);
});

test('Indonesian UI: browse page labels', async () => {
  const { cookie } = await login();
  const page = await (await get('/_ui/browse/arsip', baseEnv(), { Cookie: cookie })).text();
  assert.match(page, /<html lang="id" data-copied="Tersalin"/);
  assert.match(page, /<th>Nama<\/th><th>Ukuran<\/th><th>Diubah<\/th>/);
  assert.match(page, />Salin link<\/button>/);
  assert.match(page, />Keluar<\/button>/);
  assert.match(page, />Beranda<\/a>/);
});

test('every UI page renders fully translated in both languages (no missing keys)', async () => {
  const { cookie } = await login();
  for (const lang of ['id', 'en']) {
    const h = { Cookie: `${cookie}; lang=${lang}` };
    const pages = {
      login: await get('/_ui/login', baseEnv(), { Cookie: `lang=${lang}` }),
      loginWrong: await worker.fetch(
        new Request('https://files.example.com/_ui/login', {
          method: 'POST',
          headers: { Cookie: `lang=${lang}` },
          body: new URLSearchParams({ password: 'nope' }),
        }),
        baseEnv(),
      ),
      home: await get('/_ui/', baseEnv(), h),
      homeNoRoots: await get('/_ui/', baseEnv({ ROOTS: '{}' }), h),
      browse: await get('/_ui/browse/arsip', baseEnv(), h),
      emptyFolder: await get('/_ui/browse/arsip/kosong', baseEnv(), h),
      folderMissing: await get('/_ui/browse/arsip/hilang', baseEnv(), h),
      notFound: await get('/_ui/nope', baseEnv(), h),
      unconfigured: await get('/_ui/login', baseEnv({ UI_PASSWORD: '' }), { Cookie: `lang=${lang}` }),
    };
    for (const [name, res] of Object.entries(pages)) {
      const page = await res.text();
      assert.doesNotMatch(page, /undefined/, `${lang}/${name} has an untranslated string`);
      assert.match(page, new RegExp(`<html lang="${lang}"`), `${lang}/${name}`);
    }
  }
});
