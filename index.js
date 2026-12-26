
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason
} from 'baileys';

import pino from 'pino';
import readline from 'node:readline';
import { GoogleGenerativeAI } from '@google/generative-ai';

const API_KEY = process.env.GEMINI_API_KEY;
const AUTH_DIR = './auth_info';

if (!API_KEY) {
  console.error('GEMINI_API_KEY belum diatur!');
  process.exit(1);
}

const genAI = new GoogleGenerativeAI(API_KEY);

const model = genAI.getGenerativeModel({
  model: 'gemini-2.5-flash',
  systemInstruction: `
Kamu adalah Ian AI, asisten WhatsApp yang cerdas,
ramah, santai, dan bisa membantu berbagai pertanyaan.
Gunakan bahasa yang sesuai dengan pengguna.
Jawab secara natural dan tidak bertele-tele.
`
});

const histories = new Map();

async function askGemini(chatId, text) {
  if (!histories.has(chatId)) {
    histories.set(chatId, []);
  }

  const history = histories.get(chatId);

  const chat = model.startChat({
    history: history
  });

  const result = await chat.sendMessage(text);
  const answer = result.response.text();

  history.push(
    { role: 'user', parts: [{ text }] },
    { role: 'model', parts: [{ text: answer }] }
  );

  if (history.length > 20) {
    history.splice(0, 2);
  }

  return answer;
}

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout
});

function askNumber() {
  return new Promise(resolve => {
    rl.question(
      'Masukkan nomor WhatsApp (628xxxxxxxxxx): ',
      resolve
    );
  });
}

let reconnecting = false;

async function startBot() {
  const { state, saveCreds } =
    await useMultiFileAuthState(AUTH_DIR);

  const sock = makeWASocket({
    auth: state,
    logger: pino({ level: 'silent' }),
    browser: ['Ian AI', 'Chrome', '20.0.0'],
    markOnlineOnConnect: false
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect } = update;

    if (connection === 'open') {
      reconnecting = false;
      console.log('Ian AI berhasil terhubung!');
    }

    if (connection === 'close') {
      const code =
        lastDisconnect?.error?.output?.statusCode;

      console.log('Koneksi terputus:', code);

      if (
        code !== DisconnectReason.loggedOut &&
        !reconnecting
      ) {
        reconnecting = true;
        setTimeout(() => {
          startBot().catch(console.error);
        }, 3000);
      }
    }
  });

  if (!state.creds.registered) {
    const phoneNumber = await askNumber();

    const pairingCode =
      await sock.requestPairingCode(
        phoneNumber.replace(/\D/g, '')
      );

    console.log('\nPAIRING CODE:', pairingCode);
    console.log('Masukkan kode di WhatsApp perangkat tertaut.');

    rl.close();
  }

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;

    for (const msg of messages) {
      try {
        if (!msg.message) continue;
        if (msg.key.fromMe) continue;

        const chatId = msg.key.remoteJid;

        if (!chatId) continue;
        if (chatId === 'status@broadcast') continue;

        const text =
          msg.message.conversation ||
          msg.message.extendedTextMessage?.text ||
          '';

        if (!text.trim()) continue;

        console.log('Pesan masuk:', text);

        await sock.sendPresenceUpdate('composing', chatId);

        const answer = await askGemini(chatId, text);

        await sock.sendMessage(
          chatId,
          { text: answer },
          { quoted: msg }
        );

        await sock.sendPresenceUpdate('paused', chatId);

      } catch (error) {
        console.error('Error pesan:', error);

        try {
          await sock.sendMessage(msg.key.remoteJid, {
            text: 'Maaf, Ian AI sedang mengalami gangguan. Coba lagi nanti.'
          });
        } catch {}
      }
    }
  });
}

startBot().catch(console.error);
