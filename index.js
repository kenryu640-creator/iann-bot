
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestWaWebVersion
} from '@whiskeysockets/baileys';

import pino from 'pino';
import fs from 'node:fs';

const AUTH_DIR = process.env.AUTH_DIR || './auth_info';
const WHATSAPP_NUMBER = (process.env.WHATSAPP_NUMBER || '').replace(/\D/g, '');

let reconnectTimer;
let isConnecting = false;
let reconnectAttempts = 0;
let pairingRequested = false;

async function startBot() {
  if (isConnecting) return;
  isConnecting = true;

  try {
    fs.mkdirSync(AUTH_DIR, { recursive: true });

    const { state, saveCreds } =
      await useMultiFileAuthState(AUTH_DIR);

    const { version } = await fetchLatestWaWebVersion();

    console.log('Versi WhatsApp Web:', version);

    const sock = makeWASocket({
      version,
      auth: state,
      logger: pino({ level: 'silent' }),
      printQRInTerminal: false,
      browser: ['Ian MultiBot', 'Chrome', '145.0.0'],
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 60000,
      keepAliveIntervalMs: 30000,
      markOnlineOnConnect: false
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (
        qr &&
        !state.creds.registered &&
        !pairingRequested
      ) {
        pairingRequested = true;

        if (!WHATSAPP_NUMBER) {
          console.log('Isi WHATSAPP_NUMBER di Railway Variables.');
          return;
        }

        try {
          const code = await sock.requestPairingCode(
            WHATSAPP_NUMBER
          );

          console.log('KODE PAIRING:', code);
          console.log('Masukkan kode melalui Perangkat Tertaut.');
        } catch (err) {
          pairingRequested = false;
          console.error('PAIRING ERROR:', err.message);
        }
      }

      if (connection === 'open') {
        console.log('WhatsApp berhasil terhubung!');
        reconnectAttempts = 0;
        pairingRequested = false;
        isConnecting = false;
      }

      if (connection === 'close') {
        const status =
          lastDisconnect?.error?.output?.statusCode;

        console.log('Koneksi terputus:', status);
        isConnecting = false;

        if (status === DisconnectReason.loggedOut) {
          console.log('Session logout. Pairing ulang diperlukan.');
          return;
        }

        if (reconnectTimer) clearTimeout(reconnectTimer);

        reconnectAttempts++;
        const delay = Math.min(reconnectAttempts * 5000, 60000);

        console.log(`Reconnect dalam ${delay / 1000} detik`);

        reconnectTimer = setTimeout(() => {
          startBot().catch(console.error);
        }, delay);
      }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify') return;

      for (const msg of messages) {
        if (!msg.message || msg.key.fromMe) continue;

        const jid = msg.key.remoteJid;
        if (!jid || jid.endsWith('@g.us')) continue;

        const text =
          msg.message.conversation ||
          msg.message.extendedTextMessage?.text ||
          '';

        const command = text.trim().toLowerCase();

        if (command === 'ping') {
          await sock.sendMessage(jid, {
            text: 'Pong! Ian MultiBot aktif.'
          });
        }

        if (command === 'menu') {
          await sock.sendMessage(jid, {
            text: `IAN MULTIBOT

Fitur:
- ping
- menu

Status: Aktif`
          });
        }
      }
    });

  } catch (err) {
    console.error('BOT ERROR:', err.message);
    isConnecting = false;

    reconnectTimer = setTimeout(() => {
      startBot().catch(console.error);
    }, 15000);
  }
}

startBot().catch(console.error);
