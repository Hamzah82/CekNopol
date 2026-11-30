/**
 * cache.js — Baca/tulis cache (db/plat.json & db/nama.json)
 */

const fs = require('fs');
const path = require('path');
const jsonStore = require('./jsonStore');

let dbPath = './db';

// ─── Helpers ─────────────────────────────────────────────────

function setDbPath(basePath) {
  dbPath = basePath;
}

function readJsonFile(filename) {
  const filePath = path.join(dbPath, filename);
  try {
    if (!fs.existsSync(filePath)) {
      jsonStore.tulisJsonSync(filePath, {});
      return {};
    }
    const raw = fs.readFileSync(filePath, 'utf-8');
    if (!raw.trim()) return {};
    const data = JSON.parse(raw);
    return data && typeof data === 'object' ? data : {};
  } catch (err) {
    // JANGAN menimpa file saat gagal baca. Bisa jadi file sedang ditulis
    // proses lain atau rusak sementara — menimpanya berarti kehilangan
    // seluruh cache secara permanen. Cukup laporkan dan pakai objek kosong.
    console.error(`[cache] Gagal membaca ${filename}:`, err.message);
    return {};
  }
}

function writeJsonFile(filename, data) {
  try {
    const filePath = path.join(dbPath, filename);
    // Tulis atomik agar cache tidak korup bila proses mati di tengah
    jsonStore.tulisJsonSync(filePath, data);
  } catch (err) {
    console.error(`[cache] Error menulis ${filename}:`, err.message);
  }
}

function normalizeKey(raw) {
  return raw.replace(/\s+/g, '').toUpperCase();
}

/**
 * Normalisasi untuk PLAT NOMOR.
 * Beda spasi dianggap SAMA (spasi dihapus, huruf kecil/besar disamakan).
 * Contoh: "B 1234 XYZ" == "b1234xyz" == "B1234XYZ"
 *
 * @param {string} raw
 * @returns {string}
 */
function normalizePlatKey(raw) {
  return String(raw || '').replace(/\s+/g, '').toUpperCase();
}

/**
 * Normalisasi untuk NAMA.
 * Huruf besar/kecil dianggap SAMA, tetapi SPASI tetap dipertahankan
 * (hanya dirapikan menjadi satu spasi).
 * Contoh:
 *   "budi santoso" == "BUDI SANTOSO"   (beda kapital -> sama)
 *   "BUDI SANTOSO" != "BUDISANTOSO"    (beda spasi -> beda)
 *   "BUDI  SANTOSO" == "BUDI SANTOSO"  (spasi berlebih dirapikan)
 *
 * @param {string} raw
 * @returns {string}
 */
function normalizeNamaKey(raw) {
  return String(raw || '')
    .trim()
    .replace(/\s+/g, ' ')
    .toUpperCase();
}

// ─── Cache Plat (db/plat.json) ───────────────────────────────

function getCachedPlat(platNormalized) {
  const cache = readJsonFile('plat.json');
  return cache[platNormalized] || null;
}

function saveToCachePlat(platNormalized, data) {
  const cache = readJsonFile('plat.json');
  cache[platNormalized] = {
    ...data,
    cachedAt: new Date().toISOString(),
  };
  writeJsonFile('plat.json', cache);
}

// ─── Cache Nama (db/nama.json) ───────────────────────────────

/**
 * Cek apakah nama ada di cache
 * @param {string} nama - Nama yang sudah dinormalisasi (tanpa spasi, uppercase)
 * @returns {object|null} Object { total, data[] } atau null
 */
function getCachedNama(namaNormalized) {
  const cache = readJsonFile('nama.json');
  return cache[namaNormalized] || null;
}

/**
 * Simpan hasil pencarian nama ke cache
 * @param {string} namaNormalized - Nama yang sudah dinormalisasi
 * @param {object} result - { total, data[] } dari API
 */
/**
 * Batas jumlah data per entri cache nama. Provider bisa mengembalikan
 * daftar sangat panjang; menyimpan semuanya membuat db/nama.json
 * membengkak dan memperlambat setiap pembacaan.
 */
const MAKS_SIMPAN_NAMA = 1000;

function saveToCacheNama(namaNormalized, result) {
  const cache = readJsonFile('nama.json');

  const data = Array.isArray(result.data) ? result.data : [];
  const totalDariApi = Number(result.total);
  const total = Number.isFinite(totalDariApi) && totalDariApi > 0 ? totalDariApi : data.length;

  // Simpan hanya sebagian bila hasilnya sangat panjang.
  const dipotong = data.length > MAKS_SIMPAN_NAMA;
  const disimpan = dipotong ? data.slice(0, MAKS_SIMPAN_NAMA) : data;

  cache[namaNormalized] = {
    total,
    data: disimpan,
    // lengkap = provider mengirim SEMUA hasil DAN kita menyimpannya semua.
    // Entri yang tidak lengkap tidak boleh dipakai untuk menjawab
    // pencarian menyempit, karena bisa kehilangan orang.
    lengkap: !dipotong && total <= data.length,
    cachedAt: new Date().toISOString(),
  };
  writeJsonFile('nama.json', cache);
}

/**
 * Cari nama dari ISI cache, bukan hanya dari key query.
 *
 * Contoh kasus:
 *   Query "CHELSEA ALEA" pernah disimpan dan isinya:
 *     - CHELSEA ALEA NATALIE
 *     - CHELSEA ALEA PRIYATNO
 *   Saat user mencari "CHELSEA ALEA NATALIE", data itu sudah ada di
 *   cache sehingga TIDAK perlu menembak API lagi.
 *
 * ATURAN KELENGKAPAN HASIL
 * Cache hanya berisi orang yang pernah muncul pada pencarian sebelumnya,
 * jadi cache TIDAK selalu lengkap. Entri cache dengan key K hanya boleh
 * dipakai bila K adalah BAGIAN dari query (query menyempit):
 *
 *   K = "CHELSEA ALEA", query = "CHELSEA ALEA NATALIE"  -> K ⊂ query
 *     Semua orang yang mengandung query pasti juga mengandung K, jadi
 *     seluruh hasilnya sudah ada pada entri K. AMAN dipakai.
 *
 *   K = "CHELSEA ALEA", query = "CHELSEA"               -> query ⊂ K
 *     Orang bernama "CHELSEA BUNGA" mengandung query tetapi tidak
 *     mengandung K, sehingga bisa saja belum pernah tercache. TIDAK
 *     AMAN: kembalikan null agar handler menembak API.
 *
 * Hasil di-dedup berdasarkan NIK (atau nama + tanggal lahir bila NIK
 * kosong), karena satu orang bisa muncul di beberapa entri cache.
 * Nama yang persis sama dengan query ditampilkan lebih dulu.
 *
 * @param {string} query - Nama yang dicari (belum dinormalisasi)
 * @param {number} [minLength=3] - Panjang minimal untuk pencarian isi
 * @returns {{total: number, data: object[], cachedAt: string|null}|null}
 */
function cariNamaDiCache(query, minLength = 3) {
  const cache = readJsonFile('nama.json');
  const q = normalizeNamaKey(query);
  if (!q) return null;

  // 1. Key query persis (perilaku lama, paling cepat).
  if (cache[q]) return cache[q];

  // Query terlalu pendek -> jangan telusuri seluruh isi cache.
  if (q.length < minLength) return null;

  const kunciUnik = (item) => {
    const nik = String(item.nik || '').trim();
    if (nik) return `NIK:${nik}`;
    return `NM:${normalizeNamaKey(item.nama || '')}|${String(item.tanggal_lahir || '').trim()}`;
  };

  const hasil = new Map();
  let cachedAt = null;

  for (const [key, entry] of Object.entries(cache)) {
    if (!entry || !Array.isArray(entry.data)) continue;

    // Entri yang hasilnya terpotong (provider mem-paginate atau bot
    // membatasi penyimpanan) TIDAK lengkap, jadi tidak boleh dipakai.
    if (entry.lengkap === false) continue;

    // Hanya entri yang key-nya bagian dari query yang hasilnya lengkap.
    // Bila tidak ada satu pun, pencarian ini tidak boleh dijawab cache.
    const keyNormalized = normalizeNamaKey(key);
    if (!keyNormalized || !q.includes(keyNormalized)) continue;

    for (const item of entry.data) {
      if (!item) continue;

      const nama = normalizeNamaKey(item.nama || '');
      if (!nama || !nama.includes(q)) continue;

      const unik = kunciUnik(item);
      const persis = nama === q;
      const ada = hasil.get(unik);
      if (ada) {
        if (persis) ada.persis = true;
        continue;
      }

      hasil.set(unik, { item, persis });

      if (entry.cachedAt && (!cachedAt || entry.cachedAt > cachedAt)) {
        cachedAt = entry.cachedAt;
      }
    }
  }

  if (!hasil.size) return null;

  // Nama yang persis sama dengan query ditampilkan lebih dulu.
  const data = [...hasil.values()]
    .sort((a, b) => Number(b.persis) - Number(a.persis))
    .map((x) => x.item);

  return { total: data.length, data, cachedAt };
}

// ─── Cache Nik2kk (db/nik2kk.json) ───────────────────────────

/**
 * Cek apakah NIK ada di cache
 * @param {string} nikNormalized - NIK yang sudah dinormalisasi
 * @returns {object|null} Data NIK atau null
 */
function getCachedNik2kk(nikNormalized) {
  const cache = readJsonFile('nik2kk.json');
  return cache[nikNormalized] || null;
}

/**
 * Simpan hasil pencarian NIK ke cache
 * @param {string} nikNormalized - NIK yang sudah dinormalisasi
 * @param {object} data - Data dari API
 */
function saveToCacheNik2kk(nikNormalized, data) {
  const cache = readJsonFile('nik2kk.json');
  cache[nikNormalized] = {
    ...data,
    cachedAt: new Date().toISOString(),
  };
  writeJsonFile('nik2kk.json', cache);
}

// ─── Cache Nomor HP (db/nomor.json) ──────────────────────────

/**
 * Cek apakah nomor HP ada di cache
 * @param {string} nomorNormalized - Nomor yang sudah dinormalisasi
 * @returns {object|null} Data nomor atau null
 */
function getCachedNomor(nomorNormalized) {
  const cache = readJsonFile('nomor.json');
  return cache[nomorNormalized] || null;
}

/**
 * Simpan hasil pencarian nomor HP ke cache
 * @param {string} nomorNormalized - Nomor yang sudah dinormalisasi
 * @param {object} data - Data dari API
 */
function saveToCacheNomor(nomorNormalized, data) {
  const cache = readJsonFile('nomor.json');
  cache[nomorNormalized] = {
    ...data,
    cachedAt: new Date().toISOString(),
  };
  writeJsonFile('nomor.json', cache);
}


// ─── Cache KK (db/kk.json) ───────────────────────────────────

/**
 * Ambil data KK dari cache
 * @param {string} nokkNormalized - Nomor KK yang sudah dinormalisasi
 * @returns {object|null} Data KK (berisi kk_terbaru & kk_lama) atau null
 */
function getCachedKK(nokkNormalized) {
  const cache = readJsonFile('kk.json');
  return cache[nokkNormalized] || null;
}

/**
 * Simpan hasil pencarian KK ke cache.
 * Kedua bagian disimpan: kk_terbaru dan kk_lama.
 *
 * @param {string} nokkNormalized - Nomor KK yang sudah dinormalisasi
 * @param {object} data - { kk_terbaru, kk_lama }
 */
function saveToCacheKK(nokkNormalized, data) {
  const cache = readJsonFile('kk.json');
  cache[nokkNormalized] = {
    kk_terbaru: data.kk_terbaru || null,
    kk_lama: Array.isArray(data.kk_lama) ? data.kk_lama : [],
    cachedAt: new Date().toISOString(),
  };
  writeJsonFile('kk.json', cache);
}

module.exports = {
  setDbPath,
  normalizeKey,
  normalizePlatKey,
  normalizeNamaKey,
  // Plat
  getCachedPlat,
  saveToCachePlat,
  // Nama
  getCachedNama,
  saveToCacheNama,
  cariNamaDiCache,
  // Nik2kk
  getCachedNik2kk,
  saveToCacheNik2kk,
  // Nomor
  getCachedNomor,
  saveToCacheNomor,
  // KK
  getCachedKK,
  saveToCacheKK,
};