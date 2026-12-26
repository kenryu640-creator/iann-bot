
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason
} from 'baileys';

import pino from 'pino';
import fs from 'node:fs';

const AUTH_DIR = process.env.AUTH_DIR || './auth_info';
const WHATSAPP_NUMBER = (process.env.WHATSAPP_NUMBER || '').replace(/\D/g, '');

let reconnectTimer;
let isConnecting = false;
let pairingRequested = false;
let reconnectAttempts = 0;

const logger = pino({ level: 'silent' });

async function startBot() {
  if (isConnecting) return;

  isConnecting = true;

  try {
    fs.mkdirSync(AUTH_DIR, { recursive: true });

    const { state, saveCreds } =
      await useMultiFileAuthState(AUTH_DIR);

    const sock = makeWASocket({
      version: [2, 3000, 1033893291],
      auth: state,
      logger,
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
          console.log('WHATSAPP_NUMBER belum diisi di Railway.');
          return;
        }

        try {
          const code = await sock.requestPairingCode(
            WHATSAPP_NUMBER
          );

          console.log('==============================');
          console.log('KODE PAIRING:', code);
          console.log('==============================');
          console.log('Masukkan kode di WhatsApp > Perangkat tertaut.');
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

        if (status === 405) {
          console.log('HTTP 405: koneksi ditolak. Menghentikan reconnect otomatis agar tidak loop.');
          return;
        }

        if (reconnectTimer) clearTimeout(reconnectTimer);

        reconnectAttempts++;

        const delay = Math.min(
          5000 * reconnectAttempts,
          60000
        );

        console.log(`Reconnect dalam ${delay / 1000} detik...`);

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

    if (reconnectTimer) clearTimeout(reconnectTimer);

    reconnectTimer = setTimeout(() => {
      startBot().catch(console.error);
    }, 15000);
  }
}

fs.mkdirSync(AUTH_DIR, { recursive: true });

startBot().catch(console.error);
