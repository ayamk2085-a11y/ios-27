# Online ZIP-to-APK Compiler

Unggah ZIP berisi web app (HTML/CSS/JS), lalu server membuat APK yang sudah ditandatangani.
Build dijalankan di **GitHub Actions** (Cordova + Android SDK), jadi server cukup Node.js.

```
Browser ──ZIP──▶ Server (Express)
                  │ validasi & normalisasi ZIP (index.html wajib)
                  │ buat release sementara build-<id> + upload source.zip
                  │ dispatch workflow build-apk.yml
                  ▼
           GitHub Actions (ubuntu)
                  │ unduh source.zip → cordova create → config.xml dari input
                  │ cordova build android --release → zipalign → apksigner
                  │ upload app.apk (atau build.log jika gagal) ke release
                  ▼
Browser ◀─ polling status ─ Server ─ proxy download app.apk
```

## Struktur proyek

```
zip-to-apk/
├── server.js                    # Express: upload, validasi, dispatch, polling, cleanup
├── package.json
├── .env.example                 # salin ke .env
├── public/index.html            # UI: drag & drop, progres, download, panduan Redmi
├── ci/prepare-cordova.js        # menulis config.xml dari input user (aman dari injeksi)
├── .github/workflows/build-apk.yml
├── Dockerfile
└── README.md
```

## 1. Siapkan repo GitHub

1. Buat repo (disarankan **private**) dan push folder ini ke branch `main`.
   Workflow harus ada di branch default.
2. Buat **fine-grained personal access token** di Settings → Developer settings:
   - Repository access: hanya repo ini
   - Permissions: *Contents* → Read and write, *Actions* → Read and write, *Metadata* → Read
3. Buat keystore release (SIMPAN FILE INI BAIK-BAIK, jangan di-commit):

   ```bash
   keytool -genkeypair -v -keystore release.jks -alias zip2apk \
     -keyalg RSA -keysize 2048 -validity 10000 \
     -storepass "PASSWORD_KUAT" -keypass "PASSWORD_KUAT" -dname "CN=ZipToApk"
   base64 -w0 release.jks > release.jks.b64
   ```

4. Di repo: Settings → Secrets and variables → Actions → New repository secret:

   | Nama secret | Isi |
   |---|---|
   | `ANDROID_KEYSTORE_BASE64` | isi file `release.jks.b64` |
   | `ANDROID_KEYSTORE_PASSWORD` | `PASSWORD_KUAT` |
   | `ANDROID_KEY_ALIAS` | `zip2apk` |
   | `ANDROID_KEY_PASSWORD` | `PASSWORD_KUAT` |

   Dengan keystore yang sama, APK versi baru bisa **menimpa** APK lama di HP. Jika secret belum diisi,
   workflow memakai kunci sementara: APK tetap bisa dipasang, tetapi tidak bisa di-update.

## 2. Jalankan server

Butuh Node.js 20.6 atau lebih baru.

```bash
# Ubuntu/Debian
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt-get install -y nodejs

cd zip-to-apk
npm install
cp .env.example .env      # lalu isi GITHUB_TOKEN dan GITHUB_REPO
npm start                 # http://localhost:3000
```

Dengan Docker:

```bash
docker build -t zip-to-apk .
docker run -d --name zip2apk --env-file .env -p 3000:3000 --restart unless-stopped zip-to-apk
```

Untuk produksi, taruh di belakang reverse proxy HTTPS (Nginx/Caddy), lalu set `TRUST_PROXY=1`.
Jika server terbuka untuk publik, isi `API_KEY` atau batasi `RATE_LIMIT_PER_HOUR`, karena setiap build memakai menit GitHub Actions.

## 3. Cara pakai

1. Buka halaman, seret ZIP web app (harus ada `index.html` di root atau di satu folder utama).
2. Isi Nama Aplikasi, Versi, dan Package Name (contoh `com.contoh.app`).
3. Klik **Compile APK**, pantau tahapnya, lalu download `.apk`.
4. Pasang di Redmi Note 10S sesuai panduan di halaman (tanpa root, dengan Shizuku opsional).

## Catatan penting

- **Belum diuji end-to-end di lingkungan ini.** Versi Cordova (`12.0.0`), `cordova-android@13.0.0`,
  `platforms;android-34`, dan `build-tools;34.0.0` dipilih sebagai kombinasi yang umum. Jika build gagal
  di tahap *Compile APK*, cek `build.log` di halaman; sesuaikan versi di `build-apk.yml` bila perlu.
- **Repo public**: source.zip dan APK ada di release publik selama job masih hidup (default 60 menit).
  Pakai repo private jika proyek bersifat rahasia.
- **Menit GitHub Actions**: repo private di paket gratis punya kuota bulanan terbatas. Satu build biasanya
  memakan beberapa menit.
- **Status job disimpan di memori server.** Jika server restart, job yang sedang berjalan tidak bisa dilacak
  lagi, tetapi run di GitHub tetap selesai. Hapus release `build-<id>` yang tertinggal secara manual jika perlu.
- **Shizuku** tidak bisa dipanggil langsung dari halaman web. Ia hanya dipakai dari sisi HP untuk menginstal
  atau mengatur izin.
- Dimensi keamanan yang sudah ditangani: validasi path ZIP (anti zip-slip), batas ukuran ekstraksi,
  input build diteruskan lewat environment variable (bukan disisipkan ke shell), dan konfigurasi XML di-escape.
