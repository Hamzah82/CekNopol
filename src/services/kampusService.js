/**
 * kampusService.js — Cari data mahasiswa di PDDikti (native Node.js)
 *
 * Tidak butuh Python. Seluruh logika API PDDikti ditulis langsung.
 *
 * API internal PDDikti (SPA React):
 *   - Pencarian : GET /api/pencarian/mhs/{nama|nim}
 *   - Detail    : GET /api/detail/mhs/{id}
 *   API menolak request tanpa header Referer/Origin domain PDDikti.
 *
 * Pertahanan anti-403/WAF (berlapis):
 *   1. Warm-up: buka halaman utama dulu agar cookie sesi terbentuk
 *   2. Pool User-Agent acak + header Sec-Fetch/Sec-CH-UA lengkap
 *   3. Retry + backoff eksponensial untuk 403/429/5xx/timeout
 *   4. Jitter antar permintaan detail
 *   5. Fallback ke curl (TLS fingerprint berbeda) jika axios tetap 403
 *   6. Fallback ke beberapa base URL PDDikti (mirror)
 *   7. Dukungan proxy via env HTTP_PROXY/HTTPS_PROXY
 */

const axios = require('axios');
const { execFileSync } = require('child_process');

const PROXY_LIST = [
  // proxy corsproxy.io dengan API key (wajib)
  (u) => `https://corsproxy.io/?key=6e0885e7&url=${encodeURIComponent(u)}`,
];