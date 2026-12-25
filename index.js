import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  downloadMediaMessage,
  generateWAMessageFromContent,
  prepareWAMessageMedia,
  proto
} from '@whiskeysockets/baileys';
import pino from 'pino';
import sharp from 'sharp';
import ffmpeg from 'fluent-ffmpeg';
import ffmpegPath from 'ffmpeg-static';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { evaluate } from 'mathjs';
import { Sticker, patchBaileysProto } from 'wa-sticker-formatter';

// Tambahkan dukungan protokol Sound Sticker WhatsApp pada skema Baileys.
patchBaileysProto(proto);

if (ffmpegPath) ffmpeg.setFfmpegPath(ffmpegPath);

const PREFIX = process.env.PREFIX || '.';
const WHATSAPP_NUMBER = (process.env.WHATSAPP_NUMBER || '').replace(/\D/g, '');
const OWNER_NUMBER = (process.env.OWNER_NUMBER || WHATSAPP_NUMBER).replace(/\D/g, '');
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';
const DATA_DIR = process.env.DATA_DIR || './data';
const AUTH_DIR = process.env.AUTH_DIR || './auth_info';
const DB_FILE = path.join(DATA_DIR, 'ian-data.json');
const START_TIME = Date.now();
const sleep = ms => new Promise(r => setTimeout(r, ms));
const rand = (min, max) => crypto.randomInt(min, max + 1);
const pick = a => a[rand(0, a.length - 1)];
const digits = jid => (jid || '').split('@')[0].split(':')[0].replace(/\D/g, '');
const isGroup = jid => jid?.endsWith('@g.us');
const isOwner = jid => !!OWNER_NUMBER && digits(jid) === OWNER_NUMBER;
const fmt = n => Number(n || 0).toLocaleString('id-ID');
const uptime = () => {
  const s = Math.floor((Date.now() - START_TIME) / 1000);
  return `${Math.floor(s / 86400)}h ${Math.floor(s % 86400 / 3600)}j ${Math.floor(s % 3600 / 60)}m`;
};

let sock;
let db = { users: {}, groups: {}, settings: { maintenance: false } };
let reconnecting = false;
let shuttingDown = false;
const games = new Map();
const mafiaGames = new Map();
const antiSpam = new Map();

const COMMANDS = [
  'menu','ian','ping','runtime','time','date','botinfo',
  'ai','ask','summarize','translate','grammar','caption','motivation',
  'tebak','suit','kuis','dice','coinflip','riddle','jawab','mafia',
  'daily','balance','bank','deposit','withdraw','transfer','leaderboard',
  'groupinfo','tagall','hidetag','admins','rules','setrules','welcome','antilink','kick',
  'sticker','toimg','stikeraudio','qrtext',
  'calc','password','reverse','base64enc','base64dec','uuid',
  'maintenance','backupinfo','restart'
];

function getUser(id) {
  return db.users[id] ||= { money: 0, bank: 0, xp: 0, level: 1, lastDaily: 0 };
}
function getGroup(id) {
  return db.groups[id] ||= { welcome: false, antilink: false, rules: 'Belum ada aturan grup.' };
}
async function saveDB() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  const tmp = DB_FILE + '.tmp';
  await fs.writeFile(tmp, JSON.stringify(db, null, 2));
  await fs.rename(tmp, DB_FILE);
}
async function loadDB() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  try {
    db = JSON.parse(await fs.readFile(DB_FILE, 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  db.users ||= {}; db.groups ||= {}; db.settings ||= { maintenance: false };
}
function textOf(m) {
  const x = m?.message || {};
  return (x.conversation || x.extendedTextMessage?.text ||
    x.imageMessage?.caption || x.videoMessage?.caption ||
    x.documentMessage?.caption || '').trim();
}
function quotedOf(m) {
  const c = m?.message?.extendedTextMessage?.contextInfo;
  if (!c?.quotedMessage) return null;
  return { key: { remoteJid: m.key.remoteJid, id: c.stanzaId, participant: c.participant }, message: c.quotedMessage };
}
function mentionsOf(m) {
  return m?.message?.extendedTextMessage?.contextInfo?.mentionedJid || [];
}
function parse(body) {
  const clean = String(body || '').trim();
  if (!clean) return { command: '', args: [], input: '', hasPrefix: false };
  const hasPrefix = clean.startsWith(PREFIX);
  const source = hasPrefix ? clean.slice(PREFIX.length).trim() : clean;
  const parts = source.split(/\s+/);
  const command = (parts.shift() || '').toLowerCase();
  // Perintah yang dikenal bisa dipakai tanpa titik maupun dengan prefix.
  if (!hasPrefix && !COMMANDS.includes(command)) {
    return { command: '', args: [], input: '', hasPrefix: false };
  }
  return { command, args: parts, input: parts.join(' '), hasPrefix };
}
function levelFor(xp) { return Math.floor(Math.sqrt(Math.max(0, xp) / 100)) + 1; }
function addXP(user, n = 2) {
  user.xp += n;
  const next = levelFor(user.xp);
  if (next > user.level) { user.level = next; return true; }
  return false;
}
async function mediaBuffer(m) {
  return downloadMediaMessage(m, 'buffer', {}, {
    logger: pino({ level: 'silent' }),
    reuploadRequest: sock.updateMediaMessage
  });
}
async function askAI(prompt) {
  if (!GEMINI_API_KEY) throw new Error('AI belum aktif. Isi GEMINI_API_KEY di Railway Variables.');
  const response = await fetch(
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': GEMINI_API_KEY },
      body: JSON.stringify({ contents: [{ parts: [{ text: `Jawab dalam bahasa Indonesia dengan jelas dan ramah.\n\n${prompt}` }] }] })
    }
  );
  const data = await response.json();
  if (!response.ok) throw new Error(data?.error?.message || 'Permintaan AI gagal.');
  return data?.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('') || 'AI tidak memberikan jawaban.';
}
function menu() {
  const sections = {
    'UMUM': COMMANDS.slice(0, 6),
    'AI': COMMANDS.slice(6, 13),
    'GAME': COMMANDS.slice(13, 21),
    'EKONOMI': COMMANDS.slice(21, 28),
    'GRUP': COMMANDS.slice(28, 37),
    'MEDIA': COMMANDS.slice(37, 41),
    'TOOLS': COMMANDS.slice(41, 47),
    'OWNER': COMMANDS.slice(47)
  };
  return `╭━━〔 🤖 IAN BOT V6 〕━━╮\n│ Prefix: ${PREFIX}\n│ Fitur: 50\n│ Uptime: ${uptime()}\n${Object.entries(sections).map(([k,v]) => `├─〔 ${k} 〕\n${v.map(c => `│ ${PREFIX}${c}`).join('\n')}`).join('\n')}\n╰━━━━━━━━━━━━━━━━━━╯`;
}
async function groupMeta(jid) { return sock.groupMetadata(jid); }
async function isAdmin(jid, sender) {
  if (!isGroup(jid)) return false;
  if (isOwner(sender)) return true;
  const meta = await groupMeta(jid);
  return !!meta.participants.find(p => digits(p.id) === digits(sender))?.admin;
}
async function botIsAdmin(jid) { return isAdmin(jid, sock.user.id); }
async function reply(jid, m, text, extra = {}) {
  return sock.sendMessage(jid, { text: String(text), ...extra }, { quoted: m });
}

async function handleMedia(m, command, jid) {
  const supported = ['sticker', 'toimg', 'stikeraudio'];
  if (!supported.includes(command)) return false;
  const source = quotedOf(m) || m;
  try {
    if (command === 'sticker') {
      const media = source.message || {};
      if (!media.imageMessage && !media.videoMessage) {
        await reply(jid, m, `Balas gambar dengan ${PREFIX}sticker (video pendek juga bisa dicoba).`);
        return true;
      }
      if (media.videoMessage) {
        await reply(jid, m, 'Video sticker belum didukung pada versi ini. Gunakan gambar.');
        return true;
      }
      const buf = await mediaBuffer(source);
      const sticker = await sharp(buf).resize(512, 512, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 82 }).toBuffer();
      await sock.sendMessage(jid, { sticker }, { quoted: m });
      return true;
    }
    if (command === 'toimg') {
      if (!source.message?.stickerMessage) {
        await reply(jid, m, `Balas sticker dengan ${PREFIX}toimg.`);
        return true;
      }
      const buf = await mediaBuffer(source);
      const image = await sharp(buf).png().toBuffer();
      await sock.sendMessage(jid, { image, caption: 'Sticker berhasil diubah menjadi gambar.' }, { quoted: m });
      return true;
    }
    if (!source.message?.videoMessage) {
      await reply(jid, m, `Balas video yang memiliki suara dengan ${PREFIX}stikeraudio.`);
      return true;
    }
    const buf = await mediaBuffer(source);
    const soundSticker = await new Sticker(buf, {
      pack: 'IAN BOT',
      author: 'IAN BOT',
      categories: ['🔊'],
      maxDuration: 10,
      maxSize: 950 * 1024,
      fps: 15,
      quality: 75
    }).toSoundSticker();

    if (!soundSticker?.sticker?.length || !soundSticker?.audio?.length) {
      throw new Error('Video tidak menghasilkan stiker atau audio. Pastikan video memiliki suara.');
    }

    // Sound Sticker dikirim sebagai SATU audioStickerMessage: stiker animasi + audio tertaut.
    const upload = { upload: sock.waUploadToServer };
    const { audioMessage } = await prepareWAMessageMedia({
      audio: soundSticker.audio,
      mimetype: 'audio/ogg; codecs=opus',
      ptt: false,
      seconds: soundSticker.seconds
    }, upload);
    const { stickerMessage } = await prepareWAMessageMedia({
      sticker: soundSticker.sticker,
      isAnimated: true,
      width: soundSticker.width,
      height: soundSticker.height
    }, upload);

    const content = {
      audioStickerMessage: {
        message: {
          stickerMessage: {
            ...stickerMessage,
            audioMessage: {
              ...audioMessage,
              waveform: soundSticker.waveform
            }
          }
        }
      }
    };
    const outgoing = generateWAMessageFromContent(jid, content, {
      userJid: sock.user.id
    });
    await sock.relayMessage(jid, outgoing.message, {
      messageId: outgoing.key.id
    });
    return true;
  } catch (e) {
    await reply(jid, m, `Gagal memproses media: ${e.message}`);
    return true;
  }
}

function mafiaAlive(game) { return game.players.filter(p => p.alive); }
function mafiaRoleCount(n) { return n >= 7 ? 2 : 1; }
function mafiaCheckWinner(game) {
  const alive = mafiaAlive(game);
  const mafia = alive.filter(p => p.role === 'mafia').length;
  const town = alive.length - mafia;
  if (mafia === 0) return 'Warga menang! Semua mafia berhasil dieliminasi. 🎉';
  if (mafia >= town) return 'Mafia menang! Jumlah mafia sudah menyamai/melebihi warga. 🩸';
  return '';
}
function mafiaPlayer(game, jid) { return game.players.find(p => digits(p.id) === digits(jid)); }
async function mafiaCommand(jid, sender, args, m, say) {
  if (!isGroup(jid)) return say('Game Mafia hanya bisa dimainkan di grup.');
  const sub = (args[0] || 'bantuan').toLowerCase();
  let game = mafiaGames.get(jid);
  const mention = mentionsOf(m)[0] || quotedOf(m)?.key?.participant;
  if (sub === 'bantuan') return say(
    '🕵️ *MAFIA — PANDUAN*\n' +
    '• .mafia buat — buat lobby\n• .mafia join — bergabung\n• .mafia mulai — mulai (minimal 4 pemain)\n' +
    '• .mafia status — lihat status\n• .mafia kill @orang — aksi mafia saat malam\n' +
    '• .mafia heal @orang — lindungi pemain (dokter)\n• .mafia cek @orang — periksa peran (detektif)\n' +
    '• .mafia vote @orang — voting saat siang\n• .mafia lanjut — host lanjutkan fase\n• .mafia stop — akhiri game'
  );
  if (sub === 'buat') {
    if (game) return say('Masih ada game Mafia di grup ini. Ketik .mafia status.');
    mafiaGames.set(jid, { host: sender, phase: 'lobby', round: 0, players: [{ id: sender, alive: true, role: 'unassigned' }], night: {}, votes: {} });
    return say('🕵️ Lobby Mafia dibuat! Pemain lain ketik *.mafia join*. Minimal 4 pemain. Host: @' + digits(sender), { mentions: [sender] });
  }
  if (!game) return say('Belum ada game Mafia. Ketik *.mafia buat* untuk membuat lobby.');
  if (sub === 'join') {
    if (game.phase !== 'lobby') return say('Game sudah dimulai, tidak bisa bergabung.');
    if (mafiaPlayer(game, sender)) return say('Kamu sudah bergabung.');
    if (game.players.length >= 15) return say('Maksimal 15 pemain.');
    game.players.push({ id: sender, alive: true, role: 'unassigned' });
    return say(`✅ @${digits(sender)} bergabung! Pemain: ${game.players.length}/15`, { mentions: [sender] });
  }
  if (sub === 'status') {
    const list = game.players.map((p,i) => `${i+1}. @${digits(p.id)} ${p.alive ? '🟢' : '💀'}`).join('\n');
    return sock.sendMessage(jid, { text: `🕵️ *MAFIA — ${game.phase.toUpperCase()}*\nRonde: ${game.round}\nHost: @${digits(game.host)}\n\n${list}`, mentions: game.players.map(p=>p.id) }, { quoted: m });
  }
  if (sub === 'stop') {
    if (digits(sender) !== digits(game.host) && !isOwner(sender)) return say('Hanya host atau owner yang bisa menghentikan game.');
    mafiaGames.delete(jid); return say('🛑 Game Mafia dihentikan.');
  }
  if (sub === 'mulai') {
    if (digits(sender) !== digits(game.host)) return say('Hanya host yang bisa memulai game.');
    if (game.phase !== 'lobby') return say('Game sudah dimulai.');
    if (game.players.length < 4) return say('Minimal 4 pemain untuk memulai Mafia.');
    const shuffled = [...game.players].sort(() => Math.random() - 0.5);
    const mafiaCount = mafiaRoleCount(shuffled.length);
    shuffled.forEach((p,i) => { p.role = i < mafiaCount ? 'mafia' : i === mafiaCount ? 'dokter' : i === mafiaCount + 1 ? 'detektif' : 'warga'; });
    game.players = shuffled; game.phase = 'night'; game.round = 1; game.night = {}; game.votes = {};
    for (const p of game.players) {
      try { await sock.sendMessage(p.id, { text: `🎭 Game Mafia dimulai!\nPeran rahasiamu: *${p.role.toUpperCase()}*.\n${p.role === 'mafia' ? 'Saat malam, gunakan .mafia kill @target di grup.' : p.role === 'dokter' ? 'Saat malam, gunakan .mafia heal @target di grup.' : p.role === 'detektif' ? 'Saat malam, gunakan .mafia cek @target di grup.' : 'Bertahan dan cari tahu siapa mafia.'}` }); }
      catch { /* private message may be unavailable */ }
    }
    return say(`🌙 *MALAM PERTAMA DIMULAI!*\nPeran sudah dikirim lewat chat pribadi. Jika tidak menerima DM, cek pengaturan privasi WhatsApp. Host gunakan *.mafia lanjut* setelah aksi malam selesai.`);
  }
  if (sub === 'lanjut') {
    if (digits(sender) !== digits(game.host)) return say('Hanya host yang bisa melanjutkan fase.');
    if (game.phase === 'night') {
      const target = game.night.kill;
      const saved = game.night.heal;
      let note = 'Malam berlalu dengan tenang. Tidak ada korban.';
      if (target && digits(target) !== digits(saved)) {
        const victim = mafiaPlayer(game, target);
        if (victim?.alive) { victim.alive = false; note = `💀 @${digits(target)} ditemukan tewas pagi ini.`; }
      } else if (target && digits(target) === digits(saved)) note = '🩺 Dokter berhasil menyelamatkan target mafia! Tidak ada korban.';
      game.phase = 'day'; game.votes = {};
      const winner = mafiaCheckWinner(game);
      if (winner) { mafiaGames.delete(jid); return sock.sendMessage(jid, { text: `${note}\n\n🏁 ${winner}`, mentions: target ? [target] : [] }, { quoted: m }); }
      return say(`☀️ *PAGI / DISKUSI!*\n${note}\nDiskusikan siapa mafia, lalu gunakan *.mafia vote @target*. Host ketik *.mafia lanjut* untuk menghitung suara.`);
    }
    if (game.phase === 'day') {
      const alive = mafiaAlive(game);
      const counts = new Map();
      for (const target of Object.values(game.votes)) counts.set(target, (counts.get(target)||0)+1);
      const sorted = [...counts.entries()].sort((a,b)=>b[1]-a[1]);
      let note = 'Voting seri atau belum ada suara. Tidak ada yang dieliminasi.';
      if (sorted.length && (sorted.length === 1 || sorted[0][1] > sorted[1][1])) {
        const out = mafiaPlayer(game, sorted[0][0]);
        if (out?.alive) { out.alive = false; note = `⚖️ @${digits(out.id)} mendapat suara terbanyak dan dieliminasi. Perannya: *${out.role.toUpperCase()}*.`; }
      }
      const winner = mafiaCheckWinner(game);
      if (winner) { mafiaGames.delete(jid); return say(`${note}\n\n🏁 ${winner}`); }
      game.round++; game.phase = 'night'; game.night = {}; game.votes = {};
      return say(`${note}\n\n🌙 *MALAM ${game.round} DIMULAI!* Mafia, dokter, dan detektif silakan lakukan aksi rahasia di grup.`);
    }
    return say('Lobby belum dimulai.');
  }
  const player = mafiaPlayer(game, sender);
  if (!player || !player.alive || game.phase === 'lobby') return say('Kamu bukan pemain aktif dalam game ini.');
  if (sub === 'vote') {
    if (game.phase !== 'day') return say('Voting hanya bisa dilakukan saat siang.');
    if (!mention) return say('Tag target: .mafia vote @orang');
    const target = mafiaPlayer(game, mention);
    if (!target?.alive || digits(target.id) === digits(sender)) return say('Target tidak valid.');
    game.votes[sender] = target.id;
    return say(`🗳️ Suara kamu tercatat untuk @${digits(target.id)}.`, { mentions: [target.id] });
  }
  if (!['kill','heal','cek'].includes(sub)) return say('Subperintah tidak dikenal. Ketik *.mafia bantuan*.');
  if (game.phase !== 'night') return say('Aksi ini hanya bisa dilakukan saat malam.');
  const requiredRole = { kill: 'mafia', heal: 'dokter', cek: 'detektif' }[sub];
  if (player.role !== requiredRole) return say('Perintah ini bukan untuk peranmu.');
  if (!mention) return say(`Tag target: .mafia ${sub} @orang`);
  const target = mafiaPlayer(game, mention);
  if (!target?.alive || digits(target.id) === digits(sender)) return say('Target tidak valid.');
  if (sub === 'kill') game.night.kill = target.id;
  if (sub === 'heal') game.night.heal = target.id;
  if (sub === 'cek') {
    try { await sock.sendMessage(sender, { text: `🔎 Hasil investigasi: @${digits(target.id)} adalah *${target.role.toUpperCase()}*.`, mentions: [target.id] }); }
    catch { return say('Tidak bisa mengirim hasil ke DM. Buka chat pribadi bot terlebih dahulu.'); }
    return say('🔎 Hasil investigasi dikirim ke chat pribadi detektif.');
  }
  return say(`✅ Aksi ${sub} dicatat secara rahasia.`);
}

async function handleMessage(m) {
  if (!m?.message || m.key?.fromMe || m.key?.remoteJid === 'status@broadcast') return;
  const jid = m.key.remoteJid;
  const sender = m.key.participant || jid;
  const body = textOf(m);
  const p = parse(body);
  if (!p.command) return;
  const { command, args, input } = p;
  if (!COMMANDS.includes(command)) return;
  const now = Date.now();
  if (now - (antiSpam.get(sender) || 0) < 650) return;
  antiSpam.set(sender, now);
  const user = getUser(sender);
  const group = isGroup(jid) ? getGroup(jid) : null;
  const say = (t, extra = {}) => reply(jid, m, t, extra);
  if (db.settings.maintenance && !isOwner(sender)) return say('🔧 Bot sedang maintenance.');

  try {
    if (['sticker','toimg','stikeraudio'].includes(command)) return handleMedia(m, command, jid);

    switch (command) {
      case 'menu': case 'help': return say(menu());
      case 'ian': return say('Halo! 👋 Aku IAN BOT. Ada yang bisa aku bantu? Ketik *menu* untuk melihat semua fitur.');
      case 'ping': return say('🏓 PONG! IAN BOT aktif.');
      case 'runtime': return say(`⏱️ Uptime: ${uptime()}`);
      case 'time': return say(new Date().toLocaleTimeString('id-ID', { timeZone: 'Asia/Jakarta' }) + ' WIB');
      case 'date': return say(new Date().toLocaleDateString('id-ID', { timeZone: 'Asia/Jakarta', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }));
      case 'botinfo': return say(`🤖 IAN BOT V6\nStatus: ONLINE\nFitur: 50\nUptime: ${uptime()}\nPrefix: ${PREFIX}`);
      case 'ai': case 'ask':
        if (!input) return say(`Contoh: ${PREFIX}ai jelaskan AI`);
        return say(await askAI(input));
      case 'summarize':
        if (!input) return say('Masukkan teks yang ingin diringkas.');
        return say(await askAI(`Ringkas teks berikut dengan poin penting:\n${input}`));
      case 'translate':
        if (!input) return say(`Contoh: ${PREFIX}translate ke Inggris Selamat pagi`);
        return say(await askAI(`Terjemahkan teks berikut sesuai instruksi bahasa pada awal teks. Jika bahasa tujuan tidak jelas, tanyakan. Teks: ${input}`));
      case 'grammar':
        if (!input) return say('Masukkan kalimat yang ingin diperbaiki.');
        return say(await askAI(`Perbaiki ejaan dan tata bahasa tanpa mengubah maksud:\n${input}`));
      case 'caption':
        if (!input) return say(`Contoh: ${PREFIX}caption foto senja`);
        return say(await askAI(`Buatkan 5 caption singkat dan menarik tentang ${input}.`));
      case 'motivation':
        return say(await askAI('Buat motivasi singkat, hangat, dan tidak klise.'));
      case 'mafia': return mafiaCommand(jid, sender, args, m, say);
      case 'tebak': {
        const answer = pick(['apel','pisang','kucing','harimau','mobil','pesawat','komputer','sekolah']);
        games.set(jid, { type: 'tebak', answer, player: sender });
        return say(`🎮 Aku sudah memilih sebuah kata. Tebak dengan ${PREFIX}jawab [jawaban].`);
      }
      case 'suit': {
        const choices = ['batu','gunting','kertas'];
        const player = input.toLowerCase();
        if (!choices.includes(player)) return say(`Gunakan ${PREFIX}suit batu/gunting/kertas.`);
        const bot = pick(choices);
        const win = (player === 'batu' && bot === 'gunting') || (player === 'gunting' && bot === 'kertas') || (player === 'kertas' && bot === 'batu');
        return say(`Kamu: ${player}\nBot: ${bot}\n${player === bot ? 'Seri!' : win ? 'Kamu menang! 🎉' : 'Bot menang! 🤖'}`);
      }
      case 'kuis': {
        games.set(jid, { type: 'kuis', answer: '96', player: sender });
        return say(`🧠 Berapa hasil 12 × 8? Jawab dengan ${PREFIX}jawab [jawaban].`);
      }
      case 'riddle': {
        games.set(jid, { type: 'riddle', answer: 'sisir', player: sender });
        return say(`🧩 Apa yang punya banyak gigi tetapi tidak bisa menggigit? Jawab dengan ${PREFIX}jawab [jawaban].`);
      }
      case 'jawab': {
        const game = games.get(jid);
        if (!game) return say('Tidak ada permainan aktif. Mulai dengan .tebak, .kuis, atau .riddle.');
        if (!input) return say('Masukkan jawabanmu.');
        if (input.toLowerCase().trim() !== game.answer) return say('❌ Belum tepat, coba lagi!');
        games.delete(jid);
        const up = addXP(user, 20);
        await saveDB();
        return say(`🎉 Benar! Kamu mendapat 20 XP.${up ? ` Level naik ke ${user.level}!` : ''}`);
      }
      case 'dice': return say(`🎲 Angka dadu: ${rand(1,6)}`);
      case 'coinflip': return say(`🪙 ${pick(['ANGKA','GAMBAR'])}`);
      case 'truthdare': return say(pick([
        '💬 TRUTH: Apa hal paling memalukan yang pernah kamu lakukan?',
        '💬 TRUTH: Apa cita-cita yang belum tercapai?',
        '🔥 DARE: Kirim emoji yang menggambarkan suasana hatimu.',
        '🔥 DARE: Berikan pujian tulus kepada seseorang di grup.'
      ]));
      case 'daily': {
        const cooldown = 86400000;
        if (now - user.lastDaily < cooldown) return say(`⏳ Daily tersedia lagi dalam ${Math.ceil((cooldown - (now-user.lastDaily))/3600000)} jam.`);
        user.lastDaily = now; user.money += 1000; addXP(user, 20);
        await saveDB(); return say('🎁 Kamu mendapat Rp1.000 dan 20 XP!');
      }
      case 'balance': return say(`💰 Dompet: Rp${fmt(user.money)}\n🏦 Bank: Rp${fmt(user.bank)}`);
      case 'bank': return say(`🏦 Saldo bank: Rp${fmt(user.bank)}`);
      case 'deposit': case 'withdraw': {
        const amount = Number(args[0]);
        if (!Number.isSafeInteger(amount) || amount <= 0) return say(`Contoh: ${PREFIX}${command} 1000`);
        if (command === 'deposit') {
          if (user.money < amount) return say('Saldo dompet tidak cukup.');
          user.money -= amount; user.bank += amount;
        } else {
          if (user.bank < amount) return say('Saldo bank tidak cukup.');
          user.bank -= amount; user.money += amount;
        }
        await saveDB(); return say(`✅ ${command === 'deposit' ? 'Disimpan ke' : 'Ditarik dari'} bank: Rp${fmt(amount)}.`);
      }
      case 'transfer': {
        const target = mentionsOf(m)[0];
        const amount = Number(args.find(x => /^\d+$/.test(x)));
        if (!target || !Number.isSafeInteger(amount) || amount <= 0) return say(`Tag penerima dan jumlah. Contoh: ${PREFIX}transfer @teman 1000`);
        if (digits(target) === digits(sender)) return say('Tidak bisa transfer ke diri sendiri.');
        if (user.money < amount) return say('Saldo tidak cukup.');
        const receiver = getUser(target);
        user.money -= amount; receiver.money += amount;
        await saveDB(); return say(`✅ Transfer Rp${fmt(amount)} berhasil ke ${digits(target)}.`);
      }
      case 'leaderboard': {
        const rows = Object.entries(db.users).sort((a,b) => (b[1].xp||0)-(a[1].xp||0)).slice(0,10);
        return say(rows.length ? '🏆 LEADERBOARD XP\n' + rows.map(([id,u],i)=>`${i+1}. ${digits(id)} — Lv.${u.level||1} (${u.xp||0} XP)`).join('\n') : 'Belum ada data.');
      }
      case 'groupinfo': {
        if (!isGroup(jid)) return say('Perintah ini hanya untuk grup.');
        const meta = await groupMeta(jid);
        return say(`👥 ${meta.subject}\nAnggota: ${meta.participants.length}\nID: ${jid}`);
      }
      case 'tagall': case 'hidetag': {
        if (!isGroup(jid)) return say('Khusus grup.');
        if (!(await isAdmin(jid, sender))) return say('Khusus admin grup.');
        const meta = await groupMeta(jid);
        const ids = meta.participants.map(x => x.id);
        return sock.sendMessage(jid, { text: input || '📢 Perhatian semua anggota!', mentions: ids }, { quoted: m });
      }
      case 'admins': {
        if (!isGroup(jid)) return say('Khusus grup.');
        const meta = await groupMeta(jid);
        const admins = meta.participants.filter(x => x.admin);
        return sock.sendMessage(jid, { text: '👑 ADMIN GRUP\n' + admins.map((x,i)=>`${i+1}. @${digits(x.id)}`).join('\n'), mentions: admins.map(x=>x.id) }, { quoted: m });
      }
      case 'rules': return say(group?.rules || 'Perintah rules hanya tersedia di grup.');
      case 'setrules': {
        if (!isGroup(jid)) return say('Khusus grup.');
        if (!(await isAdmin(jid, sender))) return say('Khusus admin grup.');
        if (!input) return say(`Contoh: ${PREFIX}setrules Dilarang spam.`);
        group.rules = input; await saveDB(); return say('✅ Aturan grup berhasil diperbarui.');
      }
      case 'welcome': case 'antilink': {
        if (!isGroup(jid)) return say('Khusus grup.');
        if (!(await isAdmin(jid, sender))) return say('Khusus admin grup.');
        const value = args[0]?.toLowerCase();
        if (!['on','off'].includes(value)) return say(`Contoh: ${PREFIX}${command} on/off`);
        group[command] = value === 'on'; await saveDB();
        return say(`${command}: ${group[command] ? 'AKTIF' : 'NONAKTIF'}`);
      }
      case 'kick': {
        if (!isGroup(jid)) return say('Khusus grup.');
        if (!(await isAdmin(jid, sender))) return say('Khusus admin grup.');
        if (!(await botIsAdmin(jid))) return say('Bot harus menjadi admin grup.');
        const target = mentionsOf(m)[0] || quotedOf(m)?.key?.participant;
        if (!target) return say(`Tag atau balas pesan anggota. Contoh: ${PREFIX}kick @anggota`);
        if (digits(target) === OWNER_NUMBER) return say('Tidak dapat mengeluarkan owner bot.');
        await sock.groupParticipantsUpdate(jid, [target], 'remove');
        return say('✅ Permintaan mengeluarkan anggota dikirim.');
      }
      case 'qrtext': {
        if (!input) return say(`Contoh: ${PREFIX}qrtext Halo dunia`);
        const { default: QRCode } = await import('qrcode');
        const qr = await QRCode.toBuffer(input);
        return sock.sendMessage(jid, { image: qr, caption: 'QR Code berhasil dibuat.' }, { quoted: m });
      }
      case 'calc': {
        if (!input || input.length > 100 || !/^[0-9+\-*/().%\s^]+$/.test(input)) return say('Masukkan operasi matematika valid. Contoh: .calc 12*(5+2)');
        const result = evaluate(input);
        if (typeof result !== 'number' || !Number.isFinite(result)) return say('Hasil tidak valid.');
        return say(`🧮 Hasil: ${result}`);
      }
      case 'password': {
        const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%';
        const len = Math.min(40, Math.max(8, Number(args[0]) || 16));
        const pass = Array.from({length:len},()=>chars[rand(0,chars.length-1)]).join('');
        return say(`🔐 Password acak (${len} karakter):\n${pass}`);
      }
      case 'reverse': return say([...input].reverse().join('') || 'Masukkan teks.');
      case 'base64enc': return say(Buffer.from(input, 'utf8').toString('base64'));
      case 'base64dec': {
        if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(input)) return say('Format Base64 tidak valid.');
        return say(Buffer.from(input, 'base64').toString('utf8'));
      }
      case 'uuid': return say(crypto.randomUUID());
      case 'maintenance': {
        if (!isOwner(sender)) return say('Khusus owner.');
        if (!['on','off'].includes(args[0]?.toLowerCase())) return say(`Contoh: ${PREFIX}maintenance on/off`);
        db.settings.maintenance = args[0].toLowerCase() === 'on';
        await saveDB(); return say(`Maintenance ${db.settings.maintenance ? 'AKTIF' : 'NONAKTIF'}.`);
      }
      case 'backupinfo': {
        if (!isOwner(sender)) return say('Khusus owner.');
        return say(`📦 Database info\nPengguna: ${Object.keys(db.users).length}\nGrup: ${Object.keys(db.groups).length}\nFile: ${DB_FILE}\nCatatan: pastikan Railway Volume terpasang agar data persisten.`);
      }
      case 'restart': {
        if (!isOwner(sender)) return say('Khusus owner.');
        await say('♻️ Bot akan dimulai ulang oleh Railway.');
        shuttingDown = true;
        setTimeout(() => process.exit(0), 1200);
        return;
      }
    }
    const leveled = addXP(user, 2);
    await saveDB();
    if (leveled) await say(`🌟 Selamat! Level kamu naik ke ${user.level}.`);
  } catch (e) {
    console.error(`Command ${command} error:`, e);
    await say(`❌ Terjadi kesalahan: ${e.message}`);
  }
}

async function handleGroupGuard(m) {
  const jid = m.key.remoteJid;
  if (!isGroup(jid)) return;
  const body = textOf(m);
  const group = getGroup(jid);
  if (group.antilink && /chat\.whatsapp\.com\/[A-Za-z0-9]+/i.test(body)) {
    const sender = m.key.participant || jid;
    if (await isAdmin(jid, sender)) return;
    if (await botIsAdmin(jid)) await sock.sendMessage(jid, { delete: m.key });
    await sock.sendMessage(jid, { text: '🚫 Link undangan grup tidak diperbolehkan.' });
  }
}

async function startBot() {
  if (reconnecting || shuttingDown) return;
  reconnecting = true;
  try {
    await fs.mkdir(AUTH_DIR, { recursive: true });
    await loadDB();
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    sock = makeWASocket({
      auth: state,
      logger: pino({ level: 'silent' }),
      browser: ['IAN BOT V6', 'Chrome', '1.0.0'],
      markOnlineOnConnect: true,
      syncFullHistory: false
    });
    sock.ev.on('creds.update', saveCreds);
    sock.ev.on('connection.update', async ({ connection, lastDisconnect }) => {
      if (connection === 'connecting') console.log('🔄 Menghubungkan WhatsApp...');
      if (connection === 'open') {
        console.log('✅ IAN BOT V6 terhubung.');
        reconnecting = false;
      }
      if (connection === 'close') {
        reconnecting = false;
        const code = lastDisconnect?.error?.output?.statusCode;
        if (code === DisconnectReason.loggedOut) {
          console.error('Sesi logout. Hapus AUTH_DIR dari volume hanya jika memang ingin pairing ulang.');
          return;
        }
        if (!shuttingDown) {
          console.log('Koneksi terputus. Reconnect dalam 5 detik...');
          setTimeout(() => startBot().catch(console.error), 5000);
        }
      }
    });

    if (!state.creds.registered) {
      if (!WHATSAPP_NUMBER) throw new Error('Isi WHATSAPP_NUMBER di Railway Variables (format internasional tanpa +).');
      await sleep(2500);
      const code = await sock.requestPairingCode(WHATSAPP_NUMBER);
      console.log('================================');
      console.log('IAN BOT V6 PAIRING CODE:', code);
      console.log('Masukkan kode ini di WhatsApp > Perangkat tertaut > Tautkan dengan nomor telepon.');
      console.log('================================');
    }

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify') return;
      for (const m of messages) {
        try {
          if (!m.message || m.key.fromMe) continue;
          await handleGroupGuard(m);
          await handleMessage(m);
        } catch (e) { console.error('Message handler error:', e); }
      }
    });

    sock.ev.on('group-participants.update', async update => {
      try {
        const group = getGroup(update.id);
        if (!group.welcome) return;
        const meta = await groupMeta(update.id);
        for (const participant of update.participants) {
          if (update.action === 'add') {
            await sock.sendMessage(update.id, {
              text: `👋 Selamat datang @${digits(participant)} di *${meta.subject}*!`,
              mentions: [participant]
            });
          }
        }
        await saveDB();
      } catch (e) { console.error('Welcome handler:', e); }
    });
  } catch (e) {
    reconnecting = false;
    console.error('Startup error:', e);
    if (!shuttingDown) setTimeout(() => startBot().catch(console.error), 10000);
  }
}

process.on('unhandledRejection', e => console.error('Unhandled rejection:', e));
process.on('uncaughtException', e => console.error('Uncaught exception:', e));

console.log('================================');
console.log('IAN BOT V6 — 50 FITUR');
console.log('================================');
startBot().catch(console.error);
