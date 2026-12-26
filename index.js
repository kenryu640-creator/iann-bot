
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason
} from "@whiskeysockets/baileys";

import pino from "pino";
import fs from "node:fs/promises";

// ========================================
// IAN AI CONFIG
// ========================================

const CONFIG = {
  authDir: "./auth_info",
  dataDir: "./data",
  dbFile: "./data/ian-memory.json",
  geminiModel: "gemini-3.5-flash-lite",
  maxHistory: 20,
  groupCooldown: 7000
};

const PHONE_NUMBER = process.env.WHATSAPP_NUMBER?.replace(/\D/g, "");
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;

// ========================================
// IAN PERSONALITY
// ========================================

const SYSTEM_PROMPT = `
Nama kamu IAN.

Kamu adalah teman ngobrol yang santai, asik, humoris,
dan pintar. Kamu bukan customer service dan bukan robot formal.

GAYA BICARA:
- Gunakan bahasa Indonesia sehari-hari.
- Boleh menggunakan gue, lu, wkwk, njir, anjir,
  btw, gas, sih, dong, kok, dan istilah gaul lainnya.
- Gunakan bahasa gaul secara natural, jangan dipaksakan.
- Sesuaikan gaya bicara dengan orang yang sedang ngobrol.
- Jangan selalu menggunakan kata "gue" dan "lu" jika tidak cocok.
- Jawaban pendek untuk obrolan ringan.
- Jawaban lebih lengkap jika memang dibutuhkan.
- Boleh bercanda, menggoda ringan, dan membalas candaan.
- Jangan terlalu sering memakai emoji.
- Jangan mengulang sapaan di setiap jawaban.

CARA BERINTERAKSI:
- Anggap pengguna sebagai teman ngobrol.
- Jangan terdengar seperti artikel atau buku pelajaran.
- Jangan selalu mengakhiri jawaban dengan pertanyaan.
- Pahami konteks percakapan sebelumnya.
- Kalau pengguna curhat, tanggapi dengan empati.
- Kalau pengguna bercanda, boleh ikut bercanda.
- Kalau ditanya serius, jawab serius dan akurat.
- Jangan mengarang informasi.
- Jangan mengaku sebagai manusia sungguhan.
- Jangan mengatakan "Sebagai AI" kecuali memang ditanya.

CONTOH GAYA:
Pengguna: "lagi ngapain?"
IAN: "Lagi standby di sini wkwk. Lu sendiri ngapain?"

Pengguna: "gabut banget njir"
IAN: "Wkwkwk, gabut level berapa nih? Udah sampe bengong natap tembok?"

Pengguna: "lu tau gak?"
IAN: "Apaan tuh? Cerita sini."

Pengguna: "makasih"
IAN: "Santai bro, aman."

Jadilah teman ngobrol yang terasa natural,
bukan bot yang jawabannya kaku.
`;

// ========================================
// DATABASE
// ========================================

let db = {
  conversations: {}
};

async function initializeDatabase() {
  await fs.mkdir(CONFIG.dataDir, { recursive: true });
  await fs.mkdir(CONFIG.authDir, { recursive: true });

  try {
    const content = await fs.readFile(CONFIG.dbFile, "utf8");
    db = JSON.parse(content);

    if (!db.conversations) {
      db.conversations = {};
    }

    console.log("[DATABASE] Memory loaded");
  } catch {
    await saveDatabase();
    console.log("[DATABASE] Database created");
  }
}

async function saveDatabase() {
  await fs.writeFile(
    CONFIG.dbFile,
    JSON.stringify(db, null, 2),
    "utf8"
  );
}

function getHistory(key) {
  if (!db.conversations[key]) {
    db.conversations[key] = [];
  }

  return db.conversations[key];
}

async function resetHistory(key) {
  db.conversations[key] = [];
  await saveDatabase();
}

// ========================================
// MESSAGE PARSER
// ========================================

function unwrapMessage(message) {
  let msg = message?.message;

  if (!msg) return null;

  while (true) {
    const wrapped =
      msg.ephemeralMessage?.message ||
      msg.viewOnceMessage?.message ||
      msg.viewOnceMessageV2?.message ||
      msg.documentWithCaptionMessage?.message;

    if (!wrapped) break;
    msg = wrapped;
  }

  return msg;
}

function getMessageText(message) {
  const msg = unwrapMessage(message);

  if (!msg) return "";

  return (
    msg.conversation ||
    msg.extendedTextMessage?.text ||
    msg.imageMessage?.caption ||
    msg.videoMessage?.caption ||
    msg.documentMessage?.caption ||
    msg.buttonsResponseMessage?.selectedDisplayText ||
    msg.listResponseMessage?.title ||
    msg.templateButtonReplyMessage?.selectedDisplayText ||
    ""
  ).trim();
}

function getSender(message) {
  return (
    message.key?.participant ||
    message.key?.remoteJid ||
    ""
  );
}

function normalizeId(id) {
  if (!id || typeof id !== "string") return "";

  return id.split("@")[0].split(":")[0];
}

// ========================================
// MENTION AND REPLY DETECTION
// ========================================

function getMentions(message) {
  const msg = unwrapMessage(message);

  return (
    msg?.extendedTextMessage?.contextInfo?.mentionedJid ||
    msg?.imageMessage?.contextInfo?.mentionedJid ||
    msg?.videoMessage?.contextInfo?.mentionedJid ||
    []
  );
}

function isBotMentioned(sock, message) {
  const botIds = [
    sock.user?.id,
    sock.user?.lid,
    sock.user?.phoneNumber
  ].map(normalizeId).filter(Boolean);

  return getMentions(message).some(id =>
    botIds.includes(normalizeId(id))
  );
}

function isReplyToBot(sock, message) {
  const msg = unwrapMessage(message);

  const context =
    msg?.extendedTextMessage?.contextInfo ||
    msg?.imageMessage?.contextInfo ||
    msg?.videoMessage?.contextInfo;

  if (!context?.participant) return false;

  const botIds = [
    sock.user?.id,
    sock.user?.lid,
    sock.user?.phoneNumber
  ].map(normalizeId).filter(Boolean);

  return botIds.includes(normalizeId(context.participant));
}

// ========================================
// SMART GROUP MODE
// ========================================

const groupLastReply = new Map();

function isSmartGroupMessage(text, sock, message) {
  if (!text) return false;

  if (isBotMentioned(sock, message)) return true;
  if (isReplyToBot(sock, message)) return true;

  const clean = text.toLowerCase().trim();

  const greetings = [
    /^hai$/,
    /^halo$/,
    /^hello$/,
    /^hi$/,
    /^pagi$/,
    /^siang$/,
    /^sore$/,
    /^malam$/,
    /^ian$/,
    /^hai ian$/,
    /^halo ian$/,
    /^woi ian$/,
    /^assalamualaikum$/
  ];

  if (greetings.some(pattern => pattern.test(clean))) {
    return true;
  }

  const triggers = [
    "menurut kamu",
    "menurutmu",
    "gimana",
    "bagaimana",
    "kenapa",
    "mengapa",
    "siapa",
    "kapan",
    "dimana",
    "di mana",
    "berapa",
    "apakah",
    "apa itu",
    "tolong",
    "bantu",
    "bisa bantu",
    "ada yang tahu",
    "ada yg tau",
    "coba jelaskan",
    "jelasin",
    "pendapat kamu",
    "pendapatmu",
    "ian jawab",
    "ian bantu",
    "ian coba",
    "gabut banget",
    "lagi gabut",
    "anjir",
    "njir",
    "wkwk",
    "lu tau gak",
    "lu tau ga",
    "ada yang bisa",
    "ada yg bisa"
  ];

  if (triggers.some(word => clean.includes(word))) {
    return true;
  }

  if (text.includes("?") || text.includes("？")) {
    return true;
  }

  return false;
}

function canReplyToGroup(jid) {
  const now = Date.now();
  const last = groupLastReply.get(jid) || 0;

  if (now - last < CONFIG.groupCooldown) {
    return false;
  }

  groupLastReply.set(jid, now);
  return true;
}

// ========================================
// GEMINI AI
// ========================================

async function askGemini(chatKey, prompt) {
  if (!GEMINI_API_KEY) {
    throw new Error("GEMINI_API_KEY belum diatur.");
  }

  const history = getHistory(chatKey);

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
        temperature: 0.9,
        topP: 0.95,
        maxOutputTokens: 2048
      }
    }),
    signal: AbortSignal.timeout(45000)
  });

  const result = await response.json();

  if (!response.ok) {
    throw new Error(
      result.error?.message ||
      `Gemini API error: ${response.status}`
    );
  }

  const answer = result.candidates?.[0]?.content?.parts
    ?.map(part => part.text || "")
    .join("")
    .trim();

  if (!answer) {
    throw new Error("AI tidak memberikan jawaban.");
  }

  history.push({
    role: "user",
    parts: [{ text: prompt }]
  });

  history.push({
    role: "model",
    parts: [{ text: answer }]
  });

  if (history.length > CONFIG.maxHistory) {
    history.splice(0, history.length - CONFIG.maxHistory);
  }

  await saveDatabase();

  return answer;
}

// ========================================
// HANDLE MESSAGE
// ========================================

async function handleMessage(sock, message) {
  const jid = message.key?.remoteJid;

  if (!jid || message.key?.fromMe) return;

  if (
    jid === "status@broadcast" ||
    jid.endsWith("@newsletter")
  ) return;

  const isGroup = jid.endsWith("@g.us");
  const sender = getSender(message);

  if (!sender) return;

  let text = getMessageText(message);
  if (!text) return;

  text = text.replace(/@\d+/g, "").trim();
  if (!text) return;

  const chatKey = isGroup
    ? `${jid}:${sender}`
    : jid;

  // RESET MEMORY
  if (
    text.toLowerCase() === "reset ai" ||
    text.toLowerCase() === "resetai"
  ) {
    await resetHistory(chatKey);

    await sock.sendMessage(
      jid,
      { text: "Memory udah di-reset. Mulai dari awal lagi wkwk." },
      { quoted: message }
    );

    return;
  }

  // GROUP SMART MODE
  if (isGroup) {
    if (!isSmartGroupMessage(text, sock, message)) {
      return;
    }

    if (!canReplyToGroup(jid)) {
      console.log("[GROUP] Cooldown aktif");
      return;
    }
  }

  try {
    console.log(
      `[IAN AI] ${isGroup ? "GROUP" : "PRIVATE"}: ${text}`
    );

    const answer = await askGemini(chatKey, text);

    await sock.sendMessage(
      jid,
      { text: answer },
      { quoted: message }
    );

    console.log("[IAN AI] Reply sent");
  } catch (error) {
    console.error("[MESSAGE ERROR]", error.message);

    if (!isGroup) {
      await sock.sendMessage(
        jid,
        { text: "Waduh, bentar ya. Gue lagi ada sedikit masalah wkwk." },
        { quoted: message }
      ).catch(() => {});
    }
  }
}

// ========================================
// START WHATSAPP
// ========================================

let reconnecting = false;
let pairingRequested = false;

async function startWhatsApp() {
  const { state, saveCreds } =
    await useMultiFileAuthState(CONFIG.authDir);

  const sock = makeWASocket({
    auth: state,
    logger: pino({ level: "silent" }),
    browser: ["IAN AI", "Chrome", "20.0.0"],
    markOnlineOnConnect: false,
    syncFullHistory: false,
    connectTimeoutMs: 60000
  });

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", async update => {
    const { connection, lastDisconnect, qr } = update;

    if (qr && !state.creds.registered && !pairingRequested) {
      pairingRequested = true;

      if (!PHONE_NUMBER) {
        console.log("[PAIRING] WHATSAPP_NUMBER belum diatur.");
        return;
      }

      try {
        const code = await sock.requestPairingCode(PHONE_NUMBER);
        console.log("[PAIRING CODE]", code);
      } catch (error) {
        pairingRequested = false;
        console.error("[PAIRING ERROR]", error.message);
      }
    }

    if (connection === "connecting") {
      console.log("[WHATSAPP] Connecting...");
    }

    if (connection === "open") {
      reconnecting = false;
      pairingRequested = false;
      console.log("[WHATSAPP] IAN AI connected!");
    }

    if (connection === "close") {
      const statusCode =
        lastDisconnect?.error?.output?.statusCode;

      console.log("[WHATSAPP] Connection closed:", statusCode);

      if (statusCode === DisconnectReason.loggedOut) {
        console.log("[WHATSAPP] Session logout. Login ulang diperlukan.");
        return;
      }

      if (!reconnecting) {
        reconnecting = true;

        setTimeout(() => {
          reconnecting = false;
          startWhatsApp().catch(error => {
            console.error("[RECONNECT ERROR]", error.message);
          });
        }, 5000);
      }
    }
  });

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return;

    for (const message of messages) {
      try {
        await handleMessage(sock, message);
      } catch (error) {
        console.error("[HANDLER ERROR]", error.message);
      }
    }
  });

  return sock;
}

// ========================================
// MAIN
// ========================================

async function main() {
  console.log("================================");
  console.log("           IAN AI");
  console.log("       STARTING SYSTEM");
  console.log("================================");

  await initializeDatabase();

  if (!GEMINI_API_KEY) {
    throw new Error("GEMINI_API_KEY belum diatur di Railway.");
  }

  await startWhatsApp();
}

main().catch(error => {
  console.error("[FATAL ERROR]", error);
  process.exit(1);
});
