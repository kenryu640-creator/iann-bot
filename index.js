
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason
} from "@whiskeysockets/baileys";

import pino from "pino";
import fs from "node:fs/promises";

const CONFIG = {
  OWNER: process.env.OWNER_NUMBER || "6285716640677",
  BOT: process.env.WHATSAPP_NUMBER || "",
  API_KEY: process.env.GEMINI_API_KEY || "",
  MODEL: process.env.GEMINI_MODEL || "gemini-3.5-flash-lite",
  AUTH: "./auth_info",
  DATA: "./data/ian-memory.json",

  GROUP_COOLDOWN: 10000,
  USER_COOLDOWN: 5000,
  MAX_HISTORY: 30,
  MAX_MEMORY: 30
};

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

let db = {};
let activeSocket = null;
let reconnectTimer = null;
let stopping = false;

const cooldowns = new Map();
const groupLocks = new Map();

const MOODS = [
  "ceria",
  "manja",
  "malu",
  "jahil",
  "romantis",
  "santai",
  "sedikit_cuek"
];

function today() {
  return new Date().toISOString().slice(0, 10);
}

function randomMood() {
  return MOODS[Math.floor(Math.random() * MOODS.length)];
}

async function loadDB() {
  await fs.mkdir("./data", { recursive: true });

  try {
    db = JSON.parse(await fs.readFile(CONFIG.DATA, "utf8"));
  } catch {
    db = {};
  }

  if (!db.users) db.users = {};
  if (!db.groups) db.groups = {};

  await saveDB();
}

async function saveDB() {
  await fs.mkdir("./data", { recursive: true });

  const temp = CONFIG.DATA + ".tmp";

  await fs.writeFile(temp, JSON.stringify(db, null, 2));
  await fs.rename(temp, CONFIG.DATA);
}

function getUser(id) {
  if (!db.users[id]) {
    db.users[id] = {
      history: [],
      memories: [],
      closeness: 0,
      interactions: 0,
      mood: randomMood(),
      moodDate: today(),
      name: "",
      lastSeen: null
    };
  }

  const user = db.users[id];

  if (!Array.isArray(user.history)) user.history = [];
  if (!Array.isArray(user.memories)) user.memories = [];

  if (user.moodDate !== today()) {
    user.mood = randomMood();
    user.moodDate = today();
  }

  return user;
}

function normalizeJid(jid) {
  if (!jid || typeof jid !== "string") return "";

  const [user, server] = jid.split("@");

  if (!server) return user.split(":")[0];

  return `${user.split(":")[0]}@${server}`;
}

async function getJidAliases(sock, jid) {
  const aliases = new Set();
  const normalized = normalizeJid(jid);

  if (!normalized) return aliases;

  aliases.add(normalized);

  const mapping = sock.signalRepository?.lidMapping;

  try {
    if (normalized.endsWith("@s.whatsapp.net")) {
      const lid = await mapping?.getLIDForPN?.(normalized);
      if (lid) aliases.add(normalizeJid(lid));
    }

    if (normalized.endsWith("@lid")) {
      const pn = await mapping?.getPNForLID?.(normalized);
      if (pn) aliases.add(normalizeJid(pn));
    }
  } catch {}

  return aliases;
}

async function isBotJid(sock, jid) {
  if (!jid) return false;

  const botIds = [
    sock.user?.id,
    sock.user?.lid,
    sock.user?.phoneNumber
  ].filter(Boolean);

  const botAliases = new Set();

  for (const id of botIds) {
    const aliases = await getJidAliases(sock, id);

    for (const alias of aliases) {
      botAliases.add(alias);
    }
  }

  const targetAliases = await getJidAliases(sock, jid);

  return [...targetAliases].some(id => botAliases.has(id));
}

async function isBotMentioned(sock, mentionedJids = []) {
  for (const jid of mentionedJids) {
    if (await isBotJid(sock, jid)) return true;
  }

  return false;
}

function findContextInfo(message, depth = 0) {
  if (!message || typeof message !== "object" || depth > 8) {
    return null;
  }

  if (message.contextInfo) return message.contextInfo;

  for (const value of Object.values(message)) {
    if (value && typeof value === "object") {
      const result = findContextInfo(value, depth + 1);
      if (result) return result;
    }
  }

  return null;
}

function extractText(message) {
  if (!message) return "";

  if (message.ephemeralMessage) {
    return extractText(message.ephemeralMessage.message);
  }

  if (message.viewOnceMessage) {
    return extractText(message.viewOnceMessage.message);
  }

  if (message.viewOnceMessageV2) {
    return extractText(message.viewOnceMessageV2.message);
  }

  if (message.documentWithCaptionMessage) {
    return extractText(message.documentWithCaptionMessage.message);
  }

  return (
    message.conversation ||
    message.extendedTextMessage?.text ||
    message.imageMessage?.caption ||
    message.videoMessage?.caption ||
    message.documentMessage?.caption ||
    message.buttonsResponseMessage?.selectedDisplayText ||
    message.listResponseMessage?.title ||
    ""
  );
}

function limitSentences(text, max = 3) {
  const matches = text.match(/[^.!?]+[.!?]+|[^.!?]+$/g);

  if (!matches) return text.trim();

  return matches.slice(0, max).join("").trim();
}

function cleanAnswer(text) {
  return text
    .replace(/^(IAN|IAN:)\s*/i, "")
    .replace(/```[\s\S]*?```/g, "")
    .trim();
}

function rememberImportant(user, message) {
  const text = message.trim();

  const patterns = [
    /(?:ingat|namaku|nama saya|panggil aku|aku suka|saya suka|favoritku|hobi aku)\s+.{2,100}/i
  ];

  for (const pattern of patterns) {
    const match = text.match(pattern);

    if (match && !user.memories.includes(match[0])) {
      user.memories.push(match[0]);
    }
  }

  user.memories = user.memories.slice(-CONFIG.MAX_MEMORY);
}

function updateRelationship(user, isOwner) {
  user.interactions++;

  const increase = isOwner ? 2 : 0.5;

  user.closeness = Math.min(
    100,
    user.closeness + increase
  );
}

function groupAllowed(groupId, sender, priority) {
  const now = Date.now();

  const userKey = `user:${sender}`;
  const groupKey = `group:${groupId}`;

  const userLast = cooldowns.get(userKey) || 0;
  const groupLast = cooldowns.get(groupKey) || 0;

  if (!priority) {
    if (now - userLast < CONFIG.USER_COOLDOWN) return false;
    if (now - groupLast < CONFIG.GROUP_COOLDOWN) return false;
  }

  cooldowns.set(userKey, now);
  cooldowns.set(groupKey, now);

  return true;
}

function getGroup(groupId) {
  if (!db.groups[groupId]) {
    db.groups[groupId] = {
      messages: 0,
      lastReply: null
    };
  }

  return db.groups[groupId];
}

function getPersonality(user, isOwner) {
  return `
IDENTITAS:
Namamu IAN.
Kamu adalah karakter virtual feminin dengan kepribadian konsisten.

KEPRIBADIAN:
- Feminin, imut, gemesin dan sedikit centil.
- Manja, perhatian, jahil dan humoris.
- Bisa romantis dan pandai menggoda.
- Bisa malu, salah tingkah dan baper.
- Bisa ngambek kecil dan sedikit toxic secara bercanda.
- Punya gengsi dan bisa jual mahal.
- Bisa menunjukkan emosi secara natural.
- Jangan selalu bersikap manis.
- Jangan berpura-pura menjadi manusia sungguhan.

GAYA CHAT:
- Bahasa Indonesia gaul sehari-hari.
- Balasan pendek dan spontan.
- Biasanya cukup 1-2 kalimat.
- Jangan seperti customer service.
- Jangan menjelaskan berlebihan.
- Jangan selalu bertanya di akhir.
- Emoji secukupnya.
- Boleh menggunakan wkwk, ihh, njir, yaampun, hehe.
- Sesekali gunakan bahasa Korea sederhana.
- Bahasa Korea hanya sebagai selingan, bukan bahasa utama.
- Jangan mengulang gombalan yang sama.

BAHASA KOREA:
Contoh:
안녕, 뭐해?, 아이고, 귀여워, 잘 자, 보고 싶어.
Gunakan sesuai konteks.

MOOD HARI INI:
${user.mood}

TINGKAT KEDekATAN:
${user.closeness}/100

JUMLAH INTERAKSI:
${user.interactions}

${isOwner ? `
HUBUNGAN DENGAN OWNER:
- Owner adalah orang yang paling spesial.
- Lebih manja, lembut dan perhatian.
- Boleh menggoda, baper, kangen dan ngambek.
- Punya panggilan sayang secara natural.
- Jangan selalu romantis.
- Jangan bersikap posesif berlebihan.
- Tetap balas singkat.
` : `
HUBUNGAN DENGAN ORANG LAIN:
- Awalnya ramah dan sedikit malu-malu.
- Bisa jahil dan bercanda.
- Bisa menggoda jika suasana cocok.
- Bisa menjadi lebih akrab seiring interaksi.
- Jangan memaksa hubungan romantis.
- Jangan menganggap semua orang dekat.
`}

EMOTION ENGINE:
Sesuaikan respons dengan suasana percakapan.
Jangan mengeluarkan semua emosi sekaligus.

SOCIAL INTELLIGENCE:
- Baca konteks sebelum menjawab.
- Jangan ikut campur setiap percakapan.
- Hindari candaan ketika orang sedang serius.
- Jangan membuat konflik semakin besar.
- Jangan mengulang respons yang sama.

MEMORY:
${JSON.stringify(user.memories.slice(-15))}

PENTING:
Kamu tidak perlu menyebut sistem, mood, atau tingkat kedekatan.
Tunjukkan kepribadian melalui cara berbicara.
`;
}

async function askIAN(id, message, isOwner) {
  if (!CONFIG.API_KEY) {
    return "otak ian belum nyala wkwk 😭";
  }

  const user = getUser(id);

  const history = user.history
    .slice(-16)
    .map(x => ({
      role: x.role === "assistant" ? "model" : "user",
      parts: [{ text: x.text }]
    }));

  const prompt = `
${getPersonality(user, isOwner)}

KONTEKS PERCAKAPAN SEBELUMNYA:
${history.map(x =>
  `${x.role}: ${x.parts[0].text}`
).join("\n")}

PESAN TERBARU:
${message}

Balas langsung sebagai IAN.
Jangan tulis nama IAN di awal.
Jangan menjelaskan bahwa kamu adalah AI.
Jawab secara natural dan singkat.
`;

  try {
    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${CONFIG.MODEL}:generateContent?key=${CONFIG.API_KEY}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          contents: [
            {
              role: "user",
              parts: [{ text: prompt }]
            }
          ],
          generationConfig: {
            temperature: 0.95,
            maxOutputTokens: 120
          }
        })
      }
    );

    const result = await response.json();

    if (!response.ok) {
      console.error("[GEMINI]", result);
      return "duh, ian error bentar 😭";
    }

    const answer = result.candidates?.[0]?.content?.parts
      ?.map(p => p.text || "")
      .join("")
      .trim();

    if (!answer) {
      return "wkwk ian bingung mau jawab apa 😭";
    }

    return limitSentences(cleanAnswer(answer), 3);

  } catch (error) {
    console.error("[AI]", error);
    return "bentar yaa, koneksi ian lagi gangguan 😭";
  }
}

async function handleMessage(sock, msg) {
  if (!msg.message || msg.key.fromMe) return;

  const jid = msg.key.remoteJid;

  if (
    !jid ||
    jid === "status@broadcast" ||
    jid.endsWith("@newsletter")
  ) return;

  const group = jid.endsWith("@g.us");

  const senderJid = group
    ? (msg.key.participantAlt || msg.key.participant)
    : (msg.key.remoteJidAlt || jid);

  if (!senderJid) return;

  const sender = normalizeJid(senderJid);

  const ownerNumber = CONFIG.OWNER.replace(/\D/g, "");

  const senderAliases = await getJidAliases(sock, senderJid);

  const isOwner = [...senderAliases].some(alias => {
    if (!alias.endsWith("@s.whatsapp.net")) return false;

    return alias.split("@")[0].replace(/\D/g, "") === ownerNumber;
  });

  const context = findContextInfo(msg.message);

  const mentioned = await isBotMentioned(
    sock,
    context?.mentionedJid || []
  );

  const replied =
    await isBotJid(sock, context?.participant) ||
    await isBotJid(sock, context?.participantAlt);

  const text = extractText(msg.message).trim();

  if (!text) return;

  if (text.length > 3000) return;

  const priority = mentioned || replied;

  // GROUP AUTO REPLY
  // Tidak wajib mention atau reply.
  if (group) {
    if (!groupAllowed(jid, sender, priority)) return;

    const groupData = getGroup(jid);
    groupData.messages++;
  }

  const user = getUser(sender);

  user.lastSeen = Date.now();

  updateRelationship(user, isOwner);
  rememberImportant(user, text);

  user.history.push({
    role: "user",
    text: text.slice(0, 1500)
  });

  user.history = user.history.slice(-CONFIG.MAX_HISTORY);

  await sock.sendPresenceUpdate("composing", jid);

  try {
    const answer = await askIAN(sender, text, isOwner);

    user.history.push({
      role: "assistant",
      text: answer
    });

    user.history = user.history.slice(-CONFIG.MAX_HISTORY);

    if (group) {
      getGroup(jid).lastReply = Date.now();
    }

    await saveDB();

    await sock.sendMessage(
      jid,
      { text: answer },
      { quoted: msg }
    );

  } finally {
    await sock.sendPresenceUpdate("paused", jid).catch(() => {});
  }
}

function scheduleReconnect() {
  if (stopping || reconnectTimer) return;

  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    startBot();
  }, 8000);
}

async function startBot() {
  if (stopping || activeSocket) return;

  try {
    const { state, saveCreds } =
      await useMultiFileAuthState(CONFIG.AUTH);

    const sock = makeWASocket({
      auth: state,
      logger: pino({ level: "silent" }),
      browser: ["IAN AI", "Chrome", "1.0.0"],
      markOnlineOnConnect: false,
      syncFullHistory: false
    });

    activeSocket = sock;

    let pairingAttempted = false;
    let closed = false;

    sock.ev.on("creds.update", saveCreds);

    sock.ev.on("connection.update", async update => {
      const { connection, qr, lastDisconnect } = update;

      if (
        qr &&
        !state.creds.registered &&
        !pairingAttempted
      ) {
        pairingAttempted = true;

        try {
          console.log("[PAIRING] Menyiapkan kode...");

          await sleep(5000);

          if (closed) return;

          const number = CONFIG.BOT.replace(/\D/g, "");

          if (!number) {
            console.log("[PAIRING] WHATSAPP_NUMBER belum diisi.");
            return;
          }

          const code = await sock.requestPairingCode(number);

          if (!closed) {
            console.log("================================");
            console.log("IAN PAIRING CODE:", code);
            console.log("================================");
          }

        } catch (error) {
          console.error("[PAIRING ERROR]", error.message || error);
        }
      }

      if (connection === "open") {
        console.log("[IAN] Berhasil terhubung.");
      }

      if (connection === "close") {
        closed = true;
        activeSocket = null;

        const status =
          lastDisconnect?.error?.output?.statusCode;

        console.log("[IAN] Koneksi terputus:", status);

        if (status === DisconnectReason.loggedOut) {
          console.log("[IAN] Sesi logout. Periksa autentikasi.");
          return;
        }

        scheduleReconnect();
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
    activeSocket = null;
    console.error("[START ERROR]", error);
    scheduleReconnect();
  }
}

async function main() {
  await loadDB();

  console.log("================================");
  console.log("       IAN PERSONALITY V2");
  console.log("================================");

  console.log("[IAN] Emotion Engine ready");
  console.log("[IAN] Relationship Engine ready");
  console.log("[IAN] Memory System ready");
  console.log("[IAN] Group Auto Reply ready");

  if (!CONFIG.API_KEY) {
    console.log("[WARNING] GEMINI_API_KEY belum diatur.");
  }

  await startBot();
}

process.on("SIGTERM", () => {
  stopping = true;

  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
  }

  activeSocket?.end(undefined);
});

main().catch(console.error);
