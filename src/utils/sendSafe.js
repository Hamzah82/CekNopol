/**
 * sendSafe.js — Kirim pesan Telegram dengan jeda per chat + retry 429.
 *
 * Kenapa perlu:
 *  - Telegram membatasi sekitar 1 pesan/detik per chat dan 20 pesan/menit
 *    per grup. Melewatinya menghasilkan error 429.
 *  - Error 429 menyertakan parameters.retry_after. Tanpa retry, sisa data
 *    tidak terkirim padahal token user sudah dipotong.
 *
 * Semua pengiriman ke chat yang sama diserialkan lewat satu antrean, jadi
 * dua handler yang mengirim bersamaan tidak saling mendahului.
 */

const JEDA_DEFAULT_MS = 1100; // sedikit di atas batas 1 pesan/detik
const JEDA_GRUP_MS = 3100; // 20 pesan/menit = satu pesan tiap ~3 detik
const MAKS_PERCOBAAN = 3;

/** @type {Map<string, Promise<void>>} antrean per chat */
const rantai = new Map();

/** @type {Map<string, number>} waktu kirim terakhir per chat */
const terakhirKirim = new Map();

function tidur(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function kunciChat(chatId) {
  return String(chatId);
}

/**
 * Ambil kode error Telegram (TelegramError punya getter `code`).
 * @param {any} err
 * @returns {number|null}
 */
function kodeError(err) {
  if (!err) return null;
  if (typeof err.code === 'number') return err.code;
  if (err.response && typeof err.response.error_code === 'number') {
    return err.response.error_code;
  }
  return null;
}

/**
 * Ambil lama waktu tunggu dari error 429.
 * @param {any} err
 * @returns {number} detik (1..60)
 */
function ambilRetryAfter(err) {
  const params = err && (err.parameters || (err.response && err.response.parameters));
  const detik = params ? Number(params.retry_after) : NaN;
  if (Number.isFinite(detik) && detik > 0) return Math.min(detik, 60);
  return 1;
}

/**
 * Buang tag HTML sederhana untuk fallback teks biasa.
 * @param {string} teks
 * @returns {string}
 */
function tanpaHtml(teks) {
  return String(teks)
    .replace(/<[^>]*>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

async function tungguJeda(kunci, jedaMs) {
  const terakhir = terakhirKirim.get(kunci) || 0;
  const sisa = jedaMs - (Date.now() - terakhir);
  if (sisa > 0) await tidur(sisa);
  terakhirKirim.set(kunci, Date.now());
}

/**
 * Jalankan tugas setelah tugas sebelumnya untuk chat yang sama selesai.
 * @param {string} kunci
 * @param {() => Promise<any>} tugas
 * @returns {Promise<any>}
 */
function antre(kunci, tugas) {
  const sebelumnya = rantai.get(kunci) || Promise.resolve();
  const berikutnya = sebelumnya.then(tugas, tugas);
  const selesai = berikutnya.then(
    () => {},
    () => {}
  );

  rantai.set(kunci, selesai);
  selesai.then(() => {
    if (rantai.get(kunci) === selesai) rantai.delete(kunci);
  });

  return berikutnya;
}

/**
 * Kirim teks tanpa parse_mode (fallback saat HTML ditolak Telegram).
 * @returns {Promise<{ok: boolean, message?: object, error?: Error}>}
 */
async function kirimTeksBiasa(telegram, chatId, teks, opsi) {
  try {
    const pesan = await telegram.sendMessage(chatId, tanpaHtml(teks), opsi);
    return { ok: true, message: pesan };
  } catch (err) {
    console.error('[sendSafe] gagal kirim teks biasa:', kodeError(err), err && err.message);
    return { ok: false, error: err };
  }
}

/**
 * Kirim satu pesan dengan jeda per chat, retry 429, dan fallback HTML.
 *
 * Tidak pernah melempar error: kegagalan dikembalikan sebagai
 * `{ ok: false, error }` agar alur pemanggil tidak ikut mati.
 *
 * @param {object} telegram - ctx.telegram
 * @param {number|string} chatId
 * @param {string} teks
 * @param {object} [opsi] - Opsi sendMessage (parse_mode, reply_markup, ...)
 * @param {{jedaMs?: number}} [pengaturan]
 * @returns {Promise<{ok: boolean, message?: object, error?: Error}>}
 */
async function sendSafe(telegram, chatId, teks, opsi = {}, pengaturan = {}) {
  const jedaMs = Number(pengaturan.jedaMs) > 0 ? Number(pengaturan.jedaMs) : JEDA_DEFAULT_MS;
  const kunci = kunciChat(chatId);

  return antre(kunci, async () => {
    let opsiKini = { ...opsi };

    for (let percobaan = 0; percobaan <= MAKS_PERCOBAAN; percobaan++) {
      await tungguJeda(kunci, jedaMs);

      try {
        const pesan = await telegram.sendMessage(chatId, teks, opsiKini);
        return { ok: true, message: pesan };
      } catch (err) {
        const kode = kodeError(err);

        // 429: hormati retry_after, lalu ulangi.
        if (kode === 429) {
          const detik = ambilRetryAfter(err);
          console.error(`[sendSafe] kena 429, tunggu ${detik} detik lalu ulangi.`);
          await tidur(detik * 1000);
          continue;
        }

        // 400 karena HTML tidak valid: kirim ulang sebagai teks biasa.
        if (kode === 400 && opsiKini.parse_mode) {
          console.error('[sendSafe] 400, coba kirim tanpa HTML:', err.message);
          opsiKini = { ...opsiKini };
          delete opsiKini.parse_mode;
          return kirimTeksBiasa(telegram, chatId, teks, opsiKini);
        }

        console.error('[sendSafe] gagal kirim:', kode, err && err.message);
        return { ok: false, error: err };
      }
    }

    return { ok: false, error: new Error('Batas percobaan kirim habis') };
  });
}

module.exports = { sendSafe, JEDA_DEFAULT_MS, JEDA_GRUP_MS };
