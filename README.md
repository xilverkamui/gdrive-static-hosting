# gdrive-static-hosting

Worker Cloudflare kecil untuk menyajikan **file kecil** dari folder Google Drive yang tetap **private**, lewat URL yang rapi dan stabil. Cocok untuk sertifikat (link di LinkedIn), CV, dan arsip stiker/emoji.

```
https://files.domainanda.com/sertifikat/dale-carnegie.pdf
https://files.domainanda.com/arsip/k7x2m9abcd34/cv.pdf
```

- Bukan hosting video. Video diblokir.
- Satu Worker bisa melayani beberapa folder Drive (variabel `ROOTS`).
- Ada UI untuk menelusuri folder dan menyalin URL, dilindungi password.
- Tanpa dependency, satu file `worker.js`.

> **Status:** dites dengan Google Drive tiruan (`npm test`). Belum diuji dengan akun Google dan Cloudflare asli. Uji sungguhan ada di tahap setup di bawah.

## Cara kerja

| Zona | URL | Akses |
|---|---|---|
| File publik | `/<alias>/<path/ke/file>` | Terbuka kalau path-nya persis. URL folder, path yang tidak ada, video, file terlalu besar: semuanya **404 yang sama**. Tidak ada daftar isi folder. |
| UI | `/_ui/` | Login password. Menampilkan semua folder (termasuk folder acak), tombol **Copy link**, dan pembuat nama folder acak. |
| Robots | `/robots.txt` | `Disallow: /` |

`<alias>` adalah nama pendek untuk satu folder Drive, diatur di variabel `ROOTS`. Alias dipetakan ke **folder ID**, jadi Anda boleh mengganti nama atau memindah folder root di Drive tanpa merusak URL yang sudah dipakai.

## Model keamanan (baca ini)

- **URL = kunci.** Siapa pun yang tahu URL file bisa membukanya. Untuk file sensitif (misalnya CV) taruh di **folder dengan nama acak**, buat lewat UI (12 karakter, ~60 bit). Untuk mencabut akses: ganti nama folder itu di Drive, URL lama langsung mati.
- File di path biasa (`/sertifikat/nama.pdf`) bisa ditebak. Itu pilihan sadar untuk file yang memang boleh publik.
- `noindex` dan `robots.txt` hanya meminta mesin pencari untuk tidak mengindeks. Itu bukan pengaman.
- **Password UI** adalah satu lapis. Pakai password panjang dan acak. Setelah salah password ada jeda 1 detik. Untuk lapisan tambahan, pasang Cloudflare Access di depan path `/_ui/*`.
- **Hotlink protection** (opsional, mati secara default): isi `ALLOWED_HOSTS` supaya gambar/skrip/CSS yang di-*embed* dari situs lain ditolak (403). Kunjungan langsung (klik link di LinkedIn, buka di browser) **tidak pernah diblokir**. Ini penghalang, bukan keamanan: klien non-browser bisa memalsukan header.
- HTML dan SVG disajikan apa adanya (bisa menjalankan skrip). Aman selama hanya Anda yang mengisi folder. **Pakai subdomain khusus** (mis. `files.`) supaya tidak berbagi cookie dengan situs utama.
- Satu Worker dan satu akun Google melayani semua root. Jangan campur arsip pribadi dengan file kantor.

## Setup

### 1. Akses Google Drive (sekali saja)

Worker membaca Drive dengan OAuth refresh token (scope `drive.readonly`, hanya baca).

1. Di [Google Cloud Console](https://console.cloud.google.com/) pilih project (boleh memakai yang sudah ada), lalu aktifkan **Google Drive API**.
2. **OAuth consent screen**: pastikan status publikasi **In production**. Kalau tetap *Testing*, refresh token kedaluwarsa dalam 7 hari. Aplikasi tanpa verifikasi akan menampilkan peringatan saat Anda mengizinkan, itu normal untuk pemakaian pribadi.
3. **Credentials → Create credentials → OAuth client ID**, tipe *Web application*, tambahkan Authorized redirect URI: `https://developers.google.com/oauthplayground`. Catat **Client ID** dan **Client secret**. (Client yang sudah dipakai addon Nuvio boleh dipakai ulang, cukup tambahkan redirect URI itu.)
4. Buka [OAuth Playground](https://developers.google.com/oauthplayground), klik ikon gerigi, centang **Use your own OAuth credentials**, isi Client ID dan secret.
5. Di *Step 1* isi scope `https://www.googleapis.com/auth/drive.readonly`, klik **Authorize APIs**, masuk dengan akun Google yang punya akses ke folder Anda.
6. Di *Step 2* klik **Exchange authorization code for tokens**, salin **Refresh token**.

Nama menu di Google bisa berubah. Intinya: scope `drive.readonly` dan refresh token yang bertahan lama.

Pastikan akun itu bisa membaca semua folder yang akan dipakai (share folder ke akun itu bila perlu). Folder ID ada di URL Drive: `https://drive.google.com/drive/folders/<FOLDER_ID>`.

### 2. Deploy Worker

**Cara termudah (dashboard Cloudflare):** Workers & Pages → Create → Worker → buka editor, tempel isi `worker.js`, Deploy.

**Atau dengan wrangler:** `npm i -g wrangler`, lalu `wrangler deploy`. Variabel non-rahasia taruh di `wrangler.toml` (lihat contoh di file itu) supaya tidak tertimpa saat deploy. Rahasia lewat `wrangler secret put NAMA`.

### 3. Variabel Worker

| Nama | Jenis | Isi |
|---|---|---|
| `ROOTS` | Variable | JSON alias → folder ID, mis. `{"sertifikat":"1AbC...","arsip":"1XyZ..."}` |
| `CLIENT_ID` | Variable | OAuth Client ID |
| `CLIENT_SECRET` | **Secret** | OAuth Client secret |
| `REFRESH_TOKEN` | **Secret** | Refresh token dari langkah 1 |
| `UI_PASSWORD` | **Secret** | Password login UI (panjang, acak) |
| `SESSION_SECRET` | **Secret** | String acak panjang untuk menandatangani cookie sesi |
| `MAX_BYTES` | Variable, opsional | Batas ukuran file, default `26214400` (25 MB) |
| `ALLOWED_HOSTS` | Variable, opsional | Domain yang boleh meng-embed file, dipisah koma. Kosong = hotlink protection mati |
| `CACHE_TTL` | Variable, opsional | Detik. Cache path→file dan `Cache-Control`, default `3600` |
| `SESSION_DAYS` | Variable, opsional | Lama sesi login, default `7` |

Alias hanya boleh huruf, angka, `-` dan `_`, dan tidak boleh diawali `_`. Mengganti `UI_PASSWORD` atau `SESSION_SECRET` otomatis mengeluarkan semua sesi login.

### 4. Domain

Pasang **Custom Domain** ke Worker, memakai subdomain khusus di domain yang dikelola Cloudflare (mis. `files.domainanda.com`). Lalu **matikan route `workers.dev`** supaya Worker tidak bisa diakses lewat alamat lain. Untuk link LinkedIn yang harus awet bertahun-tahun, URL di domain sendiri jauh lebih aman daripada `workers.dev`.

## Pemakaian

1. Taruh file di folder Drive (bisa dari HP).
2. Buka `https://files.domainanda.com/_ui/`, masuk, telusuri folder, klik **Copy link**.
3. Untuk file sensitif: di halaman awal UI klik **Buat** pada "Nama folder acak", buat folder dengan nama itu di Drive, taruh file di dalamnya, lalu salin link dari UI.

## Perilaku yang perlu diketahui

- Nama file dicocokkan lewat Drive. Kalau ada dua file bernama sama dalam satu folder, yang **terbaru** dipakai.
- Google Docs/Sheets/Slides asli dan shortcut tidak didukung. Upload sebagai PDF/file biasa.
- File yang diganti di Drive bisa tampil versi lama sampai `CACHE_TTL` habis (default 1 jam). Menurunkan `CACHE_TTL` mempercepat pembaruan, tetapi menambah panggilan ke Drive API.
- Isi file tidak disimpan di cache Worker. Setiap unduhan memanggil Drive API. Cukup untuk pemakaian ringan, tidak untuk trafik besar.
- Request `Range` diteruskan, jadi PDF besar bisa dibuka bertahap di browser.
- UI selalu membaca Drive langsung (tanpa cache), jadi file baru langsung tampil.

## Pengembangan

```
npm test
```

Butuh Node 20 atau lebih baru. Tes memakai Google Drive dan OAuth tiruan, tanpa akses jaringan. Lihat `CLAUDE.md` untuk aturan kontribusi.
