
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason
} from '@whiskeysockets/baileys';

import pino from 'pino';
import fs from 'node:fs';
import path from 'node:path';

const AUTH_DIR = process.env.AUTH_DIR || './auth_info';
const DATA_DIR = process.env.DATA_DIR || './data';
const WHATSAPP_NUMBER = (process.env.WHATSAPP_NUMBER || '').replace(/\D/g, '');
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';

const DB_FILE = path.join(DATA_DIR, 'ian-ai-data.json');

fs.mkdirSync(AUTH_DIR, { recursive: true });
fs.mkdirSync(DATA_DIR, { recursive: true });

let db = { chats: {} };

if (fs.existsSync(DB_FILE)) {
  try {
    db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  } catch {
    console.log('Database baru dibuat.');
  }
}

function saveDB() {
  fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
}

const histories = new Map();
const MAX_HISTORY = 12;

function getHistory(jid) {
  if (!histories.has(jid)) histories.set(jid, []);
  return histories.get(jid);
}

async function askGemini(jid, prompt) {
  if (!GEMINI_API_KEY) {
    return 'API Gemini belum dipasang di Railway Variables.';
  }

  const history = getHistory(jid);

  history.push({
    role: 'user',
    parts: [{ text: prompt }]
  });

  const contents = history.slice(-MAX_HISTORY);

  try {
    const response = await fetch(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': GEMINI_API_KEY
        },
        body: JSON.stringify({
          systemInstruction: {
            parts: [{
              text: `Kamu adalah IAN AI, asisten AI WhatsApp yang cerdas, ramah, natural, dan membantu.
Jawab dalam bahasa yang digunakan pengguna.
Jelaskan dengan jelas dan jangan mengarang informasi.
Kamu bisa membantu belajar, coding, menulis, ide, dan obrolan sehari-hari.`
            }]
          },
          contents,
          generationConfig: {
            temperature: 0.8,
            maxOutputTokens: 2048
          }
        })
      }
    );

    const data = await response.json();

    if (!response.ok) {
      console.error('Gemini API error:', data);
      history.pop();
      return 'AI sedang bermasalah. Coba lagi nanti.';
    }

    const answer =
      data.candidates?.[0]?.content?.parts
        ?.map(part => part.text || '')
        .join('') ||
      'Maaf, aku belum bisa menjawab.';

    history.push({
      role: 'model',
      parts: [{ text: answer }]
    });

    return answer;
  } catch (err) {
    console.error('Gemini error:', err.message);
    history.pop();
    return 'Tidak dapat terhubung ke AI. Coba lagi nanti.';
  }
}

async function startBot() {
  const { state, saveCreds } =
    await useMultiFileAuthState(AUTH_DIR);

  const sock = makeWASocket({
    auth: state,
    logger: pino({ level: 'silent' }),
    printQRInTerminal: false,
    browser: ['Ian AI', 'Chrome', '120.0.0'],
    markOnlineOnConnect: false
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr && !state.creds.registered && WHATSAPP_NUMBER) {
      try {
        const code = await sock.requestPairingCode(WHATSAPP_NUMBER);
        console.log('KODE PAIRING:', code);
      } catch (err) {
        console.error('Pairing error:', err.message);
      }
    }

    if (connection === 'open') {
      console.log('IAN AI berhasil terhubung ke WhatsApp!');
    }

    if (connection === 'close') {
      const status =
        lastDisconnect?.error?.output?.statusCode;

      console.log('WhatsApp disconnect:', status);

      if (status === DisconnectReason.loggedOut) {
        console.log('Session logout. Pairing ulang diperlukan.');
        return;
      }

      setTimeout(startBot, 5000);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;

    for (const msg of messages) {
      if (!msg.message || msg.key.fromMe) continue;

      const jid = msg.key.remoteJid;
      if (!jid) continue;

      const isGroup = jid.endsWith('@g.us');

      const text =
        msg.message.conversation ||
        msg.message.extendedTextMessage?.text ||
        msg.message.imageMessage?.caption ||
        '';

      if (!text.trim()) continue;

      const command = text.trim().toLowerCase();

      if (command === 'menu') {
        await sock.sendMessage(jid, {
          text: `IAN AI MULTIBOT

🧠 Gemini AI
💬 Chat natural
📚 Tanya apa saja
✍️ Menulis dan coding
🧾 Memori percakapan

Perintah:
menu
ping
reset ai`
        });
        continue;
      }

      if (command === 'ping') {
        await sock.sendMessage(jid, {
          text: 'Pong! IAN AI aktif.'
        });
        continue;
      }

      if (command === 'reset ai') {
        histories.delete(jid);
        await sock.sendMessage(jid, {
          text: 'Memori percakapan AI direset.'
        });
        continue;
      }

      if (isGroup) {
        const mentioned =
          msg.message.extendedTextMessage?.contextInfo
            ?.mentionedJid || [];

        const botJid = sock.user?.id;

        if (!text.toLowerCase().startsWith('ian ') &&
            !mentioned.some(id => id === botJid)) {
          continue;
        }
      }

      await sock.sendPresenceUpdate('composing', jid);

      const prompt = isGroup
        ? text.replace(/^ian\s+/i, '')
        : text;

      const answer = await askGemini(jid, prompt);

      await sock.sendMessage(jid, {
        text: answer
      }, {
        quoted: msg
      });
    }
  });
}

startBot().catch(console.error);
