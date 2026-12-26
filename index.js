
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason
} from 'baileys';

import pino from 'pino';
import fs from 'node:fs';

const AUTH_DIR = process.env.AUTH_DIR || './auth_info';
const WHATSAPP_NUMBER = (process.env.WHATSAPP_NUMBER || '').replace(/\D/g, '');

let isConnecting = false;

async function startBot() {
  if (isConnecting) return;
  isConnecting = true;

  try {
    fs.mkdirSync(AUTH_DIR, { recursive: true });

    const { state, saveCreds } =
      await useMultiFileAuthState(AUTH_DIR);

    const sock = makeWASocket({
      auth: state,
      logger: pino({ level: 'silent' }),
      printQRInTerminal: false,
      browser: ['Ian MultiBot', 'Chrome', '120.0.0'],
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 60000,
      keepAliveIntervalMs: 30000,
      markOnlineOnConnect: false
    });

    sock.ev.on('creds.update', saveCreds);

    let pairingRequested = false;

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr && !state.creds.registered && !pairingRequested) {
        pairingRequested = true;

        if (!WHATSAPP_NUMBER) {
          console.log('Isi WHATSAPP_NUMBER di Railway Variables.');
          return;
        }

        try {
          const code = await sock.requestPairingCode(
            WHATSAPP_NUMBER
          );

          console.log('==============================');
          console.log('KODE PAIRING WHATSAPP:', code);
          console.log('Masukkan di Perangkat Tertaut');
          console.log('==============================');
        } catch (err) {
          pairingRequested = false;
          console.error('PAIRING GAGAL:', err.message);
        }
      }

      if (connection === 'open') {
        console.log('WhatsApp berhasil terhubung!');
      }

      if (connection === 'close') {
        const status =
          lastDisconnect?.error?.output?.statusCode;

        console.log('Koneksi terputus:', status);

        if (status !== DisconnectReason.loggedOut) {
          isConnecting = false;
          setTimeout(startBot, 5000);
        } else {
          console.log('Session logout. Perlu pairing ulang.');
          isConnecting = false;
        }
      }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify') return;

      const msg = messages[0];
      if (!msg?.message || msg.key.fromMe) return;

      const jid = msg.key.remoteJid;
      if (!jid || jid.endsWith('@g.us')) return;

      const text =
        msg.message.conversation ||
        msg.message.extendedTextMessage?.text ||
        '';

      if (!text.trim()) return;

      if (text.toLowerCase() === 'ping') {
        await sock.sendMessage(jid, {
          text: 'Pong! Ian MultiBot aktif.'
        });
      }
    });

  } catch (err) {
    console.error('BOT ERROR:', err);
    isConnecting = false;
    setTimeout(startBot, 10000);
  }
}

startBot();
