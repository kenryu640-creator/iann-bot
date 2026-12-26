
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason
} from 'baileys';

import pino from 'pino';
import fs from 'node:fs/promises';
import path from 'node:path';

const WHATSAPP_NUMBER = (process.env.WHATSAPP_NUMBER || '').replace(/\D/g, '');
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';
const AUTH_DIR = process.env.AUTH_DIR || './auth_info';

const histories = new Map();
let reconnectTimer = null;
let starting = false;
let stopped = false;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function askGemini(chatId, prompt) {
  if (!GEMINI_API_KEY) {
    throw new Error('GEMINI_API_KEY belum diisi di Railway Variables.');
  }

  const history = histories.get(chatId) || [];

  const contents = [
    ...history,
    {
      role: 'user',
      parts: [{ text: prompt }]
    }
  ];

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
            text: 'Kamu adalah Ian AI, asisten WhatsApp yang cerdas, ramah, santai, dan membantu. Jawab dalam bahasa pengguna, terutama bahasa Indonesia. Jawab jelas dan natural.'
          }]
        },
        contents
      })
    }
  );

  const data = await response.json();

  if (!response.ok) {
    throw new Error(data?.error?.message || 'Gemini gagal merespons.');
  }

  const answer =
    data?.candidates?.[0]?.content?.parts
      ?.map(part => part.text || '')
      .join('') || 'AI tidak memberikan jawaban.';

  history.push(
    { role: 'user', parts: [{ text: prompt }] },
    { role: 'model', parts: [{ text: answer }] }
  );

  if (history.length > 20) {
    history.splice(0, 2);
  }

  histories.set(chatId, history);

  return answer;
}

function extractText(message) {
  const m = message?.message || {};

  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    ''
  ).trim();
}

async function startBot() {
  if (starting || stopped) return;

  starting = true;

  try {
    await fs.mkdir(AUTH_DIR, { recursive: true });

    const { state, saveCreds } =
      await useMultiFileAuthState(AUTH_DIR);

    const sock = makeWASocket({
      auth: state,
      logger: pino({ level: 'silent' }),
      browser: ['Ian Gemini', 'Chrome', '20.0.0'],
      markOnlineOnConnect: false,
      syncFullHistory: false
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async update => {
      const { connection, lastDisconnect } = update;

      if (connection === 'open') {
        console.log('IAN GEMINI BERHASIL TERHUBUNG!');
      }

      if (connection === 'close') {
        const code =
          lastDisconnect?.error?.output?.statusCode;

        console.log('Koneksi terputus:', code);
        console.log(
          'Detail:',
          lastDisconnect?.error?.message || 'Tidak tersedia'
        );

        if (code === DisconnectReason.loggedOut) {
          console.log('Session logout. Pairing ulang diperlukan.');
          stopped = true;
          return;
        }

        if (!reconnectTimer && !stopped) {
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            startBot().catch(console.error);
          }, 5000);
        }
      }
    });

    if (!state.creds.registered) {
      if (!WHATSAPP_NUMBER) {
        throw new Error(
          'WHATSAPP_NUMBER belum diisi di Railway Variables.'
        );
      }

      console.log('Menunggu WebSocket siap...');

      await Promise.race([
        sock.waitForSocketOpen(),
        sleep(20000).then(() => {
          throw new Error('Timeout menunggu WebSocket.');
        })
      ]);

      console.log('Meminta Pairing Code...');

      const code = await sock.requestPairingCode(
        WHATSAPP_NUMBER
      );

      console.log('==============================');
      console.log('IAN GEMINI PAIRING CODE:', code);
      console.log('==============================');
      console.log(
        'WhatsApp > Perangkat tertaut > Tautkan dengan nomor telepon'
      );
    }

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify') return;

      for (const msg of messages) {
        try {
          if (!msg.message || msg.key.fromMe) continue;

          const jid = msg.key.remoteJid;

          if (!jid || jid === 'status@broadcast') continue;

          const text = extractText(msg);

          if (!text) continue;

          console.log('Pesan masuk:', text);

          await sock.sendPresenceUpdate('composing', jid);

          const answer = await askGemini(jid, text);

          await sock.sendMessage(
            jid,
            { text: answer },
            { quoted: msg }
          );

          await sock.sendPresenceUpdate('paused', jid);

        } catch (error) {
          console.error('Gagal membalas pesan:', error);

          try {
            await sock.sendMessage(msg.key.remoteJid, {
              text: 'Maaf, Ian AI sedang mengalami gangguan. Coba lagi nanti.'
            });
          } catch {}
        }
      }
    });

  } catch (error) {
    console.error('Startup error:', error);

    if (!reconnectTimer && !stopped) {
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        startBot().catch(console.error);
      }, 10000);
    }
  } finally {
    starting = false;
  }
}

process.on('uncaughtException', error => {
  console.error('Uncaught Exception:', error);
});

process.on('unhandledRejection', error => {
  console.error('Unhandled Rejection:', error);
});

console.log('==============================');
console.log('IAN GEMINI BOT');
console.log('==============================');

startBot().catch(console.error);
