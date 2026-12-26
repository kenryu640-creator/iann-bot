
import * as baileys from '@whiskeysockets/baileys';

const makeWASocket =
  baileys.default?.default ||
  baileys.default ||
  baileys.makeWASocket;

const {
  useMultiFileAuthState,
  DisconnectReason
} = baileys;

import pino from 'pino';
import fs from 'node:fs/promises';
import path from 'node:path';

const AUTH_DIR = process.env.AUTH_DIR || './auth_info';
const DATA_DIR = process.env.DATA_DIR || './data';
const WHATSAPP_NUMBER = (process.env.WHATSAPP_NUMBER || '').replace(/\D/g, '');
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';

const DB_FILE = path.join(DATA_DIR, 'ian-ai-data.json');
const logger = pino({ level: 'silent' });

let sock;
let reconnectTimer = null;
let starting = false;

const db = {
  users: {},
  groups: {},
  settings: { antiLink: false }
};

async function loadDB() {
  await fs.mkdir(DATA_DIR, { recursive: true });

  try {
    const saved = JSON.parse(await fs.readFile(DB_FILE, 'utf8'));
    Object.assign(db, saved);
  } catch {
    await saveDB();
  }
}

async function saveDB() {
  await fs.writeFile(DB_FILE, JSON.stringify(db, null, 2));
}

function getUser(jid) {
  if (!db.users[jid]) {
    db.users[jid] = {
      history: [],
      balance: 100,
      level: 1,
      xp: 0,
      lastDaily: 0
    };
  }

  return db.users[jid];
}

function getGroup(jid) {
  if (!db.groups[jid]) {
    db.groups[jid] = { antiLink: false };
  }

  return db.groups[jid];
}

function getText(message) {
  const m = message.message || {};

  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.documentMessage?.caption ||
    ''
  ).trim();
}

function getSender(message) {
  return message.key.participant || message.key.remoteJid;
}

function getQuoted(message) {
  return message.message?.extendedTextMessage?.contextInfo?.mentionedJid || [];
}

async function reply(jid, text, quoted) {
  if (!sock || !text) return;

  const safeText = String(text).slice(0, 4000);

  await sock.sendMessage(
    jid,
    { text: safeText },
    quoted ? { quoted } : {}
  );
}

async function askAI(jid, prompt) {
  if (!GEMINI_API_KEY) {
    return 'API Gemini belum dipasang. Tambahkan GEMINI_API_KEY di Railway Variables.';
  }

  const user = getUser(jid);

  user.history.push({
    role: 'user',
    parts: [{ text: prompt }]
  });

  user.history = user.history.slice(-20);

  try {
    const response = await fetch(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=' +
      GEMINI_API_KEY,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: {
            parts: [{
              text: 'Kamu adalah Ian AI, asisten WhatsApp yang ramah, pintar, dan menjawab dalam bahasa pengguna.'
            }]
          },
          contents: user.history,
          generationConfig: {
            temperature: 0.7,
            maxOutputTokens: 1000
          }
        })
      }
    );

    const data = await response.json();

    if (!response.ok) {
      console.error('Gemini API error:', data.error?.message);
      user.history.pop();
      return 'AI sedang bermasalah. Coba lagi nanti.';
    }

    const answer =
      data.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('') ||
      'Aku belum bisa menjawab pertanyaan itu.';

    user.history.push({
      role: 'model',
      parts: [{ text: answer }]
    });

    user.history = user.history.slice(-20);

    await saveDB();

    return answer;
  } catch (error) {
    console.error('AI error:', error.message);
    user.history.pop();
    return 'Gagal menghubungi AI. Periksa koneksi Railway.';
  }
}

const MENU = `
╭━━━〔 IAN AI MULTIBOT 〕━━━
│
│ 🤖 AI
│ • ian <pertanyaan>
│ • reset ai
│
│ ⚙️ TOOLS
│ • ping
│ • menu
│ • math <soal>
│
│ 👤 PROFIL
│ • profile
│ • daily
│ • leaderboard
│
│ 🎮 GAME
│ • tebakangka
│ • suit <batu/gunting/kertas>
│
│ 👥 GRUP
│ • tagall
│ • hidetag <teks>
│ • groupinfo
│ • kick @user
│ • promote @user
│ • demote @user
│ • open
│ • close
│ • antilink on/off
│
╰━━━━━━━━━━━━━━━━━━━━━━━
`;

function getLevel(xp) {
  return Math.floor(xp / 100) + 1;
}

function addXP(user, amount = 10) {
  user.xp += amount;

  const oldLevel = user.level;
  user.level = getLevel(user.xp);

  if (user.level > oldLevel) {
    user.balance += 50;
  }
}

function isLink(text) {
  return /https?:\/\/|www\./i.test(text);
}

async function isAdmin(jid, sender) {
  try {
    const metadata = await sock.groupMetadata(jid);

    const member = metadata.participants.find(
      p => p.id === sender || p.id.split(':')[0] === sender.split(':')[0]
    );

    return Boolean(member?.admin);
  } catch {
    return false;
  }
}

async function handleCommand(message, text) {
  const jid = message.key.remoteJid;
  const sender = getSender(message);
  const isGroup = jid.endsWith('@g.us');

  const user = getUser(sender);
  const group = isGroup ? getGroup(jid) : null;

  const lower = text.toLowerCase();
  const parts = text.split(' ');
  const command = parts[0].toLowerCase();
  const args = parts.slice(1).join(' ');

  if (isGroup && group.antiLink && isLink(text)) {
    if (await isAdmin(jid, sender)) return;
    await reply(jid, 'Link terdeteksi. Jangan kirim link di grup ini.', message);
    return;
  }

  if (command === 'menu') {
    await reply(jid, MENU, message);
    return;
  }

  if (command === 'ping') {
    await reply(jid, 'Pong! 🏓 Ian AI Multibot aktif.', message);
    return;
  }

  if (command === 'reset' && args.toLowerCase() === 'ai') {
    user.history = [];
    await saveDB();
    await reply(jid, 'Riwayat AI kamu sudah direset.', message);
    return;
  }

  if (command === 'profile' || command === 'profil') {
    await reply(
      jid,
      `👤 PROFIL\nLevel: ${user.level}\nXP: ${user.xp}\nBalance: ${user.balance}`,
      message
    );
    return;
  }

  if (command === 'daily') {
    const now = Date.now();
    const oneDay = 24 * 60 * 60 * 1000;

    if (now - user.lastDaily < oneDay) {
      const remaining = oneDay - (now - user.lastDaily);
      const hours = Math.ceil(remaining / 3600000);

      await reply(jid, `Daily sudah diambil. Coba lagi ${hours} jam lagi.`, message);
      return;
    }

    user.lastDaily = now;
    user.balance += 100;
    addXP(user, 20);

    await saveDB();

    await reply(jid, 'Daily berhasil! +100 balance dan +20 XP.', message);
    return;
  }

  if (command === 'leaderboard') {
    const list = Object.entries(db.users)
      .sort((a, b) => b[1].xp - a[1].xp)
      .slice(0, 10);

    const output = list.map((u, i) =>
      `${i + 1}. ${u[0].split('@')[0]} — Level ${u[1].level}, ${u[1].xp} XP`
    ).join('\n');

    await reply(jid, '🏆 LEADERBOARD\n' + (output || 'Belum ada data.'), message);
    return;
  }

  if (command === 'tebakangka') {
    const number = Math.floor(Math.random() * 10) + 1;

    await reply(
      jid,
      `🎮 Tebak angka 1–10!\nJawab dengan: tebak <angka>\nAngka rahasia: ${number}`,
      message
    );

    user.guessNumber = number;
    await saveDB();
    return;
  }

  if (command === 'tebak') {
    const guess = Number(args);

    if (!user.guessNumber) {
      await reply(jid, 'Mulai dulu dengan tebakangka.', message);
      return;
    }

    if (guess === user.guessNumber) {
      user.balance += 50;
      addXP(user, 20);
      user.guessNumber = null;
      await saveDB();

      await reply(jid, 'Benar! +50 balance dan +20 XP 🎉', message);
    } else {
      await reply(jid, 'Belum tepat. Coba lagi!', message);
    }

    return;
  }

  if (command === 'suit') {
    const choices = ['batu', 'gunting', 'kertas'];
    const player = args.toLowerCase();
    const bot = choices[Math.floor(Math.random() * choices.length)];

    if (!choices.includes(player)) {
      await reply(jid, 'Gunakan suit batu, gunting, atau kertas.', message);
      return;
    }

    let result = 'Seri!';

    if (
      (player === 'batu' && bot === 'gunting') ||
      (player === 'gunting' && bot === 'kertas') ||
      (player === 'kertas' && bot === 'batu')
    ) {
      result = 'Kamu menang! +20 balance';
      user.balance += 20;
      addXP(user, 10);
    } else if (player !== bot) {
      result = 'Ian menang!';
    }

    await saveDB();
    await reply(jid, `Kamu: ${player}\nIan: ${bot}\n${result}`, message);
    return;
  }

  if (command === 'math') {
    const expression = args;

    if (!/^[0-9+\-*/().%\s]+$/.test(expression)) {
      await reply(jid, 'Kalkulator hanya menerima angka dan operasi matematika dasar.', message);
      return;
    }

    try {
      const result = Function('"use strict"; return (' + expression + ')')();

      if (!Number.isFinite(result)) {
        throw new Error('Invalid result');
      }

      await reply(jid, `Hasil: ${result}`, message);
    } catch {
      await reply(jid, 'Perhitungan tidak valid.', message);
    }

    return;
  }

  if (isGroup) {
    const admin = await isAdmin(jid, sender);

    if (command === 'groupinfo') {
      const metadata = await sock.groupMetadata(jid);

      await reply(
        jid,
        `Nama grup: ${metadata.subject}\nAnggota: ${metadata.participants.length}`,
        message
      );

      return;
    }

    if (command === 'tagall' || command === 'hidetag') {
      if (!admin) {
        await reply(jid, 'Perintah ini hanya untuk admin grup.', message);
        return;
      }

      const metadata = await sock.groupMetadata(jid);
      const mentions = metadata.participants.map(p => p.id);

      await sock.sendMessage(jid, {
        text: command === 'tagall'
          ? `📢 TAG ALL\n${args || 'Perhatian semua anggota!'}`
          : args || ' ',
        mentions
      });

      return;
    }

    if (['kick', 'promote', 'demote'].includes(command)) {
      if (!admin) {
        await reply(jid, 'Perintah ini hanya untuk admin grup.', message);
        return;
      }

      const mentions = getQuoted(message);

      if (!mentions.length) {
        await reply(jid, `Tag anggota yang ingin ${command}.`, message);
        return;
      }

      const action = command === 'kick'
        ? 'remove'
        : command === 'promote'
          ? 'promote'
          : 'demote';

      await sock.groupParticipantsUpdate(jid, mentions, action);
      await reply(jid, 'Perintah berhasil diproses.', message);
      return;
    }

    if (command === 'open' || command === 'close') {
      if (!admin) {
        await reply(jid, 'Perintah ini hanya untuk admin grup.', message);
        return;
      }

      await sock.groupSettingUpdate(
        jid,
        command === 'open' ? 'not_announcement' : 'announcement'
      );

      await reply(jid, 'Pengaturan grup diperbarui.', message);
      return;
    }

    if (command === 'antilink') {
      if (!admin) {
        await reply(jid, 'Perintah ini hanya untuk admin grup.', message);
        return;
      }

      if (args === 'on') group.antiLink = true;
      if (args === 'off') group.antiLink = false;

      await saveDB();

      await reply(jid, `Antilink: ${group.antiLink ? 'ON' : 'OFF'}`, message);
      return;
    }
  }

  const mentioned = message.message?.extendedTextMessage?.contextInfo?.mentionedJid || [];
  const botJid = sock.user?.id;

  const isBotMentioned = mentioned.some(
    id => id.split('@')[0] === botJid?.split('@')[0]
  );

  const shouldAI = !isGroup ||
    lower.startsWith('ian ') ||
    isBotMentioned;

  if (shouldAI) {
    const prompt = isGroup
      ? text.replace(/^ian\s+/i, '').trim()
      : text;

    if (!prompt) return;

    await reply(jid, '⏳ Ian sedang berpikir...', message);

    const answer = await askAI(sender, prompt);

    addXP(user, 5);
    await saveDB();

    await reply(jid, answer, message);
  }
}

async function startBot() {
  if (starting) return;
  starting = true;

  try {
    await fs.mkdir(AUTH_DIR, { recursive: true });

    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

    sock = makeWASocket({
      auth: state,
      logger,
      printQRInTerminal: false,
      browser: ['Ian AI Multibot', 'Chrome', '1.0.0'],
      syncFullHistory: false
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async update => {
      const { connection, lastDisconnect } = update;

      if (connection === 'open') {
        console.log('IAN AI MULTIBOT TERHUBUNG');
        starting = false;
      }

      if (connection === 'close') {
        starting = false;

        const code = lastDisconnect?.error?.output?.statusCode;

        console.log('WhatsApp disconnect:', code);

        if (code === DisconnectReason.loggedOut) {
          console.log('Sesi logout. Hapus auth hanya jika ingin menautkan ulang.');
          return;
        }

        if (!reconnectTimer) {
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            startBot();
          }, 5000);
        }
      }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify') return;

      for (const message of messages) {
        try {
          if (!message.message || message.key.fromMe) continue;

          const text = getText(message);

          if (!text) continue;

          await handleCommand(message, text);
        } catch (error) {
          console.error('Message error:', error.message);
        }
      }
    });

    if (!state.creds.registered && WHATSAPP_NUMBER) {
      setTimeout(async () => {
        try {
          const code = await sock.requestPairingCode(WHATSAPP_NUMBER);
          console.log('PAIRING CODE:', code);
        } catch (error) {
          console.error('Pairing error:', error.message);
        }
      }, 3000);
    }
  } catch (error) {
    starting = false;
    console.error('Bot startup error:', error.message);

    if (!reconnectTimer) {
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        startBot();
      }, 10000);
    }
  }
}

await loadDB();
startBot();
