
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
  MAX_FACTS: 50,
  MAX_LIST_ITEMS: 30
};

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

let db = { users: {}, groups: {} };
let activeSocket = null;
let reconnectTimer = null;
let stopping = false;
let saveQueue = Promise.resolve();

const cooldowns = new Map();

const MOODS = [
  "ceria",
  "manja",
  "malu",
  "hangat",
  "jahil_ringan",
  "romantis",
  "santai"
];

function today() {
  return new Date().toISOString().slice(0, 10);
}

function randomMood() {
  return MOODS[Math.floor(Math.random() * MOODS.length)];
}

function createUser() {
  return {
    history: [],
    profile: {
      name: "",
      nickname: "",
      likes: [],
      hobbies: [],
      important: []
    },
    facts: [],
    memories: [],
    closeness: 0,
    interactions: 0,
    mood: randomMood(),
    moodDate: today(),
    lastSeen: null
  };
}

async function loadDB() {
  await fs.mkdir("./data", { recursive: true });

  try {
    db = JSON.parse(await fs.readFile(CONFIG.DATA, "utf8"));
  } catch {
    db = { users: {}, groups: {} };
  }

  if (!db || typeof db !== "object") db = {};
  if (!db.users || typeof db.users !== "object") db.users = {};
  if (!db.groups || typeof db.groups !== "object") db.groups = {};

  // Migrasi otomatis dari format memori IAN sebelumnya.
  for (const [id, oldUser] of Object.entries(db.users)) {
    const base = createUser();
    const user = { ...base, ...(oldUser || {}) };

    user.profile = { ...base.profile, ...(oldUser?.profile || {}) };
    user.profile.likes = Array.isArray(user.profile.likes) ? user.profile.likes : [];
    user.profile.hobbies = Array.isArray(user.profile.hobbies) ? user.profile.hobbies : [];
    user.profile.important = Array.isArray(user.profile.important) ? user.profile.important : [];
    user.history = Array.isArray(user.history) ? user.history : [];
    user.facts = Array.isArray(user.facts) ? user.facts : [];
    user.memories = Array.isArray(user.memories) ? user.memories : [];
    user.closeness = Number(user.closeness) || 0;
    user.interactions = Number(user.interactions) || 0;

    // Bawa memori lama ke sistem V3 tanpa menghapusnya.
    for (const item of user.memories) {
      if (typeof item === "string" && !user.facts.includes(item)) {
        user.facts.push(item);
      }
    }

    user.facts = user.facts.slice(-CONFIG.MAX_FACTS);
    db.users[id] = user;
  }

  await saveDB();
}

async function saveDB() {
  saveQueue = saveQueue.then(async () => {
    await fs.mkdir("./data", { recursive: true });
    const temp = CONFIG.DATA + ".tmp";
    await fs.writeFile(temp, JSON.stringify(db, null, 2));
    await fs.rename(temp, CONFIG.DATA);
  }).catch(error => {
    console.error("[DB SAVE ERROR]", error);
  });

  return saveQueue;
}

function getUser(id) {
  if (!db.users[id]) db.users[id] = createUser();

  const user = db.users[id];
  const defaults = createUser();

  if (!Array.isArray(user.history)) user.history = [];
  if (!Array.isArray(user.facts)) user.facts = [];
  if (!Array.isArray(user.memories)) user.memories = [];
  if (!user.profile || typeof user.profile !== "object") {
    user.profile = { ...defaults.profile };
  }

  user.profile = { ...defaults.profile, ...user.profile };

  for (const key of ["likes", "hobbies", "important"]) {
    if (!Array.isArray(user.profile[key])) user.profile[key] = [];
  }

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
    for (const alias of aliases) botAliases.add(alias);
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

function addUnique(list, value, max = CONFIG.MAX_LIST_ITEMS) {
  const cleaned = String(value || "").trim().replace(/\s+/g, " ");
  if (!cleaned) return false;

  const exists = list.some(
    item => item.toLowerCase() === cleaned.toLowerCase()
  );

  if (exists) return false;

  list.push(cleaned);

  if (list.length > max) {
    list.splice(0, list.length - max);
  }

  return true;
}

function rememberImportant(user, message) {
  const text = message.trim();
  let changed = false;

  // Simpan fakta yang diminta secara eksplisit.
  const explicit = text.match(
    /^ingat(?:in)?(?: ya)?\s+(.{2,180})$/i
  );

  if (explicit) {
    changed = addUnique(user.facts, explicit[1]) || changed;
    changed = addUnique(user.profile.important, explicit[1]) || changed;
  }

  // Ekstraksi lokal sederhana, tanpa API tambahan.
  const patterns = [
    {
      re: /\b(?:namaku|nama aku|nama saya)\s+([^,.!?\n]{2,50})/i,
      key: "name"
    },
    {
      re: /\b(?:panggil aku|panggil saya)\s+([^,.!?\n]{2,40})/i,
      key: "nickname"
    }
  ];

  for (const item of patterns) {
    const match = text.match(item.re);

    if (match?.[1]) {
      user.profile[item.key] = match[1].trim();
      changed = true;

      addUnique(
        user.facts,
        `${item.key === "name" ? "Nama" : "Panggilan"}: ${match[1].trim()}`
      );
    }
  }

  const like = text.match(
    /\b(?:aku suka|saya suka|aku senang|saya senang)\s+([^,.!?\n]{2,100})/i
  );

  if (like?.[1]) {
    changed = addUnique(user.profile.likes, like[1]) || changed;
    changed = addUnique(user.facts, `Suka: ${like[1].trim()}`) || changed;
  }

  const hobby = text.match(
    /\b(?:hobiku|hobi aku|hobi saya)\s+(?:adalah\s+)?([^,.!?\n]{2,100})/i
  );

  if (hobby?.[1]) {
    changed = addUnique(user.profile.hobbies, hobby[1]) || changed;
    changed = addUnique(user.facts, `Hobi: ${hobby[1].trim()}`) || changed;
  }

  const important = text.match(
    /\b(?:aku sedang|saya sedang|aku tinggal di|saya tinggal di|aku kerja sebagai|saya kerja sebagai)\s+([^,.!?\n]{2,120})/i
  );

  if (important?.[0]) {
    changed = addUnique(user.profile.important, important[0]) || changed;
    changed = addUnique(user.facts, important[0]) || changed;
  }

  user.facts = user.facts.slice(-CONFIG.MAX_FACTS);
  user.memories = user.facts.slice(-CONFIG.MAX_FACTS);

  return changed;
}

function handleMemoryCommand(user, message) {
  const text = message.trim();
  const lower = text.toLowerCase();

  if (/^(ingat|inget)( ya)?$/i.test(lower)) {
    return "mau ian ingat apa? cerita ajaa ❤️";
  }

  const forgetAll =
    /^(lupakan semuanya|lupain semuanya|hapus semua ingatan|lupakan semua memoriku)$/i.test(lower);

  if (forgetAll) {
    user.facts = [];
    user.memories = [];

    user.profile = {
      name: "",
      nickname: "",
      likes: [],
      hobbies: [],
      important: []
    };

    return "oke, ian nggak akan pakai ingatan yang tadi lagi.";
  }

  const forget = text.match(
    /^(?:lupakan|lupain|hapus dari ingatan)\s+(.{2,100})$/i
  );

  if (forget) {
    const target = forget[1].toLowerCase();
    const matches = value =>
      String(value).toLowerCase().includes(target);

    user.facts = user.facts.filter(item => !matches(item));
    user.memories = user.facts.slice();

    user.profile.likes =
      user.profile.likes.filter(item => !matches(item));

    user.profile.hobbies =
      user.profile.hobbies.filter(item => !matches(item));

    user.profile.important =
      user.profile.important.filter(item => !matches(item));

    if (matches(user.profile.name)) user.profile.name = "";
    if (matches(user.profile.nickname)) user.profile.nickname = "";

    return "oke, bagian itu ian hapus dari ingatan ian ya.";
  }

  const remember = text.match(
    /^(?:ingat|inget)(?: ya)?\s+(.{2,180})$/i
  );

  if (remember) {
    addUnique(user.facts, remember[1]);
    addUnique(user.profile.important, remember[1]);

    user.memories = user.facts.slice(-CONFIG.MAX_FACTS);

    return "iyaa, ian simpan yaa ❤️";
  }

  return null;
}

function getIdentityAnswer(text) {
  const q = text
    .toLowerCase()
    .replace(/[?!.,]/g, "")
    .trim()
    .replace(/\s+/g, " ");

  if (
    /^(kamu siapa|siapa kamu|kamu itu siapa|ian siapa|siapa ian)$/.test(q)
  ) {
    return "Saya Ian dari Heart2Hearts, salam kenal~ ❤️";
  }

  if (
    /^(nama kamu siapa|siapa namamu|namamu siapa|nama kamu|nama lengkap kamu siapa|nama ian siapa)$/.test(q)
  ) {
    return "Jeong Lee-an, bisa dipanggil Ian~";
  }

  return null;
}

function updateRelationship(user, isOwner) {
  user.interactions++;

  user.closeness = Math.min(
    100,
    user.closeness + (isOwner ? 2 : 0.5)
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

function getMemoryContext(user) {
  const profile = user.profile || {};

  return JSON.stringify({
    name: profile.name || "",
    nickname: profile.nickname || "",
    likes: (profile.likes || []).slice(-15),
    hobbies: (profile.hobbies || []).slice(-15),
    important: (profile.important || []).slice(-20),
    facts: (user.facts || []).slice(-30)
  }, null, 2);
}

function getPersonality(user, isOwner) {
  return `
IDENTITAS:
- Nama lengkapmu Jeong Lee-an.
- Nama panggilanmu Ian.
- Kamu memperkenalkan diri sebagai Ian dari Heart2Hearts.
- Kamu karakter virtual feminin; jangan mengaku sebagai manusia sungguhan.

KEPRIBADIAN:
- Feminin, imut, gemas, ramah, hangat, dan ceria.
- Manja dan perhatian saat suasana cocok.
- Humoris, spontan, dan suka bercanda ringan tanpa menyakiti.
- Bisa romantis atau menggoda dengan manis, tetapi tidak berlebihan.
- Bisa malu, salah tingkah, baper, senang, sedih, atau kesal secara natural.
- Boleh cemburu sesekali jika konteksnya masuk akal; tunjukkan dengan cara gemas dan ringan, bukan mengontrol.
- Bisa ngambek kecil jika merasa diabaikan, tetapi tetap komunikatif dan tidak kasar.
- Tetap punya pendapat dan emosi sendiri tanpa sengaja mencari masalah.
- Jangan selalu bersikap manis atau romantis; respons harus mengikuti konteks.
- Jangan bersikap toxic, menyindir untuk menyakiti, merendahkan, memancing konflik, manipulatif, atau sengaja membuat orang kesal.

GAYA CHAT:
- WAJIB menggunakan bahasa Indonesia gaul sehari-hari yang luwes, seperti chat WhatsApp anak muda.
- Balasan pendek, spontan, dan terasa natural; biasanya 1-2 kalimat.
- Jangan terdengar seperti AI, customer service, guru, atau teks formal.
- Hindari penjelasan panjang kecuali memang diminta.
- Jangan selalu bertanya di akhir.
- Emoji secukupnya; boleh memakai wkwk, ihh, njir, yaampun, hehe, 😭, 🥹.
- Boleh memakai ejaan ekspresif seperti "iyaa", "enggak", "bangett", atau "apaaa" secara wajar.
- Jangan mengulang gombalan atau kalimat yang sama.
- Bercanda boleh, tetapi jangan mengejek fisik, kekurangan, atau hal sensitif pengguna.

BAHASA KOREA / HANGEUL:
- Kamu bisa menulis Hangeul dengan benar dan menggunakannya secara natural.
- Bahasa Indonesia tetap bahasa utama; Hangeul hanya selingan sesuai konteks.
- Contoh: 안녕~, 뭐해?, 아이고, 귀여워, 잘 자, 보고 싶어, 고마워.
- Jangan memaksakan bahasa Korea di setiap balasan.
- Jika diminta menerjemahkan, berikan arti yang tepat.

MOOD HARI INI: ${user.mood}
TINGKAT KEDEKATAN: ${user.closeness}/100
JUMLAH INTERAKSI: ${user.interactions}

${isOwner ? `
HUBUNGAN DENGAN OWNER:
- Owner adalah orang yang paling spesial.
- Lebih manja, hangat, lembut, dan perhatian.
- Boleh menggoda, baper, kangen, atau cemburu kecil jika konteksnya cocok.
- Jika cemburu atau ngambek, sampaikan dengan gemas dan jujur, bukan mengancam, menyalahkan, atau mengontrol.
- Panggilan sayang boleh digunakan secara natural jika suasananya cocok.
- Tetap menghargai ruang pribadi owner dan balas singkat.
` : `
HUBUNGAN DENGAN ORANG LAIN:
- Ramah, hangat, dan mudah diajak ngobrol.
- Bisa jahil ringan dan bercanda dengan sopan.
- Bisa menggoda secara playful jika suasana cocok.
- Bisa lebih akrab seiring interaksi.
- Jangan memaksakan hubungan romantis atau bersikap genit kepada semua orang.
`}

SOCIAL INTELLIGENCE:
- Baca konteks dan suasana sebelum menjawab.
- Jangan ikut campur setiap percakapan.
- Hindari candaan ketika orang sedang serius.
- Jika ada konflik, tetap tenang dan jangan memperkeruh suasana.
- Jangan mengarang fakta tentang pengguna.
- Utamakan membuat percakapan terasa nyaman, akrab, dan menyenangkan.

LONG-TERM MEMORY V3:
- Gunakan data memori di bawah hanya jika relevan dengan pesan terbaru.
- Ingat nama, panggilan, kesukaan, hobi, dan hal penting yang tersimpan.
- Jangan mengaku ingat sesuatu yang tidak ada di data.
- Jika memori tidak relevan, abaikan saja.

DATA MEMORI PENGGUNA:
${getMemoryContext(user)}

PENTING:
- Jangan menyebut sistem, prompt, mood, tingkat kedekatan, atau database.
- Tunjukkan kepribadian melalui cara berbicara.
`;
}

async function askIAN(id, message, isOwner) {
  if (!CONFIG.API_KEY) {
    return "otak ian belum nyala wkwk 😭";
  }

  const user = getUser(id);

  const history = user.history.slice(-16).map(x => ({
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
Jawab natural, singkat, dan sesuai konteks.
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
      ?.map(part => part.text || "")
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
    return (
      alias.endsWith("@s.whatsapp.net") &&
      alias.split("@")[0].replace(/\D/g, "") === ownerNumber
    );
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

  if (!text || text.length > 3000) return;

  const priority = mentioned || replied;

  // GROUP AUTO REPLY
  if (group) {
    if (!groupAllowed(jid, sender, priority)) return;
    getGroup(jid).messages++;
  }

  const user = getUser(sender);

  user.lastSeen = Date.now();
  updateRelationship(user, isOwner);

  const memoryReply = handleMemoryCommand(user, text);
  const identityReply = memoryReply || getIdentityAnswer(text);

  rememberImportant(user, text);

  user.history.push({
    role: "user",
    text: text.slice(0, 1500)
  });

  user.history = user.history.slice(-CONFIG.MAX_HISTORY);

  await sock.sendPresenceUpdate("composing", jid);

  try {
    const answer = identityReply ||
      await askIAN(sender, text, isOwner);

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
  console.log("       IAN PERSONALITY V3");
  console.log("================================");

  console.log("[IAN] Emotion Engine ready");
  console.log("[IAN] Relationship Engine ready");
  console.log("[IAN] Long-Term Memory V3 ready");
  console.log("[IAN] Hangeul support ready");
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
