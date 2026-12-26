
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason
} from "@whiskeysockets/baileys";

import pino from "pino";
import fs from "node:fs/promises";

const CONFIG = {
  authDir: "./auth_info",
  dataDir: "./data",
  dbFile: "./data/ian-memory.json",
  geminiModel: "gemini-3.5-flash-lite",
  maxHistory: 20
};

const PHONE_NUMBER = process.env.WHATSAPP_NUMBER?.replace(/\D/g, "");
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;

const SYSTEM_PROMPT = `
Kamu adalah IAN AI, asisten AI yang ramah, cerdas, dan membantu.
Jawab semua pertanyaan dengan jelas dan sesuai konteks.
Gunakan bahasa yang dipakai pengguna.
Jangan mengarang informasi jika tidak tahu.
`;

let database = { conversations: {} };
let reconnecting = false;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function initialize() {
  await fs.mkdir(CONFIG.dataDir, { recursive: true });
  await fs.mkdir(CONFIG.authDir, { recursive: true });

  try {
    const raw = await fs.readFile(CONFIG.dbFile, "utf8");
    database = JSON.parse(raw);
    if (!database.conversations) database.conversations = {};
    console.log("[DATABASE] Loaded");
  } catch {
    await saveDatabase();
    console.log("[DATABASE] Created");
  }
}

async function saveDatabase() {
  await fs.writeFile(
    CONFIG.dbFile,
    JSON.stringify(database, null, 2)
  );
}

function getConversationKey(jid, sender) {
  return `${jid}:${sender || jid}`;
}

function getMessageText(message) {
  const msg = message?.message;
  if (!msg) return "";

  return (
    msg.conversation ||
    msg.extendedTextMessage?.text ||
    msg.imageMessage?.caption ||
    msg.videoMessage?.caption ||
    msg.documentMessage?.caption ||
    msg.buttonsResponseMessage?.selectedButtonId ||
    msg.listResponseMessage?.singleSelectReply?.selectedRowId ||
    ""
  ).trim();
}

async function askGemini(key, prompt) {
  if (!GEMINI_API_KEY) {
    throw new Error("GEMINI_API_KEY belum diatur di Railway");
  }

  if (!database.conversations[key]) {
    database.conversations[key] = [];
  }

  const history = database.conversations[key];

  const contents = [
    ...history,
    {
      role: "user",
      parts: [{ text: prompt }]
    }
  ];

  const url =
    `https://generativelanguage.googleapis.com/v1beta/models/${CONFIG.geminiModel}:generateContent?key=${GEMINI_API_KEY}`;

  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      systemInstruction: {
        parts: [{ text: SYSTEM_PROMPT }]
      },
      contents,
      generationConfig: {
        temperature: 0.7,
        maxOutputTokens: 2048
      }
    })
  });

  const result = await response.json();

  if (!response.ok) {
    throw new Error(
      result.error?.message || `Gemini HTTP ${response.status}`
    );
  }

  const answer = result.candidates?.[0]?.content?.parts
    ?.map(part => part.text || "")
    .join("")
    .trim();

  if (!answer) {
    throw new Error("Gemini tidak memberikan jawaban");
  }

  database.conversations[key].push(
    { role: "user", parts: [{ text: prompt }] },
    { role: "model", parts: [{ text: answer }] }
  );

  database.conversations[key] =
    database.conversations[key].slice(-CONFIG.maxHistory);

  await saveDatabase();

  return answer;
}

async function connectWhatsApp() {
  if (reconnecting) return;
  reconnecting = true;

  try {
    console.log("[WHATSAPP] Menyiapkan autentikasi...");

    const { state, saveCreds } =
      await useMultiFileAuthState(CONFIG.authDir);

    const sock = makeWASocket({
      auth: state,
      logger: pino({ level: "silent" }),
      browser: ["IAN AI", "Chrome", "20.0.0"],
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 60000,
      markOnlineOnConnect: false,
      syncFullHistory: false
    });

    sock.ev.on("creds.update", saveCreds);

    let pairingRequested = false;

    sock.ev.on("connection.update", async update => {
      const { connection, qr, lastDisconnect } = update;

      console.log("[CONNECTION]", {
        connection: connection || null,
        hasQR: !!qr,
        error: lastDisconnect?.error?.message || null,
        statusCode: lastDisconnect?.error?.output?.statusCode || null
      });

      // PAIRING HANYA DIMULAI SETELAH QR EVENT MUNCUL
      if (
        qr &&
        !sock.authState.creds.registered &&
        !pairingRequested
      ) {
        pairingRequested = true;

        try {
          if (!PHONE_NUMBER) {
            throw new Error(
              "WHATSAPP_NUMBER belum diatur di Railway Variables"
            );
          }

          console.log("[PAIRING] WhatsApp siap, meminta kode...");

          const code = await sock.requestPairingCode(PHONE_NUMBER);

          console.log("[PAIRING] KODE:", code);
          console.log("[PAIRING] Buka WhatsApp > Perangkat tertaut > Tautkan perangkat > Tautkan dengan nomor telepon.");

        } catch (error) {
          pairingRequested = false;
          console.error("[PAIRING ERROR]", error.message);
        }
      }

      if (connection === "open") {
        console.log("[WHATSAPP] Berhasil terhubung!");
        reconnecting = false;
      }

      if (connection === "close") {
        reconnecting = false;

        const statusCode =
          lastDisconnect?.error?.output?.statusCode;

        console.log("[WHATSAPP] Koneksi terputus:", statusCode);

        if (statusCode === DisconnectReason.loggedOut) {
          console.log("[WHATSAPP] Akun logout. Perlu pairing ulang.");
          return;
        }

        console.log("[WHATSAPP] Menghubungkan ulang...");
        await sleep(3000);
        connectWhatsApp();
      }
    });

    sock.ev.on("messages.upsert", async ({ messages, type }) => {
      if (type !== "notify") return;

      for (const message of messages) {
        try {
          if (!message.message) continue;
          if (message.key.fromMe) continue;

          const jid = message.key.remoteJid;

          if (!jid || jid === "status@broadcast") continue;
          if (jid.endsWith("@newsletter")) continue;

          const isGroup = jid.endsWith("@g.us");

          const sender = isGroup
            ? message.key.participant
            : jid;

          const text = getMessageText(message);
          if (!text) continue;

          const botJid = sock.user?.id?.split(":")[0];

          const mentionedJids =
            message.message?.extendedTextMessage
              ?.contextInfo?.mentionedJid || [];

          const isMentioned = mentionedJids.some(
            id => id.split("@")[0].split(":")[0] === botJid
          );

          if (isGroup && !isMentioned) continue;

          const cleanedText = text
            .replace(/@\d{5,}/g, "")
            .trim();

          if (!cleanedText) continue;

          const key = getConversationKey(jid, sender);

          if (cleanedText.toLowerCase() === "reset ai") {
            delete database.conversations[key];
            await saveDatabase();

            await sock.sendMessage(
              jid,
              { text: "Percakapan AI berhasil direset." },
              { quoted: message }
            );

            continue;
          }

          console.log("[MESSAGE]", {
            from: jid,
            group: isGroup,
            text: cleanedText.slice(0, 100)
          });

          await sock.sendPresenceUpdate("composing", jid);

          const answer = await askGemini(key, cleanedText);

          await sock.sendMessage(
            jid,
            { text: answer },
            { quoted: message }
          );

          await sock.sendPresenceUpdate("paused", jid);

        } catch (error) {
          console.error("[MESSAGE ERROR]", error.message);

          try {
            await sock.sendMessage(
              message.key.remoteJid,
              {
                text: "Maaf, IAN AI sedang mengalami gangguan. Coba lagi sebentar."
              },
              { quoted: message }
            );
          } catch {}
        }
      }
    });

    console.log("[WHATSAPP] Socket berhasil dibuat.");

  } catch (error) {
    reconnecting = false;
    console.error("[START ERROR]", error);

    await sleep(5000);
    connectWhatsApp();
  }
}

async function start() {
  console.log("================================");
  console.log("          IAN AI");
  console.log("       STARTING SYSTEM");
  console.log("================================");

  await initialize();
  await connectWhatsApp();
}

start().catch(error => {
  console.error("[FATAL ERROR]", error);
  process.exit(1);
});
