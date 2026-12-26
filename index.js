
import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState,
  fetchLatestWaWebVersion
} from '@whiskeysockets/baileys';

import pino from 'pino';
import fs from 'node:fs/promises';
import path from 'node:path';

// =====================================
// IAN AI CONFIG
// =====================================

const AUTH_DIR = process.env.AUTH_DIR || './auth_info';
const DATA_DIR = process.env.DATA_DIR || './data';

const NUMBER = (process.env.WHATSAPP_NUMBER || '').replace(/\D/g, '');
const API_KEY = process.env.GEMINI_API_KEY || '';
const MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';

const DB_FILE = path.join(DATA_DIR, 'ian-ai-data.json');

const logger = pino({ level: 'silent' });

const SYSTEM_PROMPT = `
Kamu adalah IAN AI, asisten AI pribadi yang pintar,
ramah, natural, dan komunikatif.

Kamu harus:
- Menjawab semua pertanyaan pengguna.
- Menggunakan bahasa pengguna.
- Memahami konteks percakapan.
- Membantu coding dan teknologi.
- Membantu matematika.
- Membantu menulis dan menerjemahkan.
- Menjelaskan berbagai pengetahuan.
- Tidak mengarang informasi.
- Memberikan jawaban jelas dan bermanfaat.

Namamu adalah IAN AI.
`;

// =====================================
// GLOBAL
// =====================================

let sock = null;
let starting = false;
let reconnectTimer = null;
let reconnectAttempts = 0;
let connectionGeneration = 0;

const processed = new Set();

const db = {
  users: {}
};

const sleep = ms =>
  new Promise(resolve => setTimeout(resolve, ms));

// =====================================
// DATABASE
// =====================================

async function saveDB() {
  await fs.mkdir(DATA_DIR, { recursive: true });

  const temp = DB_FILE + '.tmp';

  await fs.writeFile(
    temp,
    JSON.stringify(db, null, 2)
  );

  await fs.rename(temp, DB_FILE);
}

async function loadDB() {
  await fs.mkdir(DATA_DIR, { recursive: true });

  try {
    const saved = JSON.parse(
      await fs.readFile(DB_FILE, 'utf8')
    );

    db.users = saved.users || {};

    console.log('[DATABASE] Loaded');
  } catch {
    await saveDB();

    console.log('[DATABASE] Created');
  }
}

function getUser(jid) {
  if (!db.users[jid]) {
    db.users[jid] = {
      history: []
    };
  }

  return db.users[jid];
}

// =====================================
// MESSAGE UTILITIES
// =====================================

function getContent(message) {
  let content = message.message || {};

  for (let i = 0; i < 5; i++) {
    const next =
      content.ephemeralMessage?.message ||
      content.viewOnceMessage?.message ||
      content.viewOnceMessageV2?.message;

    if (!next) break;

    content = next;
  }

  return content;
}

function getText(message) {
  const m = getContent(message);

  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.documentMessage?.caption ||
    ''
  ).trim();
}

function normalizeJid(jid) {
  return String(jid || '')
    .split(':')[0]
    .split('@')[0];
}

function isGroup(jid) {
  return jid.endsWith('@g.us');
}

function mentionedBot(message) {
  const context =
    getContent(message).extendedTextMessage?.contextInfo;

  const mentions = context?.mentionedJid || [];

  const bot = normalizeJid(sock?.user?.id);

  return mentions.some(
    jid => normalizeJid(jid) === bot
  );
}

// =====================================
// WHATSAPP REPLY
// =====================================

async function reply(jid, text, quoted) {
  if (!sock || !text) return;

  await sock.sendMessage(
    jid,
    {
      text: String(text).slice(0, 12000)
    },
    quoted ? { quoted } : {}
  );
}

// =====================================
// GEMINI AI
// =====================================

async function askAI(jid, prompt) {
  if (!API_KEY) {
    return 'GEMINI_API_KEY belum dipasang di Railway Variables.';
  }

  const user = getUser(jid);

  const oldHistory = [...user.history];

  user.history.push({
    role: 'user',
    parts: [{ text: prompt }]
  });

  user.history = user.history.slice(-30);

  const controller = new AbortController();

  const timeout = setTimeout(
    () => controller.abort(),
    60000
  );

  try {
    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': API_KEY
        },
        signal: controller.signal,
        body: JSON.stringify({
          systemInstruction: {
            parts: [
              { text: SYSTEM_PROMPT }
            ]
          },
          contents: user.history,
          generationConfig: {
            temperature: 0.7,
            maxOutputTokens: 2048
          }
        })
      }
    );

    const data = await response.json();

    if (!response.ok) {
      console.error(
        '[GEMINI ERROR]',
        response.status,
        data.error?.message
      );

      user.history = oldHistory;

      return 'IAN AI sedang mengalami gangguan. Coba lagi nanti.';
    }

    const answer = data.candidates?.[0]?.content?.parts
      ?.map(part => part.text || '')
      .join('')
      .trim();

    if (!answer) {
      user.history = oldHistory;

      return 'IAN AI belum mendapatkan jawaban. Coba tanyakan kembali.';
    }

    user.history.push({
      role: 'model',
      parts: [{ text: answer }]
    });

    user.history = user.history.slice(-30);

    await saveDB();

    return answer;

  } catch (error) {
    user.history = oldHistory;

    console.error('[AI ERROR]', error.message);

    return 'Gagal menghubungi server AI. Silakan coba lagi.';
  } finally {
    clearTimeout(timeout);
  }
}

// =====================================
// RESET AI
// =====================================

async function resetAI(jid) {
  getUser(jid).history = [];

  await saveDB();

  return 'Percakapan IAN AI berhasil direset. 🤖';
}

// =====================================
// MESSAGE HANDLER
// =====================================

async function handleMessage(message) {
  const jid = message.key.remoteJid;

  if (!jid) return;
  if (message.key.fromMe) return;
  if (jid === 'status@broadcast') return;

  const group = isGroup(jid);

  // Grup hanya menjawab jika di-mention.
  if (group && !mentionedBot(message)) {
    return;
  }

  const text = getText(message);

  if (!text) return;

  const sender =
    message.key.participant || jid;

  const userJid = group
    ? `${jid}:${sender}`
    : sender;

  const lower = text.toLowerCase().trim();

  if (
    lower === 'reset ai' ||
    lower === 'reset percakapan'
  ) {
    await reply(
      jid,
      await resetAI(userJid),
      message
    );

    return;
  }

  console.log(
    '[MESSAGE]',
    group ? 'GROUP' : 'PRIVATE',
    text.slice(0, 100)
  );

  await reply(
    jid,
    '🤖 IAN AI sedang berpikir...',
    message
  );

  const answer = await askAI(userJid, text);

  await reply(jid, answer, message);
}

// =====================================
// MESSAGE EVENTS
// =====================================

function registerMessages(socket) {
  socket.ev.on(
    'messages.upsert',
    async ({ messages, type }) => {
      if (type !== 'notify') return;

      for (const message of messages) {
        try {
          const id = message.key.id;

          if (!id || processed.has(id)) continue;

          processed.add(id);

          if (processed.size > 3000) {
            processed.clear();
          }

          await handleMessage(message);

        } catch (error) {
          console.error(
            '[MESSAGE ERROR]',
            error.message
          );
        }
      }
    }
  );
}

// =====================================
// PAIRING SYSTEM
// =====================================

async function requestPairing(socket, generation, state) {
  if (state.creds.registered || !NUMBER) {
    return;
  }

  console.log('[PAIRING] Menunggu WebSocket siap...');

  for (let i = 0; i < 30; i++) {
    if (
      sock !== socket ||
      generation !== connectionGeneration ||
      state.creds.registered
    ) {
      return;
    }

    const ready =
      socket.ws?.readyState === 1;

    if (ready) {
      try {
        const code = await socket.requestPairingCode(NUMBER);

        console.log('================================');
        console.log('IAN AI PAIRING CODE:', code);
        console.log('================================');

        return;

      } catch (error) {
        console.error(
          '[PAIRING ERROR]',
          error.message
        );

        return;
      }
    }

    console.log(
      `[PAIRING] WebSocket belum siap (${i + 1}/30)`
    );

    await sleep(2000);
  }

  console.error(
    '[PAIRING] Timeout: WebSocket tidak berhasil siap.'
  );
}

// =====================================
// RECONNECT
// =====================================

function scheduleReconnect() {
  if (reconnectTimer) return;

  reconnectAttempts++;

  const delay = Math.min(
    5000 * Math.pow(2, reconnectAttempts - 1),
    60000
  );

  console.log(
    '[RECONNECT] Mencoba kembali dalam',
    delay / 1000,
    'detik.'
  );

  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    startBot();
  }, delay);
}

// =====================================
// START BOT
// =====================================

async function startBot() {
  if (starting) return;

  starting = true;

  const generation = ++connectionGeneration;

  try {
    await fs.mkdir(AUTH_DIR, { recursive: true });

    const { state, saveCreds } =
      await useMultiFileAuthState(AUTH_DIR);

    console.log('[WHATSAPP] Mengambil versi live...');

    const latest = await fetchLatestWaWebVersion();

    if (
      !latest?.version ||
      !Array.isArray(latest.version)
    ) {
      throw new Error('Versi WhatsApp Web tidak valid.');
    }

    console.log(
      '[WHATSAPP] Version:',
      latest.version.join('.')
    );

    const socket = makeWASocket({
      version: latest.version,
      auth: state,
      logger,

      browser: [
        'IAN AI',
        'Chrome',
        '1.0.0'
      ],

      printQRInTerminal: false,
      syncFullHistory: false,
      markOnlineOnConnect: false,
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 60000,
      keepAliveIntervalMs: 30000,
      emitOwnEvents: false
    });

    sock = socket;

    socket.ev.on('creds.update', saveCreds);

    registerMessages(socket);

    // Pairing loop tidak lagi berhenti
    // hanya karena WebSocket belum siap.
    if (!state.creds.registered) {
      requestPairing(socket, generation, state)
        .catch(error => {
          console.error(
            '[PAIRING FATAL]',
            error.message
          );
        });
    }

    socket.ev.on(
      'connection.update',
      update => {
        if (
          generation !== connectionGeneration ||
          sock !== socket
        ) {
          return;
        }

        const {
          connection,
          lastDisconnect,
          qr
        } = update;

        console.log(
          '[CONNECTION UPDATE]',
          JSON.stringify({
            connection,
            hasQR: Boolean(qr),
            wsReadyState: socket.ws?.readyState,
            error:
              lastDisconnect?.error?.message || null,
            statusCode:
              lastDisconnect?.error?.output?.statusCode || null
          })
        );

        if (connection === 'open') {
          starting = false;
          reconnectAttempts = 0;

          console.log('================================');
          console.log('IAN AI BERHASIL TERHUBUNG!');
          console.log('Nomor:', socket.user?.id);
          console.log('AI MODE: AUTOMATIC');
          console.log('================================');
        }

        if (connection === 'close') {
          starting = false;

          const code =
            lastDisconnect?.error?.output?.statusCode;

          console.error(
            '[WHATSAPP DISCONNECTED]',
            code,
            lastDisconnect?.error?.message
          );

          sock = null;

          if (code === DisconnectReason.loggedOut) {
            console.error(
              '[AUTH] Sesi logout. Penautan ulang diperlukan.'
            );

            return;
          }

          if (code === DisconnectReason.badSession) {
            console.error(
              '[AUTH] Sesi tidak valid. Perlu pemeriksaan autentikasi.'
            );

            return;
          }

          if (code === 405) {
            console.error(
              '[405] WhatsApp menolak handshake koneksi.'
            );
          }

          scheduleReconnect();
        }
      }
    );

    starting = false;

    console.log(
      '[WHATSAPP] Socket berhasil dibuat. Menunggu status koneksi...'
    );

  } catch (error) {
    starting = false;

    console.error(
      '[STARTUP ERROR]',
      error.message
    );

    scheduleReconnect();
  }
}

// =====================================
// APPLICATION
// =====================================

async function main() {
  console.log('================================');
  console.log('          IAN AI');
  console.log('       STARTING SYSTEM');
  console.log('================================');

  await loadDB();

  if (!API_KEY) {
    console.warn(
      '[WARNING] GEMINI_API_KEY belum dipasang.'
    );
  }

  if (!NUMBER) {
    console.warn(
      '[WARNING] WHATSAPP_NUMBER belum dipasang.'
    );
  }

  await startBot();
}

process.on('unhandledRejection', error => {
  console.error('[UNHANDLED REJECTION]', error);
});

process.on('uncaughtException', error => {
  console.error('[UNCAUGHT EXCEPTION]', error);
  process.exit(1);
});

main().catch(error => {
  console.error('[FATAL]', error);
  process.exit(1);
});
