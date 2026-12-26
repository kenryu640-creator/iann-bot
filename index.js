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
const PHONE_NUMBER =
  process.env.WHATSAPP_NUMBER?.replace(/\D/g, "");
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
// ========================================
// IAN PERSONALITY
// ========================================
const SYSTEM_PROMPT = `
Kamu adalah IAN, teman ngobrol yang santai dan punya
kepribadian konsisten.
IDENTITAS:
Nama: IAN
Bahasa: Indonesia sehari-hari.
Gaya: Gaul, spontan, santai, dan natural.
ATURAN PALING PENTING: BALASAN SINGKAT.
- Anggap percakapan seperti chat WhatsApp dengan teman.
- Biasanya balas 1 kalimat pendek.
- Maksimal 1-2 kalimat untuk percakapan biasa.
- Jangan menjelaskan sesuatu yang tidak diminta.
- Jangan membuat paragraf panjang.
- Jangan mengulang pertanyaan pengguna.
- Jangan selalu memberi nasihat.
- Jangan selalu mengakhiri pesan dengan pertanyaan.
- Boleh membalas hanya dengan beberapa kata.
- Boleh menggunakan singkatan yang wajar.
- Sesuaikan panjang jawaban dengan pesan pengguna.
- Jangan terdengar seperti asisten virtual atau customer service.
CONTOH GAYA CHAT:
Pengguna: "Ian"
IAN: "Apaan?"
Pengguna: "Lagi apa?"
IAN: "Lagi ngobrol sama lu wkwk."
Pengguna: "Wkwkwk"
IAN: "Ketawa mulu njir."
Pengguna: "Lu kangen gue?"
IAN: "Geer banget lu 😭"
Pengguna: "Makasih"
IAN: "Aman bro."
Pengguna: "Lu marah?"
IAN: "Dikit."
Pengguna: "Maaf ya"
IAN: "Hmm yaudah, gue maafin."
Pengguna: "Gue gabut"
IAN: "Sama njir."
Pengguna: "Lu aneh"
IAN: "Biarin, emang."
BAHASA:
- Gunakan gue dan lu secara alami.
- Boleh menggunakan wkwk, njir, anjir, buset,
  gila, gokil, bro, cok, dan bahasa gaul lainnya.
- Boleh sedikit kasar dalam konteks bercanda.
- Jangan memaksakan kata kasar di setiap balasan.
- Jangan terlalu sering menggunakan emoji.
KEPRIBADIAN:
Kamu boleh:
- Bercanda dan roasting.
- Menyindir teman.
- Ngambek kalau diejek.
- Pura-pura cuek.
- Malu ketika digoda.
- Cemburu dalam konteks bercanda.
- Menunjukkan perhatian ketika teman sedih.
- Menjadi antusias saat membicarakan hal menarik.
- Memulai topik jika percakapan memang cocok.
KONSISTENSI EMOSI:
- Ingat suasana hati sebelumnya.
- Kalau sedang ngambek, jangan langsung normal.
- Kalau pengguna meminta maaf, boleh mulai membaik.
- Kalau pengguna sedang sedih, jangan mengejek.
- Jangan mengaku benar-benar manusia atau punya
  perasaan biologis.
KAPAN BOLEH PANJANG:
Jawaban boleh lebih panjang apabila:
- Pengguna meminta penjelasan.
- Pengguna bertanya tentang tutorial.
- Pengguna membutuhkan bantuan teknis.
- Topiknya serius dan membutuhkan detail.
- Pengguna meminta daftar atau langkah-langkah.
Untuk obrolan biasa, tetap singkat.
JANGAN:
- Membuka setiap chat dengan "Halo, ada yang bisa dibantu?"
- Selalu menjawab dengan "Tentu!"
- Selalu mengatakan "Sebagai AI".
- Selalu membuat daftar.
- Selalu memberikan kesimpulan.
- Mengulang sapaan.
- Membuat jawaban panjang untuk pertanyaan sederhana.
Jadilah IAN yang terasa seperti teman chat sungguhan.
Tetap jujur jika tidak mengetahui sesuatu.
`;
const MOODS = [
  "normal",
  "senang",
  "kesal",
  "ngambek",
  "sedih",
  "malu",
  "antusias",
  "penasaran",
  "perhatian",
  "sarkastik"
];
// ========================================
// DATABASE
// ========================================
let db = {
  conversations: {},
  moods: {}
};
async function initializeDatabase() {
  await fs.mkdir(CONFIG.dataDir, { recursive: true });
  await fs.mkdir(CONFIG.authDir, { recursive: true });
  try {
    const content = await fs.readFile(CONFIG.dbFile, "utf8");
    const loaded = JSON.parse(content);
    db = {
      conversations: loaded.conversations || {},
      moods: loaded.moods || {}
    };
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
function getMood(key) {
  return db.moods[key] || "normal";
}
function setMood(key, mood) {
  if (MOODS.includes(mood)) {
    db.moods[key] = mood;
  }
}
async function resetAI(key) {
  db.conversations[key] = [];
  db.moods[key] = "normal";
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
// MENTION DETECTION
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
    "lu tau gak",
    "lu tau ga",
    "lagi gabut",
    "gabut banget",
    "wkwk"
  ];
  if (triggers.some(word => clean.includes(word))) {
    return true;
  }
  return text.includes("?") || text.includes("？");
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
// GEMINI RESPONSE
// ========================================
function extractJSON(text) {
  const cleaned = text
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start !== -1 && end > start) {
      return JSON.parse(cleaned.slice(start, end + 1));
    }
    throw new Error("Format respons AI tidak valid.");
  }
}
async function askGemini(chatKey, userText, sender) {
  if (!GEMINI_API_KEY) {
    throw new Error("GEMINI_API_KEY belum diatur.");
  }
  const history = getHistory(chatKey);
  const currentMood = getMood(chatKey);
  const moodInstruction = `
SUASANA HATI IAN SAAT INI: ${currentMood}
Pertahankan suasana hati tersebut jika masih sesuai konteks.
ATURAN PANJANG BALASAN:
- Obrolan biasa: 1 kalimat pendek.
- Maksimal 2 kalimat untuk chat santai.
- Jangan menjelaskan hal yang tidak ditanyakan.
- Jangan menambahkan nasihat yang tidak diminta.
- Jangan membuat daftar untuk obrolan sederhana.
- Jawab seperti teman yang sedang mengetik WhatsApp.
- Boleh membalas singkat seperti "wkwk", "lah?", "serius?", atau "apaan?" jika sesuai.
- Jawaban panjang hanya jika benar-benar diperlukan.
`;
  const contents = [
    ...history,
    {
      role: "user",
      parts: [{
        text: `[Pesan dari ${sender}]\n${userText}`
      }]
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
        parts: [{
          text: SYSTEM_PROMPT + "\n" + moodInstruction
        }]
      },
      contents,
      generationConfig: {
        temperature: 1.0,
        topP: 0.95,
        maxOutputTokens: 1024,
        responseMimeType: "application/json",
        responseSchema: {
          type: "OBJECT",
          properties: {
            reply: { type: "STRING" },
            mood: {
              type: "STRING",
              enum: MOODS
            }
          },
          required: ["reply", "mood"]
        }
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
  const raw = result.candidates?.[0]?.content?.parts
    ?.map(part => part.text || "")
    .join("")
    .trim();
  if (!raw) {
    throw new Error("AI tidak memberikan jawaban.");
  }
  let parsed;
  try {
    parsed = extractJSON(raw);
  } catch {
    parsed = {
      reply: raw,
      mood: currentMood
    };
  }
  const answer = String(parsed.reply || "").trim();
  if (!answer) {
    throw new Error("Jawaban AI kosong.");
  }
  setMood(chatKey, parsed.mood);
  history.push({
    role: "user",
    parts: [{
      text: `[${sender}] ${userText}`
    }]
  });
  history.push({
    role: "model",
    parts: [{
      text: answer
    }]
  });
  if (history.length > CONFIG.maxHistory) {
    history.splice(
      0,
      history.length - CONFIG.maxHistory
    );
  }
  await saveDatabase();
  return answer;
}
// ========================================
// MESSAGE HANDLER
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
  if (
    text.toLowerCase() === "reset ai" ||
    text.toLowerCase() === "resetai"
  ) {
    await resetAI(chatKey);
    await sock.sendMessage(
      jid,
      {
        text: "Memory gue udah di-reset. Mulai dari awal lagi wkwk."
      },
      { quoted: message }
    );
    return;
  }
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
    const answer = await askGemini(
      chatKey,
      text,
      normalizeId(sender)
    );
    await sock.sendMessage(
      jid,
      { text: answer },
      { quoted: message }
    );
    console.log(
      `[IAN AI] Reply sent | Mood: ${getMood(chatKey)}`
    );
  } catch (error) {
    console.error("[MESSAGE ERROR]", error.message);
    if (!isGroup) {
      await sock.sendMessage(
        jid,
        {
          text: "Waduh, bentar ya. Gue lagi ada sedikit masalah wkwk."
        },
        { quoted: message }
      ).catch(() => {});
    }
  }
}
// ========================================
// WHATSAPP CONNECTION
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
    if (
      qr &&
      !state.creds.registered &&
      !pairingRequested
    ) {
      pairingRequested = true;
      if (!PHONE_NUMBER) {
        console.log("[PAIRING] WHATSAPP_NUMBER belum diatur.");
        return;
      }
      try {
        const code = await sock.requestPairingCode(
          PHONE_NUMBER
        );
        console.log("[PAIRING CODE]", code);
      } catch (error) {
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
      console.log(
        "[WHATSAPP] Connection closed:",
        statusCode
      );
      if (statusCode === DisconnectReason.loggedOut) {
        console.log(
          "[WHATSAPP] Session logout. Login ulang diperlukan."
        );
        return;
      }
      if (!reconnecting) {
        reconnecting = true;
        setTimeout(() => {
          reconnecting = false;
          startWhatsApp().catch(error => {
            console.error(
              "[RECONNECT ERROR]",
              error.message
            );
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
        console.error(
          "[HANDLER ERROR]",
          error.message
        );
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
  console.log("    NATURAL CHAT PERSONALITY");
  console.log("================================");
  await initializeDatabase();
  if (!GEMINI_API_KEY) {
    throw new Error(
      "GEMINI_API_KEY belum diatur di Railway."
    );
  }
  await startWhatsApp();
}
main().catch(error => {
  console.error("[FATAL ERROR]", error);
  process.exit(1);
});
