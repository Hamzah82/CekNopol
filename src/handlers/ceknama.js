/**
 * ceknama.js — Handler /ceknama <nama>
 */

const { formatError } = require('../utils/format');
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
// Satu halaman = 10 data dalam SATU pesan Telegram, lengkap dengan tombol
// Sebelumnya/Berikutnya. Saat tombol ditekan, pesan yang sama DIEDIT
// (bukan dikirim ulang), jadi terasa seperti membalik halaman buku.
//
// Telegram membatasi 4.096 karakter per pesan, jadi tiap data ditulis
// ringkas (semua field tetap ada). Bila satu halaman tetap kepanjangan,
// isinya dipecah ke beberapa pesan dan tombol ditaruh di pesan terakhir.
//
// Sesi tidak menyimpan data; hanya query. Data dibaca ulang dari cache
// setiap tombol ditekan, sehingga memori bot tetap kecil.
const PER_HALAMAN = 10;
const MAKS_PESAN = 3800;
const MAKS_SESI = 200;
const SESI_TTL_MS = 30 * 60 * 1000;

/** @type {Map<string, object>} id sesi -> info pencarian */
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
 * Simpan info pencarian untuk pagination.
 *
 * @param {number} userId
 * @param {string} query - Query asli (untuk cariNamaDiCache)
 * @param {string} normalized - Query ternormalisasi (untuk getCachedNama)
 * @param {{sumber?: 'api'|'cache'}} [meta]
 * @returns {string} id sesi
 */
function buatSesi(userId, query, normalized, meta = {}) {
  bersihkanSesi();

  const id = Math.random().toString(36).slice(2, 10);
  sesiHasil.set(id, {
    userId: Number(userId),
    query: String(query || ''),
    normalized: String(normalized || ''),
    sumber: meta.sumber || 'api',
    dibuat: Date.now(),
    sedangKirim: false,
    // id pesan tambahan bila satu halaman terpaksa dipecah
    pesanEkstra: [],
  });

  return id;
}

/**
 * Ambil data hasil dari cache untuk sesi ini.
 *
 * @param {object} sesi
 * @returns {{data: object[], totalProvider: number, cachedAt: string|null}}
 */
function dataSesi(sesi) {
  const entri =
    (sesi.normalized ? cache.getCachedNama(sesi.normalized) : null) ||
    cache.cariNamaDiCache(sesi.query);

  if (!entri || !Array.isArray(entri.data)) {
    return { data: [], totalProvider: 0, cachedAt: null };
  }

  const totalProvider = Number(entri.total);
  return {
    data: entri.data,
    totalProvider:
      Number.isFinite(totalProvider) && totalProvider > entri.data.length
        ? totalProvider
        : entri.data.length,
    cachedAt: entri.cachedAt || null,
  };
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
 * Format satu data secara ringkas (semua field tetap ada).
 *
 * Dipakai agar 10 data muat dalam satu pesan Telegram.
 *
 * @param {object} d
 * @param {number} no - nomor urut global
 * @returns {string}
 */
function formatRingkas(d, no) {
  const baris = [];

  baris.push(`<b>${no}. ${escapeHtml(d.nama || '-')}</b>`);
  baris.push(
    `NIK <code>${escapeHtml(d.nik || '-')}</code> • ` +
      `${escapeHtml(d.tanggal_lahir || '-')} • ` +
      `${escapeHtml(d.umur || '-')} th • ` +
      `${escapeHtml(d.jenis_kelamin || '-')}`
  );

  const lahirKerja = [];
  if (d.tempat_lahir) lahirKerja.push(`Lahir ${escapeHtml(d.tempat_lahir)}`);
  if (d.pekerjaan) lahirKerja.push(`Kerja ${escapeHtml(d.pekerjaan)}`);
  if (lahirKerja.length) baris.push(lahirKerja.join(' • '));

  if (d.alamat) baris.push(`Alamat ${escapeHtml(d.alamat)}`);

  const wilayah = [d.kecamatan, d.kab_kota, d.provinsi]
    .filter(Boolean)
    .map((x) => escapeHtml(x))
    .join(' • ');
  if (wilayah) baris.push(wilayah);

  const lain = [];
  if (d.noKK) lain.push(`KK <code>${escapeHtml(d.noKK)}</code>`);
  if (d.rt || d.rw) lain.push(`RT/RW ${escapeHtml(d.rt || '-')}/${escapeHtml(d.rw || '-')}`);
  if (lain.length) baris.push(lain.join(' • '));

  return baris.join('\n');
}

/**
 * Format satu data secara LENGKAP (tampilan kartu seperti versi lama).
 *
 * Dipakai bila halaman hanya berisi satu data: label panjang, semua field
 * ditampilkan (termasuk yang kosong sebagai "-"), dan ada pemisah bagian.
 *
 * @param {object} d
 * @returns {string}
 */
function formatLengkap(d) {
  const v = (x) => escapeHtml(x === undefined || x === null || x === '' ? '-' : x);
  const garis = '━━━━━━━━━━━━━━━━━━';

  return [
    '👤 <b>DATA KEPENDUDUKAN</b>',
    garis,
    `<b>NIK:</b> ${v(d.nik)}`,
    `<b>Nama:</b> ${v(d.nama)}`,
    `<b>Tgl Lahir:</b> ${v(d.tanggal_lahir)}`,
    `<b>Umur:</b> ${v(d.umur)}`,
    `<b>Jenis Kelamin:</b> ${v(d.jenis_kelamin)}`,
    `<b>Tempat Lahir:</b> ${v(d.tempat_lahir)}`,
    `<b>Pekerjaan:</b> ${v(d.pekerjaan)}`,
    '',
    '📍 <b>ALAMAT</b>',
    `<b>Alamat:</b> ${v(d.alamat)}`,
    `<b>Kecamatan:</b> ${v(d.kecamatan)}`,
    `<b>Kab/Kota:</b> ${v(d.kab_kota)}`,
    `<b>Provinsi:</b> ${v(d.provinsi)}`,
    '',
    '📋 <b>LAINNYA</b>',
    `<b>No. KK:</b> ${v(d.noKK)}`,
    `<b>RT:</b> ${v(d.rt)} / <b>RW:</b> ${v(d.rw)}`,
  ].join('\n');
}

/**
 * Susun isi satu halaman.
 *
 * Halaman yang hanya berisi satu data memakai kartu lengkap (seperti versi
 * lama), sedangkan halaman berisi banyak data memakai format ringkas agar
 * semuanya muat dalam satu pesan.
 *
 * @param {object} sesi
 * @param {number} halaman - 0-based
 * @param {number} totalHalaman
 * @param {object[]} bagian
 * @param {{mulai: number, total: number, totalProvider: number, cachedAt: string|null}} info
 * @returns {string}
 */
function susunTeksHalaman(sesi, halaman, totalHalaman, bagian, info) {
  const baris = [];

  baris.push(`📖 <b>HASIL "${escapeHtml(sesi.query)}"</b>`);

  if (bagian.length === 0) {
    baris.push('Tidak ada data untuk ditampilkan.');
    return baris.join('\n');
  }

  if (info.total === 1) {
    baris.push('✅ <b>1 data ditemukan</b>');
  } else {
    baris.push(
      `Halaman <b>${halaman + 1}</b>/<b>${totalHalaman}</b> • data ` +
        `<b>${(info.mulai + 1).toLocaleString('id-ID')}–${(info.mulai + bagian.length).toLocaleString(
          'id-ID'
        )}</b> dari <b>${info.total.toLocaleString('id-ID')}</b>`
    );
  }
  baris.push('');

  bagian.forEach((d, i) => {
    baris.push(bagian.length === 1 ? formatLengkap(d) : formatRingkas(d, info.mulai + i + 1));
    if (i < bagian.length - 1) baris.push('');
  });

  if (info.totalProvider > info.total) {
    baris.push('');
    baris.push(
      `⚠️ <i>Hanya ${info.total.toLocaleString('id-ID')} dari ${info.totalProvider.toLocaleString(
        'id-ID'
      )} data yang tersedia. Persempit nama untuk melihat sisanya.</i>`
    );
  }

  if (sesi.sumber === 'cache') {
    baris.push('');
    const waktu = info.cachedAt ? new Date(info.cachedAt).toLocaleString('id-ID') : 'cache lokal';
    baris.push(`📦 <i>Dari cache (${waktu})</i>`);
  }

  return baris.join('\n');
}

/**
 * Pecah teks panjang per baris agar tidak melewati batas Telegram.
 * Pemecahan di batas baris, jadi tag HTML tidak pernah terpotong.
 *
 * @param {string} teks
 * @param {number} [batas]
 * @returns {string[]}
 */
function pecahTeks(teks, batas = MAKS_PESAN) {
  if (teks.length <= batas) return [teks];

  const hasil = [];
  let kini = '';

  for (const baris of teks.split('\n')) {
    if (kini && kini.length + 1 + baris.length > batas) {
      hasil.push(kini);
      kini = baris;
      continue;
    }
    kini = kini ? kini + '\n' + baris : baris;
  }

  if (kini) hasil.push(kini);
  return hasil;
}

/**
 * Kirim satu halaman hasil.
 *
 * Saat `edit` benar (tombol ditekan), pesan yang diklik DIEDIT sehingga
 * tetap satu bubble — seperti membalik halaman buku.
 *
 * @param {import('telegraf').Context} ctx
 * @param {string} id - id sesi
 * @param {number} halaman - 0-based
 * @param {{edit?: boolean}} [opsi]
 * @returns {Promise<boolean>}
 */
async function kirimHalaman(ctx, id, halaman, { edit = false } = {}) {
  const sesi = ambilSesi(id);
  if (!sesi) return false;

  const { data, totalProvider, cachedAt } = dataSesi(sesi);
  const total = data.length;
  const totalHalaman = Math.max(1, Math.ceil(total / PER_HALAMAN));

  let p = Math.floor(Number(halaman));
  if (!Number.isFinite(p) || p < 0) p = 0;
  if (p > totalHalaman - 1) p = totalHalaman - 1;

  const mulai = p * PER_HALAMAN;
  const bagian = data.slice(mulai, mulai + PER_HALAMAN);

  const teks = susunTeksHalaman(sesi, p, totalHalaman, bagian, {
    mulai,
    total,
    totalProvider,
    cachedAt,
  });
  const keyboard = tombolHalaman(id, p, totalHalaman);
  const potongan = pecahTeks(teks);

  // Hapus pesan tambahan dari halaman sebelumnya (kasus teks kepanjangan).
  for (const mid of sesi.pesanEkstra || []) {
    ctx.telegram.deleteMessage(ctx.chat.id, mid).catch(() => {});
  }
  sesi.pesanEkstra = [];

  for (let i = 0; i < potongan.length; i++) {
    const terakhir = i === potongan.length - 1;
    const opsi = { parse_mode: 'HTML' };
    if (terakhir && keyboard) opsi.reply_markup = keyboard;

    if (i === 0 && edit) {
      try {
        await ctx.editMessageText(potongan[i], opsi);
      } catch (err) {
        if (!/message is not modified/i.test(err.message || '')) {
          const hasil = await sendSafe(ctx.telegram, ctx.chat.id, potongan[i], opsi);
          if (!terakhir && hasil.ok && hasil.message) {
            sesi.pesanEkstra.push(hasil.message.message_id);
          }
        }
      }
      continue;
    }

    const hasil = await sendSafe(ctx.telegram, ctx.chat.id, potongan[i], opsi);
    if (!terakhir && hasil.ok && hasil.message) {
      sesi.pesanEkstra.push(hasil.message.message_id);
    }
  }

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
      const idSesi = buatSesi(userId, nama, namaNormalized, { sumber: 'cache' });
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

    const idSesi = buatSesi(userId, nama, namaNormalized, { sumber: 'api' });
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
