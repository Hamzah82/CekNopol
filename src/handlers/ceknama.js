/**
 * ceknama.js — Handler /ceknama <nama>
 */

const { formatNama, formatError } = require('../utils/format');
const tokenManager = require('../services/tokenManager');
const cache = require('../services/cache');
const api = require('../services/api');
const refundService = require('../services/refundService');
const priceService = require('../services/priceService');
const logService = require('../services/logService');
const cooldownService = require('../services/cooldownService');
const serviceToggle = require('../services/serviceToggle');
const { sendLoading, clearLoading } = require('../utils/loading');
const { sendSafe } = require('../utils/sendSafe');

/** @type {number[]} */
let setupAdminIds = [];

// ─── Batas output & sesi halaman ─────────────────────────────
//
// Telegram membatasi ~1 pesan/detik per chat, sedangkan handler Telegraf
// diputus setelah 90 detik. Karena itu hasil TIDAK dikirim seluruhnya:
// 10 data per halaman, maksimal 10 halaman (100 data). Sisa data tetap
// tersimpan di cache dan bisa dilihat dengan mempersempit nama —
// pencarian menyempit selalu cache hit, jadi tidak menembak API lagi.
const PER_HALAMAN = 10;
const MAKS_HALAMAN = 10;
const MAKS_SESI = 200;
const SESI_TTL_MS = 30 * 60 * 1000;

/** @type {Map<string, object>} id sesi -> data halaman */
const sesiHasil = new Map();

/**
 * Escape karakter HTML.
 * @param {string} str
 * @returns {string}
 */
function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Inisialisasi admin IDs dari setup.json (main admin)
 * @param {number[]} ids
 */
function initSetupAdmins(ids) {
  setupAdminIds = ids || [];
}

/**
 * Cek apakah user adalah main admin (dari setup.json)
 * @param {number} userId
 * @returns {boolean}
 */
function isMainAdmin(userId) {
  return setupAdminIds.includes(Number(userId));
}

/**
 * Hapus sesi kedaluwarsa dan jaga jumlah sesi tetap terbatas.
 */
function bersihkanSesi() {
  const batas = Date.now() - SESI_TTL_MS;

  for (const [id, sesi] of sesiHasil) {
    if (sesi.dibuat < batas) sesiHasil.delete(id);
  }

  // Map menyimpan urutan insert, jadi yang pertama adalah yang terlama.
  while (sesiHasil.size > MAKS_SESI) {
    const idTerlama = sesiHasil.keys().next().value;
    if (idTerlama === undefined) break;
    sesiHasil.delete(idTerlama);
  }
}

/**
 * Ambil sesi yang masih berlaku.
 * @param {string} id
 * @returns {object|null}
 */
function ambilSesi(id) {
  const sesi = sesiHasil.get(id);
  if (!sesi) return null;

  if (Date.now() - sesi.dibuat > SESI_TTL_MS) {
    sesiHasil.delete(id);
    return null;
  }

  return sesi;
}

/**
 * Simpan hasil pencarian untuk pagination.
 *
 * Hanya sebagian data yang disimpan di memori (maksimal 10 halaman),
 * karena sesi bisa bertahan 30 menit dan jumlah user tidak terbatas.
 *
 * @param {number} userId
 * @param {string} query
 * @param {object[]} data
 * @param {number} totalProvider - total menurut API/provider
 * @param {{sumber?: 'api'|'cache', cachedAt?: string|null}} [meta]
 * @returns {string} id sesi
 */
function buatSesi(userId, query, data, totalProvider, meta = {}) {
  bersihkanSesi();

  const items = Array.isArray(data) ? data : [];
  const total = items.length;
  const angkaTotal = Number(totalProvider);

  const id = Math.random().toString(36).slice(2, 10);
  sesiHasil.set(id, {
    userId: Number(userId),
    query: String(query || ''),
    items: items.slice(0, PER_HALAMAN * MAKS_HALAMAN),
    total,
    totalProvider: Number.isFinite(angkaTotal) && angkaTotal > total ? angkaTotal : total,
    sumber: meta.sumber || 'api',
    cachedAt: meta.cachedAt || null,
    dibuat: Date.now(),
    sedangKirim: false,
  });

  return id;
}

/**
 * Tombol navigasi halaman.
 * @param {string} id
 * @param {number} halaman - 0-based
 * @param {number} totalHalaman
 * @returns {object|null}
 */
function tombolHalaman(id, halaman, totalHalaman) {
  const baris = [];

  if (halaman > 0) {
    baris.push({ text: '◀ Sebelumnya', callback_data: `nm:${id}:${halaman - 1}` });
  }
  if (halaman < totalHalaman - 1) {
    baris.push({ text: 'Berikutnya ▶', callback_data: `nm:${id}:${halaman + 1}` });
  }

  return baris.length ? { inline_keyboard: [baris] } : null;
}

/**
 * Susun teks ringkasan satu halaman.
 * @param {object} sesi
 * @param {number} halaman - 0-based
 * @param {number} totalHalaman
 * @param {number} mulai - indeks data pertama (0-based)
 * @param {number} jumlah - jumlah data pada halaman ini
 * @returns {string}
 */
function ringkasanHalaman(sesi, halaman, totalHalaman, mulai, jumlah) {
  const baris = [];

  if (jumlah === 0) {
    baris.push('🔍 <b>Tidak ada data untuk ditampilkan.</b>');
  } else {
    baris.push(`📊 <b>Hasil "${escapeHtml(sesi.query)}"</b>`);
    baris.push(
      `Menampilkan <b>${(mulai + 1).toLocaleString('id-ID')}–${(mulai + jumlah).toLocaleString(
        'id-ID'
      )}</b> dari <b>${sesi.total.toLocaleString('id-ID')}</b> data.`
    );
  }

  if (sesi.totalProvider > sesi.total) {
    baris.push(
      `⚠️ <i>Provider hanya mengembalikan ${sesi.total.toLocaleString(
        'id-ID'
      )} dari ${sesi.totalProvider.toLocaleString('id-ID')} data.</i>`
    );
  }

  if (sesi.total > sesi.items.length) {
    baris.push(
      `ℹ️ <i>Hanya ${sesi.items.length} data pertama yang bisa ditampilkan. ` +
        `Persempit nama untuk melihat sisanya.</i>`
    );
  }

  if (sesi.sumber === 'cache') {
    const waktu = sesi.cachedAt ? new Date(sesi.cachedAt).toLocaleString('id-ID') : 'cache lokal';
    baris.push(`📦 <i>Dari cache (${waktu})</i>`);
  }

  if (jumlah > 0) {
    baris.push(`📄 Halaman <b>${halaman + 1}</b> / <b>${totalHalaman}</b>`);
  }

  return baris.join('\n');
}

/**
 * Kirim satu halaman hasil (maksimal PER_HALAMAN data + ringkasan).
 *
 * @param {import('telegraf').Context} ctx
 * @param {string} id - id sesi
 * @param {number} halaman - 0-based
 * @param {{edit?: boolean}} [opsi] - edit=true untuk memperbarui pesan ringkasan
 * @returns {Promise<boolean>}
 */
async function kirimHalaman(ctx, id, halaman, { edit = false } = {}) {
  const sesi = ambilSesi(id);
  if (!sesi) return false;

  const totalHalaman = Math.max(1, Math.ceil(sesi.items.length / PER_HALAMAN));

  let p = Math.floor(Number(halaman));
  if (!Number.isFinite(p) || p < 0) p = 0;
  if (p > totalHalaman - 1) p = totalHalaman - 1;

  const mulai = p * PER_HALAMAN;
  const bagian = sesi.items.slice(mulai, mulai + PER_HALAMAN);

  for (const item of bagian) {
    await sendSafe(ctx.telegram, ctx.chat.id, formatNama(item), { parse_mode: 'HTML' });
  }

  const teks = ringkasanHalaman(sesi, p, totalHalaman, mulai, bagian.length);
  const keyboard = tombolHalaman(id, p, totalHalaman);

  const opsi = { parse_mode: 'HTML' };
  if (keyboard) opsi.reply_markup = keyboard;

  if (edit) {
    try {
      await ctx.editMessageText(teks, opsi);
      return true;
    } catch (err) {
      if (/message is not modified/i.test(err.message || '')) return true;
      // Pesan lama tidak bisa diedit (mis. sudah dihapus) -> kirim baru.
      await sendSafe(ctx.telegram, ctx.chat.id, teks, opsi);
      return true;
    }
  }

  await sendSafe(ctx.telegram, ctx.chat.id, teks, opsi);
  return true;
}

/**
 * Register handler /ceknama
 * @param {import('telegraf').Telegraf} bot - Instance Telegraf
 */
function register(bot) {
  bot.command('ceknama', async (ctx) => {
    const userId = ctx.from.id;

    // Extract nama dari argumen command
    const nama = ctx.message.text.replace(/^\/ceknama(@\w+)?\s*/, '').trim();

    // ─── Toggle layanan: enable / disable (main admin) ──────
    if (/^(enable|disable)(\s|$)/i.test(nama)) {
      if (!isMainAdmin(userId)) {
        return; // bukan admin -> diam total, tanpa jejak
      }

      const aksi = nama.toLowerCase().startsWith('enable') ? true : false;
      const hasil = serviceToggle.setEnabled('ceknama', aksi);

      if (!hasil.success) {
        ctx.reply(formatError(hasil.error), { parse_mode: 'HTML' });
        return;
      }

      ctx.reply(
        (aksi ? '✅' : '🚫') +
          ` <b>Layanan nama ${aksi ? 'DIAKTIFKAN' : 'DIMATIKAN'}</b>\n\n` +
          `Command: <code>/ceknama</code>\n` +
          `<i>${aksi ? 'User sudah bisa memakai lagi.' : 'User tidak akan mendapat balasan apa pun.'}</i>`,
        { parse_mode: 'HTML' }
      );
      return;
    }


    // SETPRICE_BLOCK
    if (/^setprice(\s|$)/i.test(nama)) {
      if (!isMainAdmin(userId)) {
        ctx.reply(formatError('Hanya <b>main admin</b> yang bisa mengatur harga layanan.'), { parse_mode: 'HTML' });
        return;
      }

      const nominalRaw = nama.replace(/^setprice/i, '').trim();
      const current = priceService.getPrice('ceknama');

      if (!nominalRaw) {
        ctx.reply(
          `⚙️ <b>Harga /ceknama</b>\n\n` +
            `Harga saat ini: <b>${current}</b> token\n\n` +
            `Gunakan: <code>/ceknama setprice &lt;jumlah token&gt;</code>\n` +
            `Contoh: <code>/ceknama setprice 2</code>`,
          { parse_mode: 'HTML' }
        );
        return;
      }

      const result = priceService.setPrice('ceknama', nominalRaw);
      if (!result.success) {
        ctx.reply(formatError(result.error), { parse_mode: 'HTML' });
        return;
      }

      ctx.reply(
        `✅ <b>Harga ceknama diperbarui</b>\n\n` +
          `Harga lama: ${current} token\n` +
          `Harga baru: <b>${result.price}</b> token\n\n` +
          `<i>Berlaku untuk pemakaian /ceknama berikutnya.</i>`,
        { parse_mode: 'HTML' }
      );
      return;
    }

    // ─── Layanan mati -> user biasa DIAM TOTAL (tanpa jejak) ───
    if (!serviceToggle.isEnabled('ceknama') && !isMainAdmin(userId)) {
      return;
    }

    // 1. Validasi input tidak kosong
    if (!nama) {
      ctx.reply(formatError('Masukkan nama yang ingin dicari.\n\nContoh: /ceknama JANICE'), {
        parse_mode: 'HTML',
      });
      return;
    }

    // Anti-spam: batasi 1 permintaan per user tiap 10 detik
    const cd = cooldownService.check(userId);
    if (cd.blocked) {
      ctx.reply(
        formatError(
          `Terlalu cepat.

` +
            `Tunggu <b>${cd.remaining} detik</b> lagi sebelum memakai layanan berikutnya.`
        ),
        { parse_mode: 'HTML' }
      );
      return;
    }

    // Cek saldo token (harga sesuai layanan).
    // Main admin dikecualikan: fitur tetap bisa dipakai walau saldo
    // tidak cukup, tetapi token tetap dipotong (boleh minus).
    const price = priceService.getPrice('ceknama');
    const isMain = isMainAdmin(userId);
    const balance = tokenManager.getTokenBalance(userId);
    if (!isMain && balance < price) {
      ctx.reply(
        formatError(
          `Saldo token tidak mencukupi.

` +
            `Harga layanan ini: <b>${price}</b> token
` +
            `Saldo kamu: <b>${balance}</b> token

` +
            `Top-up dengan <code>/buy &lt;jumlah&gt;</code>`
        ),
        { parse_mode: 'HTML' }
      );
      return;
    }

    // Saldo cukup — tandai cooldown
    cooldownService.mark(userId);

    // 3. Normalisasi nama (hapus spasi, uppercase)
    // Nama: kapital disamakan, tetapi spasi tetap dipertahankan
    const namaNormalized = cache.normalizeNamaKey(nama);

    // Kirim pesan loading (dihapus setelah selesai)
    const loader = await sendLoading(ctx);

    // 4. Cek cache lokal dulu.
    //    a) Key query persis (perilaku lama).
    //    b) Bila tidak ada, telusuri ISI cache: nama lengkap yang
    //       pernah muncul pada hasil pencarian sebelumnya. Contoh:
    //       query "CHELSEA ALEA" menyimpan "CHELSEA ALEA NATALIE",
    //       maka mencari "CHELSEA ALEA NATALIE" tidak menembak API.
    //    c) Pencarian yang MELEBAR (mis. "CHELSEA" padahal cache hanya
    //       punya "CHELSEA ALEA") sengaja TIDAK dijawab cache, karena
    //       hasilnya bisa tidak lengkap. cariNamaDiCache() mengembalikan
    //       null dan alur berlanjut ke API.
    const cachedData = cache.getCachedNama(namaNormalized) || cache.cariNamaDiCache(nama);

    if (cachedData) {
      await clearLoading(loader, ctx);
      // Cache HIT → token (sesuai harga layanan) dialihkan dari user ke main admin + notifikasi
      const dataList = Array.isArray(cachedData.data) ? cachedData.data : [];
      const idSesi = buatSesi(userId, nama, dataList, cachedData.total, {
        sumber: 'cache',
        cachedAt: cachedData.cachedAt,
      });
      await kirimHalaman(ctx, idSesi, 0);

      const { recipientId, notification } = refundService.transferCacheToken({
        userId,
        amount: price,
        command: '/ceknama',
        query: nama,
      });
      if (recipientId !== null) {
        ctx.telegram.sendMessage(recipientId, notification, { parse_mode: 'HTML' }).catch(() => {});
      }

      // Log ke grup (tanpa hasil pencarian)
      logService.sendLog(ctx.telegram, {
        userId,
        username: ctx.from.username || '',
        fullName: [ctx.from.first_name, ctx.from.last_name].filter(Boolean).join(' '),
        service: 'Cek Nama',
        serviceKey: 'ceknama',
        command: '/ceknama',
        query: String(nama),
        cost: price,
        source: 'cache',
      }).catch(() => {});
      return;
    }

    // 5. Cache MISS → tembak API eksternal
    const result = await api.cekNama(nama);

    if (!result.success) {
      // API gagal atau data tidak ditemukan → JANGAN kurangi token
      // Log percobaan gagal (biaya tetap ditulis sesuai harga layanan)
      logService.sendLog(ctx.telegram, {
        userId,
        username: ctx.from.username || '',
        fullName: [ctx.from.first_name, ctx.from.last_name].filter(Boolean).join(' '),
        service: 'Cek Nama',
        serviceKey: 'ceknama',
        command: '/ceknama',
        query: String(nama),
        cost: price,
        source: 'gagal',
        tokensRemaining: result.tokensRemaining,
      }).catch(() => {});

      await clearLoading(loader, ctx);

      ctx.reply(formatError(result.error || 'Data tidak ditemukan.'), {
        parse_mode: 'HTML',
      });
      return;
    }

    // 6. API sukses → kurangi token, simpan ke cache, kirim data
    await clearLoading(loader, ctx);
    tokenManager.chargeToken(userId, price, isMain);

    // Log ke grup (tanpa hasil pencarian)
    logService.sendLog(ctx.telegram, {
      userId,
      username: ctx.from.username || '',
      fullName: [ctx.from.first_name, ctx.from.last_name].filter(Boolean).join(' '),
      service: 'Cek Nama',
      serviceKey: 'ceknama',
      command: '/ceknama',
      query: String(nama),
      cost: price,
      source: 'sukses',
      tokensRemaining: result.tokensRemaining,
    }).catch(() => {});
    cache.saveToCacheNama(namaNormalized, { total: result.total, data: result.data });

    const idSesi = buatSesi(userId, nama, result.data, result.total, { sumber: 'api' });
    await kirimHalaman(ctx, idSesi, 0);
  });

  // ─── Tombol navigasi halaman /ceknama ─────────────────────
  bot.action(/^nm:([a-z0-9]+):(\d+)$/, async (ctx) => {
    const id = ctx.match[1];
    const halaman = parseInt(ctx.match[2], 10) || 0;
    const sesi = ambilSesi(id);

    if (!sesi) {
      await ctx
        .answerCbQuery('Sesi sudah kedaluwarsa. Kirim ulang /ceknama <nama>.', { show_alert: true })
        .catch(() => {});
      return;
    }

    if (sesi.userId !== ctx.from.id) {
      await ctx.answerCbQuery('Ini bukan pencarian kamu.', { show_alert: true }).catch(() => {});
      return;
    }

    if (sesi.sedangKirim) {
      await ctx.answerCbQuery('Sedang mengirim halaman lain…').catch(() => {});
      return;
    }

    sesi.sedangKirim = true;
    await ctx.answerCbQuery().catch(() => {});

    try {
      await kirimHalaman(ctx, id, halaman, { edit: true });
    } finally {
      sesi.sedangKirim = false;
    }
  });
}

module.exports = { register, initSetupAdmins };
