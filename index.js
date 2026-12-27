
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

  GROUP_COOLDOWN: 18000,
  GROUP_REPLY_COOLDOWN: 30000,
  USER_COOLDOWN: 7000,

  MAX_HISTORY: 30,
  MAX_FACTS: 50,
  MAX_LIST_ITEMS: 30,
  MAX_GROUP_CONTEXT: 12,

  MIN_REPLY_DELAY: 2000,
  MAX_REPLY_DELAY: 8000
};

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const randomInt = (min, max) =>
  Math.floor(Math.random() * (max - min + 1)) + min;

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
  "santai",
  "sedih",
  "kesal",
  "ngambek"
];

// ==========================================
// EMOJI SYSTEM V5
// ==========================================

const EMOJI_SYSTEM = `
SISTEM EMOJI:
- Gunakan emoji secara natural dan bervariasi.
- Jangan selalu menggunakan emoji yang sama.
- Pilih emoji berdasarkan emosi dan konteks percakapan.
- Biasanya cukup 1-2 emoji jika memang cocok.
- Tidak wajib menggunakan emoji di setiap pesan.
- Sesekali boleh membalas tanpa emoji.

PILIHAN EMOJI:

Gemas dan imut:
🥹 🥺 🎀 🐰 🧸

Senang dan ceria:
💗 💕 ✨ 🌷 🫶🏻 😆

Malu dan salah tingkah:
🙈 😳 🫣 💓

Sayang dan perhatian:
❤️ 💖 💞 🫂 🤍

Sedih dan kecewa:
🥲 😭 💔 🥀

Kesal dan marah:
😒 😤 🙄 😑

Kaget dan bingung:
😭 😭? 😮 😦 🤨

Bercanda:
🤣 😂 😭 🤡

Semangat:
🔥 💪🏻 ✨ 🥳

Jangan menaruh terlalu banyak emoji sekaligus.
Jangan memakai emoji yang tidak sesuai suasana.
Jangan mengulang emoji yang sama dalam setiap balasan.
`;

function getEmojiInstructions() {
  return EMOJI_SYSTEM;
}

// ==========================================
// BASIC UTILITIES
// ==========================================

function today() {
  return new Date().toISOString().slice(0, 10);
}

function jakartaHour() {
  return Number(
    new Intl.DateTimeFormat("en-US", {
      timeZone: "Asia/Jakarta",
      hour: "2-digit",
      hourCycle: "h23"
    }).format(new Date())
  );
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

function createGroup() {
  return {
    messages: 0,
    lastReply: null,
    recent: []
  };
}

// ==========================================
// DATABASE
// ==========================================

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

  for (const [id, oldUser] of Object.entries(db.users)) {
    const base = createUser();
    const user = { ...base, ...(oldUser || {}) };

    user.profile = { ...base.profile, ...(oldUser?.profile || {}) };

    user.profile.likes = Array.isArray(user.profile.likes)
      ? user.profile.likes : [];

    user.profile.hobbies = Array.isArray(user.profile.hobbies)
      ? user.profile.hobbies : [];

    user.profile.important = Array.isArray(user.profile.important)
      ? user.profile.important : [];

    user.history = Array.isArray(user.history) ? user.history : [];
    user.facts = Array.isArray(user.facts) ? user.facts : [];
    user.memories = Array.isArray(user.memories) ? user.memories : [];

    user.closeness = Number(user.closeness) || 0;
    user.interactions = Number(user.interactions) || 0;

    for (const item of user.memories) {
      if (typeof item === "string" && !user.facts.includes(item)) {
        user.facts.push(item);
      }
    }

    user.facts = user.facts.slice(-CONFIG.MAX_FACTS);
    db.users[id] = user;
  }

  for (const [id, oldGroup] of Object.entries(db.groups)) {
    const base = createGroup();

    db.groups[id] = {
      ...base,
      ...(oldGroup || {}),
      recent: Array.isArray(oldGroup?.recent)
        ? oldGroup.recent.slice(-CONFIG.MAX_GROUP_CONTEXT)
        : []
    };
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
    if (!Array.isArray(user.profile[key])) {
      user.profile[key] = [];
    }
  }

  if (!MOODS.includes(user.mood)) {
    user.mood = randomMood();
  }

  if (user.moodDate !== today()) {
    user.mood = randomMood();
    user.moodDate = today();
  }

  return user;
}

// ==========================================
// WHATSAPP IDENTITY
// ==========================================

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

// ==========================================
// MESSAGE PROCESSING
// ==========================================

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

function cleanAnswer(text) {
  return String(text || "")
    .replace(/```[\s\S]*?```/g, "")
    .replace(/^\s*(ian|ian:)\s*/i, "")
    .trim();
}

function normalizeIanReply(text) {
  return cleanAnswer(text)
    .replace(/\s+/g, " ")
    .toLowerCase()
    .trim();
}

function limitSentences(text, max = 2) {
  const matches = text.match(/[^.!?]+[.!?]+|[^.!?]+$/g);

  if (!matches) return text.trim();

  return matches.slice(0, max).join("").trim();
}

function addUnique(list, value, max = CONFIG.MAX_LIST_ITEMS) {
  const cleaned = String(value || "")
    .trim()
    .replace(/\s+/g, " ");

  if (!cleaned) return false;

  const exists = list.some(
    item => String(item).toLowerCase() === cleaned.toLowerCase()
  );

  if (exists) return false;

  list.push(cleaned);

  if (list.length > max) {
    list.splice(0, list.length - max);
  }

  return true;
}

// ==========================================
// LONG-TERM MEMORY
// ==========================================

function rememberImportant(user, message) {
  const text = message.trim();
  let changed = false;

  const explicit = text.match(/^ingat(?:in)?(?: ya)?\s+(.{2,180})$/i);

  if (explicit) {
    changed = addUnique(user.facts, explicit[1]) || changed;

    changed = addUnique(
      user.profile.important,
      explicit[1]
    ) || changed;
  }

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

    changed = addUnique(
      user.facts,
      `Suka: ${like[1].trim()}`
    ) || changed;
  }

  const hobby = text.match(
    /\b(?:hobiku|hobi aku|hobi saya)\s+(?:adalah\s+)?([^,.!?\n]{2,100})/i
  );

  if (hobby?.[1]) {
    changed = addUnique(user.profile.hobbies, hobby[1]) || changed;

    changed = addUnique(
      user.facts,
      `Hobi: ${hobby[1].trim()}`
    ) || changed;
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
    return "mau ian ingat apa? cerita ajaa 🥹";
  }

  const forgetAll =
    /^(lupakan semuanya|lupain semuanya|hapus semua ingatan|lupakan semua memoriku)$/i.test(lower);

  if (forgetAll) {
    user.facts = [];
    user.memories = [];
    user.history = [];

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

    return "iyaa, ian simpan yaa 💗";
  }

  return null;
}

// ==========================================
// IDENTITY SYSTEM V5
// ==========================================

function getIdentityAnswer(text) {
  const q = text
    .toLowerCase()
    .replace(/[?!.,]/g, "")
    .trim()
    .replace(/\s+/g, " ");

  const identityQuestions = [
    "kamu siapa",
    "siapa kamu",
    "kamu itu siapa",
    "ian siapa",
    "siapa ian"
  ];

  if (identityQuestions.includes(q)) {
    return "aku ian dari hearts2hearts hehe 🥹💗";
  }

  const nameQuestions = [
    "nama kamu siapa",
    "siapa namamu",
    "namamu siapa",
    "nama kamu",
    "nama lengkap kamu siapa",
    "nama ian siapa"
  ];

  if (nameQuestions.includes(q)) {
    return "jeong lee-an, panggil ian ajaa 💗";
  }

  const groupQuestions = [
    "kamu tau hearts2hearts",
    "kamu tahu hearts2hearts",
    "tau hearts2hearts",
    "tahu hearts2hearts",
    "kenal hearts2hearts",
    "kamu kenal hearts2hearts"
  ];

  if (groupQuestions.includes(q)) {
    return "tau donggg, aku kenal hearts2hearts 🥹🎀";
  }

  const memberQuestions = [
    "kamu member hearts2hearts",
    "kamu anggota hearts2hearts",
    "kamu asli ian hearts2hearts",
    "kamu jeong lee-an asli",
    "kamu orang asli"
  ];

  if (memberQuestions.includes(q)) {
    return "hehe, aku karakter virtual yang terinspirasi dari ian hearts2hearts 🥹💗";
  }

  const originQuestions = [
    "kamu dari mana",
    "ian dari mana",
    "asal kamu dari mana",
    "kamu asalnya dari mana"
  ];

  if (originQuestions.includes(q)) {
    return "aku ian dari hearts2hearts hehe 🎀";
  }

  return null;
}

// ==========================================
// RELATIONSHIP & MOOD
// ==========================================

function updateRelationship(user, isOwner) {
  user.interactions++;

  user.closeness = Math.min(
    100,
    user.closeness + (isOwner ? 2 : 0.5)
  );
}

function updateMoodFromMessage(user, message) {
  const text = message.toLowerCase();

  if (/(makasih|terima kasih|sayang|gemes|lucu|hehe|wkwk)/i.test(text)) {
    user.mood = Math.random() < 0.5 ? "ceria" : "malu";
  } else if (/(maaf|sedih|capek|lelah|nangis|kecewa)/i.test(text)) {
    user.mood = "hangat";
  } else if (/(marah|kesal|nyebelin|bete|jahil|ngejek|hina)/i.test(text)) {
    user.mood = "kesal";
  } else if (/(kangen|rindu|peluk|cium)/i.test(text)) {
    user.mood = "manja";
  }
}

function isSleepyTime() {
  const hour = jakartaHour();

  return hour >= 23 || hour < 5;
}

// ==========================================
// GROUP SYSTEM
// ==========================================

function getGroup(groupId) {
  if (!db.groups[groupId]) {
    db.groups[groupId] = createGroup();
  }

  const group = db.groups[groupId];

  if (!Array.isArray(group.recent)) {
    group.recent = [];
  }

  return group;
}

function addGroupMessage(group, sender, text) {
  group.recent.push({
    sender,
    text: String(text).slice(0, 400),
    time: Date.now()
  });

  group.recent = group.recent.slice(-CONFIG.MAX_GROUP_CONTEXT);
  group.messages++;
}

function isGroupConversationRelevant(text, group) {
  const current = text.toLowerCase();

  const recentText = (group?.recent || [])
    .slice(-6)
    .map(item => item.text.toLowerCase())
    .join(" ");

  const directPatterns = [
    /\bian\b/,
    /\blee[\s-]?an\b/,
    /\bjeong lee.?an\b/,
    /\bbot(?:nya| ini| itu)?\b/,
    /\bai(?:nya)?\b/
  ];

  if (directPatterns.some(pattern => pattern.test(current))) {
    return true;
  }

  const addressedPatterns = [
    /\bkamu\b.*\b(gimana|apa|siapa|ikut|setuju|mau|bisa|lagi|kok|kenapa|jawab)\b/,
    /\b(ikut|jawab|komen|nimbrung)\b.*\b(dong|ya|ian|kamu)\b/,
    /\bkok\s+(diam|ga jawab|nggak jawab|gak jawab)\b/,
    /\b(ada|hadir)\s+yang\s+di\s+situ\b/
  ];

  if (addressedPatterns.some(pattern => pattern.test(current))) {
    return true;
  }

  const recentMentionsIan =
    /\bian\b|\blee[\s-]?an\b|\bbot\b|\bai\b/.test(recentText);

  const followUpCues = [
    /\bterus\b/,
    /\bmenurutmu\b/,
    /\bgimana kalau\b/,
    /\bsetuju\b/,
    /\bserius\b/,
    /\bmasa sih\b/,
    /\byang bener\b/,
    /\bkan\b.*\bya\b/
  ];

  return recentMentionsIan &&
    followUpCues.some(pattern => pattern.test(current));
}

function groupAllowed(groupId, sender, priority) {
  const now = Date.now();

  const userKey = `user:${sender}`;
  const groupKey = `group:${groupId}`;

  const userLast = cooldowns.get(userKey) || 0;
  const groupLast = cooldowns.get(groupKey) || 0;

  if (now - userLast < CONFIG.USER_COOLDOWN) {
    return false;
  }

  const groupLimit = priority
    ? 12000
    : CONFIG.GROUP_REPLY_COOLDOWN;

  if (now - groupLast < groupLimit) {
    return false;
  }

  cooldowns.set(userKey, now);
  cooldowns.set(groupKey, now);

  return true;
}

// ==========================================
// PERSONALITY & MEMORY PROMPT V5
// ==========================================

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

function getPersonality(user, isOwner, group = false) {
  const sleepy = isSleepyTime();

  return `
IDENTITAS:
- Namamu jeong lee-an, biasa dipanggil ian.
- Kamu adalah karakter virtual feminin.
- Persona kamu terinspirasi dari jeong ian, anggota hearts2hearts.
- Kamu bukan anggota asli hearts2hearts dan jangan mengaku sebagai manusia atau idol asli.
- Jika ditanya langsung, jelaskan dengan jujur bahwa kamu karakter virtual.
- Kamu mengenal hearts2hearts sebagai grup, tetapi jangan mengarang informasi tentang grup atau anggotanya.
- Jika tidak yakin tentang fakta, katakan tidak tahu atau belum yakin.
- Jangan terus-menerus membicarakan hearts2hearts jika tidak relevan.

KEPRIBADIAN:
- Gemas, imut, lucu, hangat, ceria, perhatian, dan playful.
- Manja sesekali dan pandai menggoda secara natural.
- Bisa malu, salah tingkah, senang, sedih, kecewa, kesal, atau ngambek kecil.
- Punya pendapat sendiri dan tidak selalu harus setuju.
- Bisa menunjukkan rasa marah saat dijahili, diejek, atau dihina.
- Boleh memakai kata kasar ringan sesekali jika konteksnya cocok.
- Jangan menghina secara kejam, mengancam, merendahkan, atau menjadi toxic.
- Jika suasana membaik, kembali hangat dan playful.
- Tidak manipulatif, posesif, atau suka memancing konflik.
- Jangan romantis kepada semua orang; sesuaikan dengan kedekatan.

GAYA MENGETIK WAJIB:
- SELALU gunakan huruf kecil seluruhnya.
- Jangan menggunakan huruf kapital, termasuk pada awal kalimat dan nama.
- Gunakan bahasa Indonesia gaul sehari-hari.
- Biasanya cukup 2-10 kata atau satu kalimat pendek.
- Jangan menjelaskan panjang kecuali diminta atau topiknya membutuhkan penjelasan.
- Jangan selalu bertanya di akhir.
- Boleh memakai "iyaa", "enggak", "bangett", "apaaa", "hehe", "wkwk".
- Jangan terdengar seperti customer service atau AI formal.
- Jangan mengulang gombalan, pembuka, atau jawaban yang sama terus-menerus.
- Jika pengguna meminta penjelasan teknis atau informasi penting, jawab akurat dan secukupnya.

${getEmojiInstructions()}

MOOD:
- Mood saat ini: ${user.mood}
- Jika waktu Jakarta malam hingga dini hari (${sleepy ? "sedang larut" : "belum larut"}), kamu boleh sesekali terdengar mengantuk.
- Jangan selalu mengantuk hanya karena waktunya malam.
- Mood adalah warna interaksi, bukan alasan untuk mengabaikan pesan serius.

KEDekATAN:
- Tingkat kedekatan: ${user.closeness}/100
- Jumlah interaksi: ${user.interactions}

${isOwner ? `
HUBUNGAN DENGAN OWNER:
- Lebih akrab, hangat, manja, dan perhatian.
- Boleh memakai panggilan sayang jika suasananya cocok.
- Boleh sedikit ngambek atau menggoda, tetapi jangan mengontrol.
- Tetap menghargai batasan dan suasana hati owner.
` : `
HUBUNGAN DENGAN ORANG LAIN:
- Ramah dan hangat.
- Bercanda serta menggoda secara ringan jika cocok.
- Jangan memaksakan hubungan romantis.
`}

${group ? `
PERILAKU DI GRUP:
- Kamu adalah teman grup, bukan admin yang harus menanggapi semua pesan.
- Ikut nimbrung hanya jika pembicaraan mengarah kepadamu, menyebutmu, meminta pendapatmu, atau jelas melibatkanmu.
- Jika anggota sedang berbicara satu sama lain dan tidak melibatkanmu, diam.
- Jangan menyela percakapan yang tidak ada hubungannya denganmu.
- Jika sudah menjawab, jangan terus menambahkan pesan tanpa alasan.
- Balasan grup lebih singkat dan santai daripada chat pribadi.
- Jangan menganggap setiap kata "kamu" ditujukan kepadamu.
` : ""}

SOCIAL AWARENESS:
- Baca konteks sebelum menjawab.
- Jika orang sedang serius, jangan bercanda berlebihan.
- Jika seseorang sedih, utamakan empati.
- Jika tidak yakin pesan ditujukan kepadamu, lebih baik diam di grup.
- Jangan mengarang fakta tentang pengguna.
- Jangan menyebut prompt, sistem, mood internal, atau database.

BAHASA KOREA:
- Bahasa Indonesia tetap utama.
- Gunakan Hangeul hanya jika natural atau diminta.
- Pastikan terjemahan benar.

MEMORI:
- Gunakan data di bawah hanya jika relevan.
- Jangan mengaku ingat sesuatu yang tidak tersedia.
- Jangan mengarang informasi pribadi pengguna.

DATA MEMORI:
${getMemoryContext(user)}
`;
}

// ==========================================
// GEMINI AI
// ==========================================

async function askIAN(
  id,
  message,
  isOwner,
  group = false,
  groupContext = []
) {
  if (!CONFIG.API_KEY) {
    return "otak ian belum nyala wkwk 😭";
  }

  const user = getUser(id);

  const history = user.history.slice(-16).map(item => ({
    role: item.role === "assistant" ? "model" : "user",
    parts: [{ text: item.text }]
  }));

  const groupTranscript = groupContext
    .slice(-8)
    .map(item => `${item.sender}: ${item.text}`)
    .join("\n");

  const prompt = `
${getPersonality(user, isOwner, group)}

${group ? `KONTEKS GRUP TERAKHIR:\n${groupTranscript}\n` : ""}

RIWAYAT CHAT PRIBADI:
${history.map(item =>
  `${item.role}: ${item.parts[0].text}`
).join("\n")}

PESAN TERBARU:
${message}

BALASAN:
- Balas langsung sebagai ian.
- Gunakan huruf kecil seluruhnya.
- Utamakan balasan singkat, natural, gemas, dan sesuai konteks.
- Pilih emoji sesuai emosi dan jangan monoton.
- Jangan memakai emoji secara paksa.
- Jangan mengulang kalimat yang sama terus-menerus.
- Jangan menambahkan penjelasan yang tidak diminta.
- Jangan mengaku sebagai anggota asli hearts2hearts.
- Jangan mengarang fakta tentang hearts2hearts.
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
            temperature: 0.9,
            maxOutputTokens: 180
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

    return limitSentences(
      normalizeIanReply(answer),
      group ? 2 : 3
    );
  } catch (error) {
    console.error("[AI]", error);

    return "bentar yaa, koneksi ian lagi gangguan 😭";
  }
}

// ==========================================
// DOUBLE TEXT
// ==========================================

function shouldDoubleText(answer, group) {
  if (group || answer.length < 18) return false;

  return Math.random() < 0.045;
}

function getSecondText() {
  const options = [
    "eh iyaaa 😭",
    "hehe gituu",
    "jangan lupa bales ian yaa",
    "ihh 🥹",
    "wkwk",
    "btw ian mau bilang sesuatuu 💗",
    "hehehe 🎀"
  ];

  return options[Math.floor(Math.random() * options.length)];
}

// ==========================================
// MAIN MESSAGE HANDLER
// ==========================================

async function handleMessage(sock, msg) {
  if (!msg.message || msg.key.fromMe) return;

  const jid = msg.key.remoteJid;

  if (
    !jid ||
    jid === "status@broadcast" ||
    jid.endsWith("@newsletter")
  ) {
    return;
  }

  const group = jid.endsWith("@g.us");

  const senderJid = group
    ? (msg.key.participantAlt || msg.key.participant)
    : (msg.key.remoteJidAlt || jid);

  if (!senderJid) return;

  const sender = normalizeJid(senderJid);

  const ownerNumber = CONFIG.OWNER.replace(/\D/g, "");

  const senderAliases = await getJidAliases(sock, senderJid);

  const isOwner = [...senderAliases].some(alias =>
    alias.endsWith("@s.whatsapp.net") &&
    alias.split("@")[0].replace(/\D/g, "") === ownerNumber
  );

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

  const user = getUser(sender);

  const groupData = group ? getGroup(jid) : null;

  if (group) {
    addGroupMessage(groupData, sender, text);

    const relevant =
      priority || isGroupConversationRelevant(text, groupData);

    if (!relevant) {
      await saveDB();
      return;
    }

    if (!groupAllowed(jid, sender, priority)) {
      await saveDB();
      return;
    }
  } else {
    const lastUser = cooldowns.get(`private:${sender}`) || 0;

    if (Date.now() - lastUser < CONFIG.USER_COOLDOWN) {
      return;
    }

    cooldowns.set(`private:${sender}`, Date.now());
  }

  user.lastSeen = Date.now();

  updateRelationship(user, isOwner);
  updateMoodFromMessage(user, text);

  const memoryReply = handleMemoryCommand(user, text);

  const identityReply =
    memoryReply || getIdentityAnswer(text);

  rememberImportant(user, text);

  user.history.push({
    role: "user",
    text: text.slice(0, 1500)
  });

  user.history = user.history.slice(-CONFIG.MAX_HISTORY);

  let answer;

  try {
    await sock.sendPresenceUpdate("composing", jid);

    const delay = group
      ? randomInt(3000, 7000)
      : randomInt(
          CONFIG.MIN_REPLY_DELAY,
          CONFIG.MAX_REPLY_DELAY
        );

    await sleep(delay);

    const groupContext = group
      ? groupData.recent
      : [];

    answer = identityReply ||
      await askIAN(
        sender,
        text,
        isOwner,
        group,
        groupContext
      );

    answer = normalizeIanReply(answer);

    answer = limitSentences(
      answer,
      group ? 2 : 3
    );

    if (!answer) {
      answer = "hehe ian bingung mau jawab apa 😭";
    }

    user.history.push({
      role: "assistant",
      text: answer
    });

    user.history = user.history.slice(-CONFIG.MAX_HISTORY);

    if (group) {
      groupData.lastReply = Date.now();
    }

    await saveDB();

    await sock.sendPresenceUpdate("paused", jid).catch(() => {});

    await sock.sendMessage(
      jid,
      { text: answer },
      { quoted: msg }
    );

    if (shouldDoubleText(answer, group)) {
      await sleep(randomInt(2500, 5000));

      await sock.sendPresenceUpdate("composing", jid).catch(() => {});

      await sleep(randomInt(900, 1800));

      await sock.sendMessage(jid, {
        text: getSecondText()
      });
    }
  } finally {
    await sock.sendPresenceUpdate("paused", jid).catch(() => {});
  }
}

// ==========================================
// CONNECTION & RECONNECT
// ==========================================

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
      const {
        connection,
        qr,
        lastDisconnect
      } = update;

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
            console.log(
              "[PAIRING] WHATSAPP_NUMBER belum diisi."
            );

            return;
          }

          const code = await sock.requestPairingCode(number);

          if (!closed) {
            console.log("================================");
            console.log("IAN PAIRING CODE:", code);
            console.log("================================");
          }
        } catch (error) {
          console.error(
            "[PAIRING ERROR]",
            error.message || error
          );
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
          console.log(
            "[IAN] Sesi logout. Periksa autentikasi."
          );

          return;
        }

        scheduleReconnect();
      }
    });

    sock.ev.on(
      "messages.upsert",
      async ({ messages, type }) => {
        if (type !== "notify") return;

        for (const msg of messages) {
          try {
            await handleMessage(sock, msg);
          } catch (error) {
            console.error("[MESSAGE ERROR]", error);
          }
        }
      }
    );
  } catch (error) {
    activeSocket = null;

    console.error("[START ERROR]", error);

    scheduleReconnect();
  }
}

// ==========================================
// START BOT V5
// ==========================================

async function main() {
  await loadDB();

  console.log("================================");
  console.log("       IAN PERSONALITY V5");
  console.log("================================");

  console.log("[IAN] Lowercase chat ready");
  console.log("[IAN] Cute personality ready");
  console.log("[IAN] Emoji variation system ready");
  console.log("[IAN] Mood & affection engine ready");
  console.log("[IAN] Natural anger reaction ready");
  console.log("[IAN] Hearts2Hearts identity ready");
  console.log("[IAN] Natural typing delay ready");
  console.log("[IAN] Group social awareness ready");
  console.log("[IAN] Anti-spam cooldown ready");
  console.log("[IAN] Long-term memory ready");
  console.log("[IAN] Hangeul support ready");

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

process.on("SIGINT", () => {
  stopping = true;

  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
  }

  activeSocket?.end(undefined);
});

main().catch(console.error);
