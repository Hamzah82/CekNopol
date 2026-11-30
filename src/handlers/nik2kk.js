/**
 * nik2kk.js — Handler /nik2kk <NIK>
 * Mencari data kependudukan berdasarkan NIK 16 digit
 */

const { formatNik2kk, formatError } = require('../utils/format');
const tokenManager = require('../services/tokenManager');
const cache = require('../services/cache');
const api = require('../services/api');
const refundService = require('../services/refundService');
const priceService = require('../services/priceService');
const logService = require('../services/logService');
const cooldownService = require('../services/cooldownService');
const serviceToggle = require('../services/serviceToggle');
const { sendLoading, clearLoading } = require('../utils/loading');

// Regex validasi NIK: 16 digit angka
const NIK_REGEX = /^\d{16}$/;

/** @type {number[]} */
let setupAdminIds = [];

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
 * Register handler /nik2kk
 * @param {import('telegraf').Telegraf} bot - Instance Telegraf
 */
function register(bot) {
  bot.command('nik2kk', async (ctx) => {
    const userId = ctx.from.id;

    // Extract NIK dari argumen command
    const nik = ctx.message.text.replace(/^\/nik2kk(@\w+)?\s*/, '').trim();

    // ─── Toggle layanan: enable / disable (main admin) ──────
    if (/^(enable|disable)(\s|$)/i.test(nik)) {
      if (!isMainAdmin(userId)) {
        return; // bukan admin -> diam total, tanpa jejak
      }

      const aksi = nik.toLowerCase().startsWith('enable') ? true : false;
      const hasil = serviceToggle.setEnabled('nik2kk', aksi);

      if (!hasil.success) {
        ctx.reply(formatError(hasil.error), { parse_mode: 'HTML' });
        return;
      }

      ctx.reply(
        (aksi ? '✅' : '🚫') +
          ` <b>Layanan NIK ${aksi ? 'DIAKTIFKAN' : 'DIMATIKAN'}</b>\n\n` +
          `Command: <code>/nik2kk</code>\n` +
          `<i>${aksi ? 'User sudah bisa memakai lagi.' : 'User tidak akan mendapat balasan apa pun.'}</i>`,
        { parse_mode: 'HTML' }
      );
      return;
    }


    // SETPRICE_BLOCK
    if (/^setprice(\s|$)/i.test(nik)) {
      if (!isMainAdmin(userId)) {
        ctx.reply(formatError('Hanya <b>main admin</b> yang bisa mengatur harga layanan.'), { parse_mode: 'HTML' });
        return;
      }

      const nominalRaw = nik.replace(/^setprice/i, '').trim();
      const current = priceService.getPrice('nik2kk');

      if (!nominalRaw) {
        ctx.reply(
          `⚙️ <b>Harga /nik2kk</b>\n\n` +
            `Harga saat ini: <b>${current}</b> token\n\n` +
            `Gunakan: <code>/nik2kk setprice &lt;jumlah token&gt;</code>\n` +
            `Contoh: <code>/nik2kk setprice 2</code>`,
          { parse_mode: 'HTML' }
        );
        return;
      }

      const result = priceService.setPrice('nik2kk', nominalRaw);
      if (!result.success) {
        ctx.reply(formatError(result.error), { parse_mode: 'HTML' });
        return;
      }

      ctx.reply(
        `✅ <b>Harga nik2kk diperbarui</b>\n\n` +
          `Harga lama: ${current} token\n` +
          `Harga baru: <b>${result.price}</b> token\n\n` +
          `<i>Berlaku untuk pemakaian /nik2kk berikutnya.</i>`,
        { parse_mode: 'HTML' }
      );
      return;
    }

    // ─── Layanan mati -> user biasa DIAM TOTAL (tanpa jejak) ───
    if (!serviceToggle.isEnabled('nik2kk') && !isMainAdmin(userId)) {
      return;
    }

    // 1. Validasi input tidak kosong
    if (!nik) {
      ctx.reply(formatError('Masukkan NIK 16 digit.\n\nContoh: /nik2kk 127703XXXXXXX006'), {
        parse_mode: 'HTML',
      });
      return;
    }

    // 2. Validasi format NIK (harus 16 digit angka)
    if (!NIK_REGEX.test(nik)) {
      ctx.reply(formatError('Format NIK tidak valid. NIK harus 16 digit angka.\n\nContoh: /nik2kk 127703XXXXXXX006'), {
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
    const price = priceService.getPrice('nik2kk');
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

    // Kirim pesan loading (dihapus setelah selesai)
    const loader = await sendLoading(ctx);

    // 4. Cek cache lokal dulu
    const cachedData = cache.getCachedNik2kk(nik);

    if (cachedData) {
      await clearLoading(loader, ctx);
      // Cache HIT → token (sesuai harga layanan) dialihkan dari user ke main admin + notifikasi
      const formatted = formatNik2kk(cachedData);
      ctx.reply(formatted, { parse_mode: 'HTML' });

      const { recipientId, notification } = refundService.transferCacheToken({
        userId,
        amount: price,
        command: '/nik2kk',
        query: nik,
      });
      if (recipientId !== null) {
        ctx.telegram.sendMessage(recipientId, notification, { parse_mode: 'HTML' }).catch(() => {});
      }

      // Log ke grup (tanpa hasil pencarian)
      logService.sendLog(ctx.telegram, {
        userId,
        username: ctx.from.username || '',
        fullName: [ctx.from.first_name, ctx.from.last_name].filter(Boolean).join(' '),
        service: 'NIK ke KK',
        serviceKey: 'nik2kk',
        command: '/nik2kk',
        query: String(nik),
        cost: price,
        source: 'cache',
      }).catch(() => {});
      return;
    }

    // 5. Cache MISS → tembak API eksternal
    const result = await api.cekNik2kk(nik);

    if (!result.success) {
      // API gagal atau data tidak ditemukan → JANGAN kurangi token
      // Log percobaan gagal (biaya tetap ditulis sesuai harga layanan)
      logService.sendLog(ctx.telegram, {
        userId,
        username: ctx.from.username || '',
        fullName: [ctx.from.first_name, ctx.from.last_name].filter(Boolean).join(' '),
        service: 'NIK ke KK',
        serviceKey: 'nik2kk',
        command: '/nik2kk',
        query: String(nik),
        cost: price,
        source: 'gagal',
        tokensRemaining: result.tokensRemaining,
      }).catch(() => {});

      await clearLoading(loader, ctx);

      ctx.reply(formatError(result.error || 'Data NIK tidak ditemukan.'), {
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
      service: 'NIK ke KK',
      serviceKey: 'nik2kk',
      command: '/nik2kk',
      query: String(nik),
      cost: price,
      source: 'sukses',
      tokensRemaining: result.tokensRemaining,
    }).catch(() => {});
    cache.saveToCacheNik2kk(nik, result.data);

    const formatted = formatNik2kk(result.data);
    ctx.reply(formatted, { parse_mode: 'HTML' });
  });
}

module.exports = { register, initSetupAdmins };