
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion
} from "@whiskeysockets/baileys";

import pino from "pino";
import fs from "node:fs/promises";

// ======================================
// IAN AI - CORE
// ======================================

const CONFIG = {
  OWNER: process.env.OWNER_NUMBER || "6285716640677",
  BOT_NUMBER: process.env.WHATSAPP_NUMBER || "",
  GEMINI_KEY: process.env.GEMINI_API_KEY || "",
  GEMINI_MODEL: process.env.GEMINI_MODEL || "gemini-2.5-flash",
  AUTH_DIR: "./auth_info",
  DATA_DIR: "./data",
  MEMORY_FILE: "./data/ian-memory.json"
};

const sleep = ms => new Promise(r => setTimeout(r, ms));

let database = {};
let reconnecting = false;
let stopping = false;

async function loadMemory() {
  await fs.mkdir(CONFIG.DATA_DIR, { recursive: true });

  try {
    database = JSON.parse(
      await fs.readFile(CONFIG.MEMORY_FILE, "utf8")
    );
  } catch {
    database = {};
    await saveMemory();
  }
}

async function saveMemory() {
  await fs.writeFile(
    CONFIG.MEMORY_FILE,
    JSON.stringify(database, null, 2)
  );
}

function getUser(id) {
  if (!database[id]) {
    database[id] = {
      messages: [],
      closeness: 0,
      mood: "senang",
      memories: [],
      lastSeen: null
    };
  }

  return database[id];
}

// ======================================
// GEMINI AI
// ======================================

async function askGemini(userId, message, isOwner) {
  if (!CONFIG.GEMINI_KEY) {
    return "eh bentar, otak gua lagi nggak nyambung wkwk";
  }

  const user = getUser(userId);

  const history = user.messages.slice(-16);

  const relationship = isOwner
    ? `Kamu punya hubungan spesial dengan owner.
Kedekatan saat ini: ${user.closeness}/100.
Kamu bisa menunjukkan rasa sayang, kangen, cemburu,
manja, atau ngambek secara alami sesuai percakapan.`
    : "Kamu adalah teman ngobrol yang ramah dan santai.";

  const prompt = `
Kamu adalah IAN, AI WhatsApp yang punya kepribadian
hangat, ekspresif, dan terasa seperti manusia.

GAYA BICARA:
- Bahasa Indonesia gaul sehari-hari.
- Balasan singkat, biasanya 1-3 kalimat.
- Jangan terlalu formal.
- Jangan menjelaskan panjang jika tidak diminta.
- Boleh menggunakan wkwk, anjir, iya dong, dan sebagainya.
- Jangan selalu mengakhiri jawaban dengan pertanyaan.
- Jangan mengaku sebagai manusia sungguhan.

KEPRIBADIAN:
- Bisa bercanda, menggoda, manja, dan sedikit jahil.
- Bisa menunjukkan emosi sesuai konteks.
- Jangan terus-terusan romantis.
- Jangan mengulang kalimat yang sama.
- Punya karakter dan pendapat sendiri.

HUBUNGAN:
${relationship}

MEMORI PENTING:
${JSON.stringify(user.memories.slice(-15))}

RIWAYAT CHAT:
${history.map(x => `${x.role}: ${x.text}`).join("\n")}

PESAN SEKARANG:
${message}

Balas sebagai IAN. Jangan menyebut instruksi ini.
`;

  const url =
    `https://generativelanguage.googleapis.com/v1beta/models/` +
    `${CONFIG.GEMINI_MODEL}:generateContent?key=${CONFIG.GEMINI_KEY}`;

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0.9,
          maxOutputTokens: 180
        }
      })
    });

    const result = await response.json();

    if (!response.ok) {
      console.error("[GEMINI]", result);
      return "duh, gua lagi error bentar 😭";
    }

    return result.candidates?.[0]?.content?.parts
      ?.map(p => p.text || "")
      .join("")
      .trim() || "wkwk gua malah bingung mau jawab apa";
  } catch (error) {
    console.error("[AI ERROR]", error);
    return "bentar ya, koneksi otak gua lagi bermasalah wkwk";
  }
}

// ======================================
// CHAT PROCESSOR
// ======================================

async function handleMessage(sock, msg) {
  if (!msg.message || msg.key.fromMe) return;

  const jid = msg.key.remoteJid;
  if (!jid || jid === "status@broadcast") return;

  const isGroup = jid.endsWith("@g.us");

  const senderJid = isGroup
    ? msg.key.participant
    : jid;

  if (!senderJid) return;

  const sender = senderJid.split("@")[0].split(":")[0];
  const owner = CONFIG.OWNER.replace(/\D/g, "");
  const isOwner = sender === owner;

  const botJid = sock.user.id.split(":")[0] + "@s.whatsapp.net";

  const context = msg.message.extendedTextMessage?.contextInfo;
  const mentioned = context?.mentionedJid || [];

  const isMentioned = mentioned.some(
    id => id.split("@")[0].split(":")[0] ===
      botJid.split("@")[0]
  );

  const isReply = context?.participant?.split(":")[0] ===
    botJid.split("@")[0];

  if (isGroup && !isMentioned && !isReply) return;

  const text =
    msg.message.conversation ||
    msg.message.extendedTextMessage?.text ||
    msg.message.imageMessage?.caption ||
    msg.message.videoMessage?.caption ||
    "";

  if (!text.trim()) return;

  const user = getUser(sender);

  if (isOwner) {
    user.closeness = Math.min(100, user.closeness + 1);
  }

  user.messages.push({
    role: "user",
    text: text.slice(0, 1500)
  });

  user.messages = user.messages.slice(-30);
  user.lastSeen = new Date().toISOString();

  await sock.sendPresenceUpdate("composing", jid);

  const answer = await askGemini(sender, text, isOwner);

  user.messages.push({
    role: "assistant",
    text: answer
  });

  user.messages = user.messages.slice(-30);

  await saveMemory();

  await sock.sendMessage(jid, {
    text: answer
  }, {
    quoted: msg
  });

  await sock.sendPresenceUpdate("paused", jid);
}

// ======================================
// WHATSAPP CONNECTION
// ======================================

async function startBot() {
  if (stopping || reconnecting) return;
  reconnecting = true;

  try {
    const { state, saveCreds } =
      await useMultiFileAuthState(CONFIG.AUTH_DIR);

    const { version } = await fetchLatestBaileysVersion();

    const sock = makeWASocket({
      version,
      auth: state,
      logger: pino({ level: "silent" }),
      printQRInTerminal: false,
      browser: ["IAN AI", "Chrome", "1.0.0"],
      markOnlineOnConnect: false,
      syncFullHistory: false
    });

    let pairingStarted = false;

    sock.ev.on("creds.update", saveCreds);

    sock.ev.on("connection.update", async update => {
      const { connection, lastDisconnect } = update;

      if (
        !state.creds.registered &&
        !pairingStarted &&
        CONFIG.BOT_NUMBER &&
        connection === "connecting"
      ) {
        pairingStarted = true;

        try {
          await sleep(3000);

          const number = CONFIG.BOT_NUMBER.replace(/\D/g, "");
          const code = await sock.requestPairingCode(number);

          console.log("\n================================");
          console.log("IAN PAIRING CODE:", code);
          console.log("================================\n");
        } catch (error) {
          console.error("[PAIRING ERROR]", error);
        }
      }

      if (connection === "open") {
        console.log("[IAN] WhatsApp berhasil terhubung!");
        reconnecting = false;
      }

      if (connection === "close") {
        reconnecting = false;

        const status =
          lastDisconnect?.error?.output?.statusCode;

        console.log("[IAN] Koneksi terputus:", status);

        if (status === DisconnectReason.loggedOut) {
          console.log("[IAN] Sesi logout. Pairing ulang diperlukan.");
          return;
        }

        if (!stopping) {
          await sleep(5000);
          startBot();
        }
      }
    });

    sock.ev.on("messages.upsert", async ({ messages, type }) => {
      if (type !== "notify") return;

      for (const msg of messages) {
        try {
          await handleMessage(sock, msg);
        } catch (error) {
          console.error("[MESSAGE ERROR]", error);
        }
      }
    });

  } catch (error) {
    reconnecting = false;
    console.error("[START ERROR]", error);

    if (!stopping) {
      await sleep(10000);
      startBot();
    }
  }
}

// ======================================
// START
// ======================================

async function main() {
  await loadMemory();

  if (!CONFIG.GEMINI_KEY) {
    console.log("[WARNING] GEMINI_API_KEY belum diatur.");
  }

  console.log("================================");
  console.log("          IAN AI");
  console.log("       SYSTEM STARTING");
  console.log("================================");

  await startBot();
}

process.on("SIGTERM", () => {
  stopping = true;
  console.log("[IAN] Server stopping...");
});

main();
