'use strict';

const express = require('express');
const multer = require('multer');
const AdmZip = require('adm-zip');
const crypto = require('crypto');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');

// ---------------------------------------------------------------------------
// Konfigurasi (dari environment / file .env)
// ---------------------------------------------------------------------------
const PORT = Number(process.env.PORT || 3000);
const GH_TOKEN = process.env.GITHUB_TOKEN || '';
const GH_REPO = process.env.GITHUB_REPO || ''; // format: owner/repo
const GH_BRANCH = process.env.GITHUB_BRANCH || 'main';
const WORKFLOW_FILE = process.env.WORKFLOW_FILE || 'build-apk.yml';
const WORK_DIR = process.env.WORK_DIR || path.join(os.tmpdir(), 'zip-to-apk');
const MAX_UPLOAD_MB = Number(process.env.MAX_UPLOAD_MB || 50);
const MAX_UNPACKED_MB = Number(process.env.MAX_UNPACKED_MB || 200);
const JOB_TTL_MS = Number(process.env.JOB_TTL_MINUTES || 60) * 60 * 1000;
const MAX_ACTIVE_JOBS = Number(process.env.MAX_ACTIVE_JOBS || 3);
const RATE_LIMIT_PER_HOUR = Number(process.env.RATE_LIMIT_PER_HOUR || 10);
const API_KEY = process.env.API_KEY || ''; // opsional: jika diisi, wajib header X-API-Key
const TRUST_PROXY = process.env.TRUST_PROXY === '1';

const GH_API = 'https://api.github.com';
const GH_UPLOADS = 'https://uploads.github.com';

if (!GH_TOKEN || !/^[\w.-]+\/[\w.-]+$/.test(GH_REPO)) {
  console.error('[fatal] Isi GITHUB_TOKEN dan GITHUB_REPO (format owner/repo) di .env');
  process.exit(1);
}

const UPLOAD_DIR = path.join(WORK_DIR, 'uploads');
const JOBS_DIR = path.join(WORK_DIR, 'jobs');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
fs.mkdirSync(JOBS_DIR, { recursive: true });

const jobs = new Map(); // id -> job (state di memori)
const rateHits = new Map(); // ip -> [timestamp...]

const RX = {
  package: /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)+$/,
  version: /^\d+(\.\d+){0,2}$/,
  appName: /^[^<>&"'\\\r\n\t]{1,40}$/,
};

const STAGE_TEXT = {
  queued: 'Menunggu runner GitHub Actions...',
  compiling: 'Mengompilasi APK di GitHub Actions...',
  signing: 'Menandatangani APK...',
};

// ---------------------------------------------------------------------------
// Helper umum
// ---------------------------------------------------------------------------
function fail(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function allowRate(ip) {
  const now = Date.now();
  const recent = (rateHits.get(ip) || []).filter((t) => now - t < 3600_000);
  if (recent.length >= RATE_LIMIT_PER_HOUR) {
    rateHits.set(ip, recent);
    return false;
  }
  recent.push(now);
  rateHits.set(ip, recent);
  return true;
}

function activeJobCount() {
  return [...jobs.values()].filter((j) => j.stage !== 'done' && j.stage !== 'failed').length;
}

function validateConfig({ appName, packageName, versionName }) {
  const name = String(appName || '').trim();
  if (!name || !RX.appName.test(name)) {
    return 'Nama aplikasi wajib 1-40 karakter, tanpa < > & " \' atau backslash.';
  }
  if (!RX.package.test(String(packageName || ''))) {
    return 'Package name tidak valid. Contoh: com.contoh.app (minimal dua segmen).';
  }
  if (!RX.version.test(String(versionName || ''))) {
    return 'Versi tidak valid. Contoh: 1.0.0';
  }
  return null;
}

async function hasZipSignature(filePath) {
  const fh = await fsp.open(filePath, 'r');
  try {
    const buf = Buffer.alloc(4);
    await fh.read(buf, 0, 4, 0);
    return buf.readUInt32LE(0) === 0x04034b50; // "PK\x03\x04"
  } finally {
    await fh.close();
  }
}

// ---------------------------------------------------------------------------
// GitHub API helper
// ---------------------------------------------------------------------------
async function ghFetch(url, { method = 'GET', json, body, contentType, accept = 'application/vnd.github+json' } = {}) {
  const headers = {
    Authorization: `Bearer ${GH_TOKEN}`,
    Accept: accept,
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'zip-to-apk-compiler',
  };
  let payload = body;
  if (json !== undefined) {
    payload = JSON.stringify(json);
    headers['Content-Type'] = 'application/json';
  }
  if (contentType) headers['Content-Type'] = contentType;
  return fetch(url, { method, headers, body: payload });
}

async function ghApi(apiPath, opts = {}) {
  const res = await ghFetch(`${GH_API}/repos/${GH_REPO}${apiPath}`, opts);
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`GitHub ${res.status} pada ${apiPath}: ${text.slice(0, 300)}`);
  }
  if (res.status === 204) return null;
  return res.json();
}

async function getReleaseByTag(tag) {
  try {
    return await ghApi(`/releases/tags/${encodeURIComponent(tag)}`);
  } catch (e) {
    if (/GitHub 404/.test(e.message)) return null;
    throw e;
  }
}

async function deleteRemote(job) {
  if (job.releaseId) {
    await ghApi(`/releases/${job.releaseId}`, { method: 'DELETE' }).catch(() => {});
    job.releaseId = null;
  }
  if (job.tag) {
    await ghApi(`/git/refs/tags/${encodeURIComponent(job.tag)}`, { method: 'DELETE' }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Ekstraksi & normalisasi ZIP (validasi + pencegahan zip-slip)
// ---------------------------------------------------------------------------
function assertSafeName(name) {
  const n = name.replace(/\\/g, '/');
  if (!n || n.startsWith('/') || /^[a-zA-Z]:/.test(n) || n.split('/').some((p) => p === '..')) {
    throw fail(400, `Nama file di dalam ZIP tidak aman: ${name}`);
  }
  return n;
}

/** Ekstrak isi ZIP ke wwwDir. Jika index.html ada di dalam satu folder utama, folder itu di-"flatten". */
function extractWebsite(zipPath, wwwDir) {
  const zip = new AdmZip(zipPath);
  const files = zip
    .getEntries()
    .filter((e) => !e.isDirectory && !e.entryName.startsWith('__MACOSX/'))
    .map((entry) => ({ entry, name: assertSafeName(entry.entryName) }));

  const unpackedBytes = files.reduce((sum, f) => sum + f.entry.header.size, 0);
  if (unpackedBytes > MAX_UNPACKED_MB * 1024 * 1024) {
    throw fail(413, `Isi ZIP setelah diekstrak melebihi ${MAX_UNPACKED_MB} MB.`);
  }

  const names = new Set(files.map((f) => f.name));
  let prefix = '';
  if (!names.has('index.html')) {
    const nested = [...names].find((n) => /^[^/]+\/index\.html$/.test(n));
    if (!nested) {
      throw fail(400, 'index.html tidak ditemukan di root ZIP (atau di dalam satu folder utama).');
    }
    prefix = nested.slice(0, -'index.html'.length);
  }

  fs.rmSync(wwwDir, { recursive: true, force: true });
  fs.mkdirSync(wwwDir, { recursive: true });

  let count = 0;
  for (const { entry, name } of files) {
    if (!name.startsWith(prefix)) continue;
    const rel = name.slice(prefix.length);
    if (!rel || rel.split('/').some((p) => p.startsWith('.'))) continue; // lewati file tersembunyi
    const dest = path.resolve(wwwDir, rel);
    if (!dest.startsWith(wwwDir + path.sep)) throw fail(400, `Path tidak aman: ${name}`);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, entry.getData());
    count++;
  }
  return count;
}

/** Bungkus ulang folder www menjadi source.zip yang bersih untuk diunggah ke GitHub. */
function packWebsite(wwwDir, outZip) {
  const zip = new AdmZip();
  zip.addLocalFolder(wwwDir);
  zip.writeZip(outZip);
}

// ---------------------------------------------------------------------------
// Pipeline job
// ---------------------------------------------------------------------------
async function processJob(job, uploadPath) {
  const dir = path.join(JOBS_DIR, job.id);
  try {
    await fsp.mkdir(dir, { recursive: true });
    const wwwDir = path.join(dir, 'www');
    const zipOut = path.join(dir, 'source.zip');

    const count = extractWebsite(uploadPath, wwwDir);
    packWebsite(wwwDir, zipOut);
    job.message = `${count} file berhasil diekstrak. Mengirim ke GitHub Actions...`;

    // 1) Buat release sementara (tag build-<id>) sebagai "wadah" source & APK
    const release = await ghApi('/releases', {
      method: 'POST',
      json: {
        tag_name: job.tag,
        target_commitish: GH_BRANCH,
        name: job.tag,
        body: 'Build sementara dibuat oleh ZIP-to-APK Compiler.',
        draft: false,
        prerelease: true,
      },
    });
    job.releaseId = release.id;

    // 2) Unggah source.zip sebagai asset release
    const buf = await fsp.readFile(zipOut);
    const up = await ghFetch(
      `${GH_UPLOADS}/repos/${GH_REPO}/releases/${release.id}/assets?name=source.zip`,
      { method: 'POST', contentType: 'application/zip', body: buf }
    );
    if (!up.ok) throw new Error(`Upload source.zip ke GitHub gagal (HTTP ${up.status}).`);

    // 3) Jalankan workflow build (input dikirim sebagai data, bukan dirangkai ke shell)
    await ghApi(`/actions/workflows/${WORKFLOW_FILE}/dispatches`, {
      method: 'POST',
      json: {
        ref: GH_BRANCH,
        inputs: {
          build_id: job.id,
          app_name: job.appName,
          package_name: job.packageName,
          version_name: job.versionName,
        },
      },
    });
    job.stage = 'queued';
    job.message = STAGE_TEXT.queued;
  } catch (err) {
    job.stage = 'failed';
    job.message = 'Build gagal.';
    job.error = err.message;
    await deleteRemote(job).catch(() => {});
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(uploadPath, { force: true }).catch(() => {});
  }
}

/** Tentukan tahap dari langkah-langkah workflow yang sedang berjalan. */
function detectStage(steps) {
  const sign = steps.find((s) => s.name === 'Sign APK');
  if (sign && (sign.status === 'in_progress' || sign.status === 'completed')) return 'signing';
  if (steps.some((s) => s.status === 'in_progress' || s.status === 'completed')) return 'compiling';
  return 'queued';
}

async function fetchBuildLog(tag) {
  try {
    const rel = await getReleaseByTag(tag);
    const asset = rel?.assets?.find((a) => a.name === 'build.log');
    if (!asset) return 'Log build tidak tersedia. Buka tautan run GitHub untuk detailnya.';
    const res = await ghFetch(`${GH_API}/repos/${GH_REPO}/releases/assets/${asset.id}`, {
      accept: 'application/octet-stream',
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    return text.length > 20000 ? '...(dipotong)\n' + text.slice(-20000) : text;
  } catch (e) {
    return `Gagal mengambil log: ${e.message}`;
  }
}

/** Sinkronkan status job dengan GitHub. Dipanggil lazy saat frontend polling (dibatasi 4 detik). */
async function syncJob(job) {
  if (job.stage === 'done' || job.stage === 'failed') return;
  if (Date.now() - job.lastSync < 4000) return;
  job.lastSync = Date.now();

  try {
    if (!job.runId) {
      const data = await ghApi(`/actions/workflows/${WORKFLOW_FILE}/runs?event=workflow_dispatch&per_page=30`);
      const run = (data.workflow_runs || []).find((r) => (r.display_title || r.name || '').includes(job.id));
      if (!run) return; // run belum muncul di daftar
      job.runId = run.id;
      job.runUrl = run.html_url;
    }

    const run = await ghApi(`/actions/runs/${job.runId}`);
    const jobData = await ghApi(`/actions/runs/${job.runId}/jobs?per_page=1`);
    const steps = jobData.jobs?.[0]?.steps ?? [];
    job.steps = steps.map((s) => ({ name: s.name, status: s.status, conclusion: s.conclusion }));

    if (run.status !== 'completed') {
      job.stage = detectStage(steps);
      job.message = STAGE_TEXT[job.stage];
      return;
    }

    if (run.conclusion === 'success') {
      const rel = await getReleaseByTag(job.tag);
      const apk = rel?.assets?.find((a) => a.name === 'app.apk');
      if (!apk) throw new Error('Workflow sukses, tetapi app.apk tidak ditemukan di release.');
      job.apkAssetId = apk.id;
      job.stage = 'done';
      job.message = 'APK siap diunduh.';
    } else {
      job.logs = await fetchBuildLog(job.tag);
      job.stage = 'failed';
      job.message = 'Build gagal.';
      job.error = `Workflow berakhir dengan status: ${run.conclusion}.`;
    }
    job.syncError = null;
  } catch (e) {
    job.syncError = e.message; // akan dicoba lagi pada polling berikutnya
  }
}

function publicJob(job) {
  return {
    id: job.id,
    stage: job.stage,
    message: job.message,
    error: job.error,
    steps: job.steps,
    runUrl: job.runUrl,
    logs: job.logs,
    syncError: job.syncError || null,
    fileName: fileNameOf(job),
    downloadUrl: job.stage === 'done' ? `/api/jobs/${job.id}/apk` : null,
  };
}

function fileNameOf(job) {
  const slug = job.appName.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'app';
  return `${slug}-${job.versionName}.apk`;
}

// ---------------------------------------------------------------------------
// Express app
// ---------------------------------------------------------------------------
const app = express();
app.set('trust proxy', TRUST_PROXY);
app.disable('x-powered-by');
app.use(express.static(path.join(__dirname, 'public'), { maxAge: '1h' }));

const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (_req, _file, cb) => cb(null, crypto.randomBytes(12).toString('hex') + '.zip'),
  }),
  limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => cb(null, /\.zip$/i.test(file.originalname)),
});

const guardBuild = (req, res, next) => {
  if (API_KEY && req.get('x-api-key') !== API_KEY) {
    return res.status(401).json({ error: 'API key tidak valid.' });
  }
  if (!allowRate(req.ip)) {
    return res.status(429).json({ error: `Batas ${RATE_LIMIT_PER_HOUR} build per jam tercapai. Coba lagi nanti.` });
  }
  if (activeJobCount() >= MAX_ACTIVE_JOBS) {
    return res.status(503).json({ error: 'Server sedang sibuk. Coba lagi beberapa menit lagi.' });
  }
  next();
};

app.get('/api/health', (_req, res) => res.json({ ok: true, repo: GH_REPO, branch: GH_BRANCH }));

app.post(
  '/api/builds',
  guardBuild,
  upload.single('file'),
  wrap(async (req, res) => {
    const file = req.file;
    if (!file) return res.status(400).json({ error: 'File .zip wajib diunggah.' });

    const { appName = '', packageName = '', versionName = '' } = req.body;
    const configError = validateConfig({ appName, packageName, versionName });
    if (configError) {
      await fsp.rm(file.path, { force: true });
      return res.status(400).json({ error: configError });
    }
    if (!(await hasZipSignature(file.path))) {
      await fsp.rm(file.path, { force: true });
      return res.status(400).json({ error: 'File bukan ZIP yang valid.' });
    }

    const job = {
      id: crypto.randomBytes(8).toString('hex'), // 16 karakter hex
      appName: String(appName).trim(),
      packageName: String(packageName).trim(),
      versionName: String(versionName).trim(),
      stage: 'extracting',
      message: 'Memvalidasi dan mengekstrak ZIP...',
      steps: [],
      logs: '',
      error: null,
      syncError: null,
      runId: null,
      runUrl: null,
      releaseId: null,
      tag: null,
      apkAssetId: null,
      createdAt: Date.now(),
      lastSync: 0,
    };
    job.tag = `build-${job.id}`;
    jobs.set(job.id, job);

    res.status(202).json({ id: job.id });
    processJob(job, file.path).catch((e) => console.error('[job]', job.id, e));
  })
);

app.get(
  '/api/jobs/:id',
  wrap(async (req, res) => {
    const job = jobs.get(req.params.id);
    if (!job) return res.status(404).json({ error: 'Job tidak ditemukan atau sudah kedaluwarsa.' });
    await syncJob(job);
    res.json(publicJob(job));
  })
);

app.get(
  '/api/jobs/:id/apk',
  wrap(async (req, res) => {
    const job = jobs.get(req.params.id);
    if (!job || job.stage !== 'done' || !job.apkAssetId) {
      return res.status(404).json({ error: 'APK belum tersedia.' });
    }
    const r = await ghFetch(`${GH_API}/repos/${GH_REPO}/releases/assets/${job.apkAssetId}`, {
      accept: 'application/octet-stream',
    });
    if (!r.ok) return res.status(502).json({ error: `Gagal mengambil APK dari GitHub (HTTP ${r.status}).` });
    const buf = Buffer.from(await r.arrayBuffer());
    res.setHeader('Content-Type', 'application/vnd.android.package-archive');
    res.setHeader('Content-Disposition', `attachment; filename="${fileNameOf(job)}"`);
    res.setHeader('Content-Length', buf.length);
    res.end(buf);
  })
);

// Error handler (termasuk error upload multer)
app.use((err, _req, res, _next) => {
  if (err instanceof multer.MulterError) {
    const msg = err.code === 'LIMIT_FILE_SIZE' ? `File melebihi ${MAX_UPLOAD_MB} MB.` : err.message;
    return res.status(413).json({ error: msg });
  }
  console.error('[error]', err);
  res.status(err.status || 500).json({ error: err.message || 'Kesalahan server.' });
});

// ---------------------------------------------------------------------------
// Pembersihan: hapus job lama (folder lokal + release & tag GitHub) setiap 5 menit
// ---------------------------------------------------------------------------
async function sweep() {
  const now = Date.now();
  for (const job of jobs.values()) {
    if (now - job.createdAt < JOB_TTL_MS) continue;
    jobs.delete(job.id);
    await deleteRemote(job).catch(() => {});
    await fsp.rm(path.join(JOBS_DIR, job.id), { recursive: true, force: true }).catch(() => {});
  }
  // Upload yatim (lebih dari 30 menit)
  for (const f of await fsp.readdir(UPLOAD_DIR).catch(() => [])) {
    const p = path.join(UPLOAD_DIR, f);
    const st = await fsp.stat(p).catch(() => null);
    if (st && now - st.mtimeMs > 30 * 60 * 1000) await fsp.rm(p, { force: true }).catch(() => {});
  }
}
setInterval(() => sweep().catch((e) => console.error('[sweep]', e.message)), 5 * 60 * 1000).unref();

app.listen(PORT, () => {
  console.log(`ZIP-to-APK Compiler berjalan di http://localhost:${PORT} (repo: ${GH_REPO}, branch: ${GH_BRANCH})`);
});
