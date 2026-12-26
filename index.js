
import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState,
  fetchLatestWaWebVersion
} from '@whiskeysockets/baileys';

import pino from 'pino';
import fs from 'node:fs/promises';
import path from 'node:path';

// ========================================
// IAN AI CONFIGURATION
// ========================================

const AUTH_DIR = process.env.AUTH_DIR || './auth_info';
const DATA_DIR = process.env.DATA_DIR || './data';

const WHATSAPP_NUMBER =
  (process.env.WHATSAPP_NUMBER || '').replace(/\D/g, '');

const GEMINI_API_KEY =
  process.env.GEMINI_API_KEY || '';

const GEMINI_MODEL =
  process.env.GEMINI_MODEL || 'gemini-2.5-flash';

const DB_FILE = path.join(DATA_DIR, 'ian-ai-data.json');

const logger = pino({ level: 'silent' });

const SYSTEM_PROMPT = `
Kamu adalah IAN AI, asisten kecerdasan buatan
yang pintar, ramah, natural, dan komunikatif.

Tugasmu:
- Menjawab semua pertanyaan pengguna.
- Memahami bahasa Indonesia dan Inggris.
- Membantu coding dan pemrograman.
- Membantu matematika dan teknologi.
- Membantu menulis dan menerjemahkan.
- Menjelaskan berbagai pengetahuan.
- Membantu menganalisis masalah.
- Menjadi teman diskusi yang menyenangkan.

Aturan:
1. Jawab sesuai bahasa pengguna.
2. Berikan jawaban yang jelas dan akurat.
3. Jangan mengarang informasi.
4. Jika tidak tahu, katakan dengan jujur.
5. Gunakan format yang mudah dibaca.
6. Jangan mengulang salam pada setiap jawaban.
7. Ingat konteks percakapan sebelumnya.
8. Jangan mengaku memiliki kemampuan yang tidak dimiliki.
9. Utamakan jawaban yang bermanfaat.
10. Jangan menyebut dirimu ChatGPT.
Nama kamu adalah IAN AI.
`;

// ========================================
// GLOBAL STATE
// ========================================

let sock = null;
let starting = false;
let reconnectTimer = null;
let pairingTimer = null;
let reconnectAttempts = 0;
let connectionGeneration = 0;

const processedMessages = new Set();

const db = {
  users: {},
  settings: {
    groupMentionOnly: true
  }
};

// ========================================
// DATABASE
// ========================================

async function loadDB() {
  await fs.mkdir(DATA_DIR, { recursive: true });

  try {
    const saved = JSON.parse(
      await fs.readFile(DB_FILE, 'utf8')
    );

    db.users = saved.users || {};
    db.settings = {
      ...db.settings,
      ...(saved.settings || {})
    };

    console.log('Database berhasil dimuat.');
  } catch {
    await saveDB();
    console.log('Database baru dibuat.');
  }
}

async function saveDB() {
  await fs.mkdir(DATA_DIR, { recursive: true });

  const temporaryFile = DB_FILE + '.tmp';

  await fs.writeFile(
    temporaryFile,
    JSON.stringify(db, null, 2)
  );

  await fs.rename(temporaryFile, DB_FILE);
}

function getUser(jid) {
  if (!db.users[jid]) {
    db.users[jid] = {
      history: [],
      createdAt: Date.now()
    };
  }

  return db.users[jid];
}

// ========================================
// MESSAGE UTILITIES
// ========================================

function unwrapMessage(message) {
  let content = message?.message || {};

  for (let i = 0; i < 5; i++) {
    const wrapped =
      content.ephemeralMessage?.message ||
      content.viewOnceMessage?.message ||
      content.viewOnceMessageV2?.message ||
      content.documentWithCaptionMessage?.message;

    if (!wrapped) break;

    content = wrapped;
  }

  return content;
}

function getText(message) {
  const content = unwrapMessage(message);

  return (
    content.conversation ||
    content.extendedTextMessage?.text ||
    content.imageMessage?.caption ||
    content.videoMessage?.caption ||
    content.documentMessage?.caption ||
    ''
  ).trim();
}

function getSender(message) {
  return (
    message.key.participant ||
    message.key.remoteJid
  );
}

function normalizeJid(jid) {
  return String(jid || '')
    .split(':')[0]
    .split('@')[0];
}

function isGroup(jid) {
  return jid.endsWith('@g.us');
}

function isBotMentioned(message) {
  const mentions =
    unwrapMessage(message)
      .extendedTextMessage
      ?.contextInfo
      ?.mentionedJid || [];

  const botNumber = normalizeJid(sock?.user?.id);

  return mentions.some(
    jid => normalizeJid(jid) === botNumber
  );
}

// ========================================
// WHATSAPP REPLY
// ========================================

async function reply(jid, text, quoted) {
  if (!sock || !text) return;

  const currentSocket = sock;

  await currentSocket.sendMessage(
    jid,
    {
      text: String(text).slice(0, 12000)
    },
    quoted ? { quoted } : {}
  );
}

// ========================================
// GEMINI AI
// ========================================

async function askAI(userJid, prompt) {
  if (!GEMINI_API_KEY) {
    return 'IAN AI belum dikonfigurasi. Tambahkan GEMINI_API_KEY di Railway Variables.';
  }

  const user = getUser(userJid);

  const previousHistory = [...user.history];

  user.history.push({
    role: 'user',
    parts: [{ text: prompt }]
  });

  // Maksimal 30 pesan dalam konteks.
  user.history = user.history.slice(-30);

  const controller = new AbortController();

  const timeout = setTimeout(
    () => controller.abort(),
    60000
  );

  try {
    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': GEMINI_API_KEY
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
            maxOutputTokens: 2048,
            topP: 0.95
          }
        })
      }
    );

    const data = await response.json();

    if (!response.ok) {
      console.error(
        'Gemini API error:',
        data.error?.message || response.status
      );

      user.history = previousHistory;

      if (response.status === 429) {
        return 'IAN AI sedang menerima terlalu banyak permintaan. Coba beberapa saat lagi.';
      }

      return 'Maaf, IAN AI sedang mengalami gangguan. Silakan coba lagi.';
    }

    const answer =
      data.candidates?.[0]?.content?.parts
        ?.map(part => part.text || '')
        .join('')
        .trim();

    if (!answer) {
      user.history = previousHistory;

      return 'Maaf, IAN AI belum bisa menghasilkan jawaban. Coba tanyakan kembali.';
    }

    user.history.push({
      role: 'model',
      parts: [{ text: answer }]
    });

    user.history = user.history.slice(-30);

    await saveDB();

    return answer;

  } catch (error) {
    user.history = previousHistory;

    console.error(
      'AI request error:',
      error.message
    );

    if (error.name === 'AbortError') {
      return 'Permintaan terlalu lama. Silakan coba kembali.';
    }

    return 'IAN AI gagal menghubungi server AI. Periksa koneksi.';
  } finally {
    clearTimeout(timeout);
  }
}

// ========================================
// RESET CONVERSATION
// ========================================

async function resetAI(jid) {
  const user = getUser(jid);

  user.history = [];

  await saveDB();

  return 'Percakapan berhasil direset. Kita mulai dari awal! 🤖';
}

// ========================================
// MESSAGE HANDLER
// ========================================

async function handleMessage(message) {
  const jid = message.key.remoteJid;

  if (!jid) return;
  if (message.key.fromMe) return;
  if (jid === 'status@broadcast') return;

  const group = isGroup(jid);

  // Grup hanya dijawab jika bot di-mention.
  if (group && !isBotMentioned(message)) {
    return;
  }

  const text = getText(message);

  if (!text) return;

  const sender = getSender(message);

  // Identitas percakapan dipisahkan per pengguna.
  const userJid = group
    ? `${jid}:${sender}`
    : sender;

  const lower = text.toLowerCase().trim();

  // Reset riwayat AI.
  if (
    lower === 'reset ai' ||
    lower === 'reset percakapan'
  ) {
    const result = await resetAI(userJid);

    await reply(jid, result, message);

    return;
  }

  console.log(
    `[IAN AI] ${group ? 'GROUP' : 'PRIVATE'} ${sender}: ${text.slice(0, 100)}`
  );

  await reply(
    jid,
    '🤖 IAN AI sedang berpikir...',
    message
  );

  const answer = await askAI(userJid, text);

  await reply(jid, answer, message);
}

// ========================================
// MESSAGE EVENTS
// ========================================

function registerMessageEvents(socket) {
  socket.ev.on(
    'messages.upsert',
    async ({ messages, type }) => {
      if (type !== 'notify') return;

      for (const message of messages) {
        try {
          const messageId = message.key.id;

          if (!messageId) continue;

          if (processedMessages.has(messageId)) {
            continue;
          }

          processedMessages.add(messageId);

          if (processedMessages.size > 2000) {
            processedMessages.clear();
          }

          await handleMessage(message);

        } catch (error) {
          console.error(
            'Message handler error:',
            error.message
          );
        }
      }
    }
  );
}

// ========================================
// CONNECTION VERSION RESOLVER
// ========================================

async function getWhatsAppVersion() {
  console.log(
    '[IAN AI] Mengambil versi WhatsApp Web...'
  );

  const result = await fetchLatestWaWebVersion();

  if (
    !result ||
    !result.isLatest ||
    !Array.isArray(result.version) ||
    result.version.length !== 3
  ) {
    throw new Error(
      'Versi WhatsApp Web live tidak berhasil diperoleh. Tidak menggunakan versi lama secara diam-diam.'
    );
  }

  console.log(
    '[IAN AI] WhatsApp Web version:',
    result.version.join('.')
  );

  return result.version;
}

// ========================================
// PAIRING CODE
// ========================================

function schedulePairing(socket, generation, state) {
  if (state.creds.registered) {
    console.log(
      '[IAN AI] Sesi WhatsApp sudah terdaftar.'
    );

    return;
  }

  if (!WHATSAPP_NUMBER) {
    console.log(
      '[IAN AI] Tambahkan WHATSAPP_NUMBER di Railway Variables.'
    );

    return;
  }

  clearTimeout(pairingTimer);

  pairingTimer = setTimeout(async () => {
    if (
      sock !== socket ||
      generation !== connectionGeneration ||
      !socket.ws ||
      socket.ws.readyState !== 1
    ) {
      return;
    }

    try {
      const code = await socket.requestPairingCode(
        WHATSAPP_NUMBER
      );

      console.log('==============================');
      console.log('IAN AI PAIRING CODE:', code);
      console.log('==============================');

    } catch (error) {
      console.error(
        '[IAN AI] Pairing error:',
        error.message
      );
    }
  }, 5000);
}

// ========================================
// RECONNECT
// ========================================

function scheduleReconnect() {
  if (reconnectTimer) return;

  reconnectAttempts++;

  const delay = Math.min(
    5000 * Math.pow(2, reconnectAttempts - 1),
    60000
  );

  console.log(
    `[IAN AI] Reconnect dalam ${Math.round(delay / 1000)} detik.`
  );

  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;

    startBot();
  }, delay);
}

// ========================================
// START BOT
// ========================================

async function startBot() {
  if (starting) return;

  starting = true;

  const generation = ++connectionGeneration;

  try {
    await fs.mkdir(AUTH_DIR, {
      recursive: true
    });

    const { state, saveCreds } =
      await useMultiFileAuthState(AUTH_DIR);

    const version = await getWhatsAppVersion();

    const socket = makeWASocket({
      version,

      auth: state,

      logger,

      browser: [
        'IAN AI',
        'Chrome',
        '1.0.0'
      ],

      syncFullHistory: false,

      markOnlineOnConnect: false,

      connectTimeoutMs: 60000,

      defaultQueryTimeoutMs: 60000,

      keepAliveIntervalMs: 30000,

      retryRequestDelayMs: 2000,

      emitOwnEvents: false
    });

    sock = socket;

    socket.ev.on(
      'creds.update',
      saveCreds
    );

    registerMessageEvents(socket);

    socket.ev.on(
      'connection.update',
      async update => {
        const {
          connection,
          lastDisconnect
        } = update;

        if (
          generation !== connectionGeneration ||
          sock !== socket
        ) {
          return;
        }

        if (connection === 'connecting') {
          console.log(
            '[IAN AI] Menghubungkan ke WhatsApp...'
          );
        }

        if (connection === 'open') {
          starting = false;
          reconnectAttempts = 0;

          clearTimeout(pairingTimer);

          console.log('==============================');
          console.log('IAN AI BERHASIL TERHUBUNG');
          console.log('Nomor:', socket.user?.id);
          console.log('Mode: AI AUTOMATIC');
          console.log('==============================');
        }

        if (connection === 'close') {
          starting = false;

          clearTimeout(pairingTimer);

          const error =
            lastDisconnect?.error;

          const code =
            error?.output?.statusCode;

          console.error(
            '[IAN AI] WhatsApp disconnect:',
            code,
            error?.message || ''
          );

          sock = null;

          if (
            code === DisconnectReason.loggedOut
          ) {
            console.error(
              '[IAN AI] Sesi logout. Perlu penautan ulang.'
            );

            return;
          }

          if (
            code === DisconnectReason.badSession
          ) {
            console.error(
              '[IAN AI] Sesi tidak valid. Periksa autentikasi.'
            );

            return;
          }

          if (code === 405) {
            console.error(
              '[IAN AI] WhatsApp menolak versi klien. Versi live akan diperiksa kembali saat reconnect.'
            );
          }

          scheduleReconnect();
        }
      }
    );

    // Pairing hanya diminta untuk sesi yang belum terdaftar.
    schedulePairing(socket, generation, state);

  } catch (error) {
    starting = false;

    console.error(
      '[IAN AI] Startup error:',
      error.message
    );

    scheduleReconnect();
  }
}

// ========================================
// START APPLICATION
// ========================================

async function main() {
  console.log('==============================');
  console.log('       IAN AI STARTING');
  console.log('==============================');

  if (!GEMINI_API_KEY) {
    console.warn(
      '[IAN AI] GEMINI_API_KEY belum dipasang.'
    );
  }

  await loadDB();

  await startBot();
}

process.on('unhandledRejection', error => {
  console.error(
    '[IAN AI] Unhandled rejection:',
    error
  );
});

process.on('uncaughtException', error => {
  console.error(
    '[IAN AI] Uncaught exception:',
    error
  );

  process.exit(1);
});

main().catch(error => {
  console.error(
    '[IAN AI] Fatal error:',
    error
  );

  process.exit(1);
});
