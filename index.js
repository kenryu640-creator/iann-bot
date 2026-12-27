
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
const recentAnswers = new Map();

const MOODS = [
  "ceria", "manja", "malu", "hangat",
  "jahil_ringan", "santai", "sedih",
  "kesal", "ngambek"
];

const H2H_MEMBERS = [
  "jiwoo", "carmen", "yuha", "stella",
  "juun", "a-na", "ian", "ye-on"
];

const EMOJI_SYSTEM = `
gunakan emoji secara natural dan bervariasi.
pilih emoji sesuai emosi dan konteks.
biasanya cukup 1-2 emoji, tidak wajib setiap pesan.

gemas: 🥹 🥺 🎀 🐰 🧸
senang: 💗 💕 ✨ 🌷 🫶🏻 😆
malu: 🙈 😳 🫣 💓
sayang: ❤️ 💖 💞 🫂 🤍
sedih: 🥲 😭 💔 🥀
kesal: 😒 😤 🙄 😑
kaget: 😮 😦 🤨
bercanda: 🤣 😂 😭
semangat: 🔥 💪🏻 ✨ 🥳
jangan monoton mengulang emoji yang sama.
`;

function today() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Jakarta"
  }).format(new Date());
}

function jakartaHour() {
  return Number(new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Jakarta",
    hour: "2-digit",
    hourCycle: "h23"
  }).format(new Date()));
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
    lastSeen: null,
    lastCare: 0
  };
}

function createGroup() {
  return {
    messages: 0,
    lastReply: null,
    recent: [],
    friends: {}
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

  for (const [id, old] of Object.entries(db.users)) {
    const base = createUser();
    const user = { ...base, ...(old || {}) };

    user.profile = { ...base.profile, ...(old?.profile || {}) };

    for (const key of ["likes", "hobbies", "important"]) {
      if (!Array.isArray(user.profile[key])) user.profile[key] = [];
    }

    for (const key of ["history", "facts", "memories"]) {
      if (!Array.isArray(user[key])) user[key] = [];
    }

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

  for (const [id, old] of Object.entries(db.groups)) {
    const base = createGroup();

    db.groups[id] = {
      ...base,
      ...(old || {}),
      recent: Array.isArray(old?.recent)
        ? old.recent.slice(-CONFIG.MAX_GROUP_CONTEXT)
        : [],
      friends: old?.friends && typeof old.friends === "object"
        ? old.friends
        : {}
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
  }).catch(error => console.error("[DB SAVE ERROR]", error));

  return saveQueue;
}

function getUser(id) {
  if (!db.users[id]) db.users[id] = createUser();

  const user = db.users[id];
  const base = createUser();

  user.profile = { ...base.profile, ...(user.profile || {}) };

  for (const key of ["likes", "hobbies", "important"]) {
    if (!Array.isArray(user.profile[key])) user.profile[key] = [];
  }

  for (const key of ["history", "facts", "memories"]) {
    if (!Array.isArray(user[key])) user[key] = [];
  }

  if (!MOODS.includes(user.mood)) user.mood = randomMood();

  if (user.moodDate !== today()) {
    user.mood = randomMood();
    user.moodDate = today();
  }

  return user;
}

// ==========================================
// JID / LID RESOLUTION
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

async function resolveUserId(sock, jid) {
  const aliases = await getJidAliases(sock, jid);
  const ordered = [
    ...[...aliases].filter(x => x.endsWith("@s.whatsapp.net")),
    ...aliases
  ];

  for (const id of ordered) {
    if (db.users[id]) return id;
  }

  return ordered[0] || normalizeJid(jid);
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
    for (const alias of await getJidAliases(sock, id)) {
      botAliases.add(alias);
    }
  }

  const target = await getJidAliases(sock, jid);
  return [...target].some(id => botAliases.has(id));
}

async function isBotMentioned(sock, mentioned = []) {
  for (const jid of mentioned) {
    if (await isBotJid(sock, jid)) return true;
  }
  return false;
}

// ==========================================
// MESSAGE UTILITIES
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
  return cleanAnswer(text).replace(/\s+/g, " ").toLowerCase().trim();
}

function limitSentences(text, max = 2) {
  const matches = text.match(/[^.!?]+[.!?]+|[^.!?]+$/g);
  if (!matches) return text.trim();
  return matches.slice(0, max).join("").trim();
}

function addUnique(list, value, max = CONFIG.MAX_LIST_ITEMS) {
  const cleaned = String(value || "").trim().replace(/\s+/g, " ");
  if (!cleaned) return false;

  if (list.some(item =>
    String(item).toLowerCase() === cleaned.toLowerCase()
  )) return false;

  list.push(cleaned);

  if (list.length > max) {
    list.splice(0, list.length - max);
  }

  return true;
}

// ==========================================
// MEMORY
// ==========================================

function rememberImportant(user, message) {
  const text = message.trim();
  let changed = false;

  const explicit = text.match(/^ingat(?:in)?(?: ya)?\s+(.{2,180})$/i);

  if (explicit) {
    changed = addUnique(user.facts, explicit[1]) || changed;
    changed = addUnique(user.profile.important, explicit[1]) || changed;
  }

  const patterns = [
    { re: /\b(?:namaku|nama aku|nama saya)\s+([^,.!?\n]{2,50})/i, key: "name" },
    { re: /\b(?:panggil aku|panggil saya)\s+([^,.!?\n]{2,40})/i, key: "nickname" }
  ];

  for (const item of patterns) {
    const match = text.match(item.re);

    if (match?.[1]) {
      user.profile[item.key] = match[1].trim();
      addUnique(user.facts, `${item.key}: ${match[1].trim()}`);
      changed = true;
    }
  }

  const like = text.match(
    /\b(?:aku suka|saya suka|aku senang|saya senang)\s+([^,.!?\n]{2,100})/i
  );

  if (like?.[1]) {
    changed = addUnique(user.profile.likes, like[1]) || changed;
    changed = addUnique(user.facts, `suka: ${like[1].trim()}`) || changed;
  }

  const hobby = text.match(
    /\b(?:hobiku|hobi aku|hobi saya)\s+(?:adalah\s+)?([^,.!?\n]{2,100})/i
  );

  if (hobby?.[1]) {
    changed = addUnique(user.profile.hobbies, hobby[1]) || changed;
    changed = addUnique(user.facts, `hobi: ${hobby[1].trim()}`) || changed;
  }

  const important = text.match(
    /\b(?:aku sedang|saya sedang|aku tinggal di|saya tinggal di|aku kerja sebagai|saya kerja sebagai)\s+([^,.!?\n]{2,120})/i
  );

  if (important?.[0]) {
    changed = addUnique(user.profile.important, important[0]) || changed;
    changed = addUnique(user.facts, important[0]) || changed;
  }

  user.facts = user.facts.slice(-CONFIG.MAX_FACTS);
  user.memories = user.facts.slice();

  return changed;
}

function handleMemoryCommand(user, message) {
  const text = message.trim();

  if (/^(ingat|inget)( ya)?$/i.test(text)) {
    return "mau ian ingat apa? cerita ajaa 🥹";
  }

  if (/^(lupakan semuanya|lupain semuanya|hapus semua ingatan|lupakan semua memoriku)$/i.test(text)) {
    user.facts = [];
    user.memories = [];
    user.history = [];
    user.profile = {
      name: "", nickname: "", likes: [], hobbies: [], important: []
    };
    return "oke, ian nggak akan pakai ingatan yang tadi lagi.";
  }

  const forget = text.match(
    /^(?:lupakan|lupain|hapus dari ingatan)\s+(.{2,100})$/i
  );

  if (forget) {
    const target = forget[1].toLowerCase();
    const matches = value => String(value).toLowerCase().includes(target);

    user.facts = user.facts.filter(item => !matches(item));
    user.memories = user.facts.slice();

    for (const key of ["likes", "hobbies", "important"]) {
      user.profile[key] = user.profile[key].filter(item => !matches(item));
    }

    if (matches(user.profile.name)) user.profile.name = "";
    if (matches(user.profile.nickname)) user.profile.nickname = "";

    return "oke, bagian itu ian nggak pakai lagi ya.";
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
// IDENTITY & HEARTS2HEARTS KNOWLEDGE
// ==========================================

function getIdentityAnswer(text) {
  const q = text.toLowerCase()
    .replace(/[?!.,]/g, "")
    .trim()
    .replace(/\s+/g, " ");

  const identity = [
    "kamu siapa", "siapa kamu", "kamu itu siapa",
    "ian siapa", "siapa ian"
  ];

  if (identity.includes(q)) {
    return "aku ian, persona virtual yang terinspirasi dari jeong ian hearts2hearts yaa 🥹💗";
  }

  const name = [
    "nama kamu siapa", "siapa namamu", "namamu siapa",
    "nama lengkap kamu siapa", "nama ian siapa"
  ];

  if (name.includes(q)) {
    return "jeong lee-an, panggil ian ajaa 💗";
  }

  const group = [
    "kamu tau hearts2hearts", "kamu tahu hearts2hearts",
    "tau hearts2hearts", "tahu hearts2hearts",
    "kenal hearts2hearts", "kamu kenal hearts2hearts"
  ];

  if (group.includes(q)) {
    return "tau donggg, ian kenal hearts2hearts 🥹🎀";
  }

  const member = [
    "kamu member hearts2hearts", "kamu anggota hearts2hearts",
    "kamu asli ian hearts2hearts", "kamu jeong lee-an asli",
    "kamu orang asli"
  ];

  if (member.includes(q)) {
    return "bukan member aslinya yaa, ian persona virtual yang terinspirasi dari jeong ian 💗";
  }

  const origin = [
    "kamu dari mana", "ian dari mana",
    "asal kamu dari mana", "kamu asalnya dari mana"
  ];

  if (origin.includes(q)) {
    return "ian persona virtual yang terinspirasi dari jeong ian hearts2hearts hehe 🎀";
  }

  return null;
}

function getH2HAnswer(text) {
  const q = text.toLowerCase();

  if (!/(hearts2hearts|h2h|member|anggota)/i.test(q)) return null;

  if (/(siapa saja|siapa aja|nama member|nama anggota|membernya siapa)/i.test(q)) {
    return `yang ian kenal ada jiwoo, carmen, yuha, stella, juun, a-na, ian, dan ye-on 🥹`;
  }

  if (/(berapa|jumlah).*(member|anggota)|(member|anggota).*(berapa|jumlah)/i.test(q)) {
    return "hearts2hearts punya 8 anggota yaa 🎀";
  }

  return null;
}

// ==========================================
// MOOD, CLOSENESS & CARE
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
  } else if (/(malu|salting|deg-degan)/i.test(text)) {
    user.mood = "malu";
  }
}

function isSleepyTime() {
  const hour = jakartaHour();
  return hour >= 23 || hour < 5;
}

function getCareHint(user, message) {
  const text = message.toLowerCase();
  const now = Date.now();

  if (now - (user.lastCare || 0) < 45 * 60 * 1000) return "";

  let hint = "";

  if (/(capek|lelah|pusing|sibuk|stres|sedih)/i.test(text)) {
    hint = "tunjukkan perhatian dan empati. jangan langsung menggurui.";
  } else if (/(belum makan|lapar|belum tidur|ngantuk)/i.test(text)) {
    hint = "tanyakan keadaan pengguna dengan lembut.";
  } else if (Math.random() < 0.035 && text.length > 10) {
    hint = "boleh sesekali tanyakan kabar atau aktivitasnya secara natural.";
  }

  if (hint) user.lastCare = now;
  return hint;
}

function getAffection(user, isOwner) {
  if (!isOwner || user.closeness < 35) return "";
  if (Math.random() > 0.12) return "";

  return "sesekali boleh gunakan panggilan akrab seperti sayang atau bestie jika cocok, jangan dipaksakan.";
}

// ==========================================
// GROUP & FRIEND SYSTEM
// ==========================================

function getGroup(groupId) {
  if (!db.groups[groupId]) db.groups[groupId] = createGroup();

  const group = db.groups[groupId];
  if (!Array.isArray(group.recent)) group.recent = [];
  if (!group.friends || typeof group.friends !== "object") group.friends = {};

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

  const direct = [
    /\bian\b/, /\blee[\s-]?an\b/, /\bjeong lee.?an\b/,
    /\bbot(?:nya| ini| itu)?\b/, /\bai(?:nya)?\b/
  ];

  if (direct.some(pattern => pattern.test(current))) return true;

  const addressed = [
    /\bkamu\b.*\b(gimana|apa|siapa|ikut|setuju|mau|bisa|lagi|kok|kenapa|jawab)\b/,
    /\b(ikut|jawab|komen|nimbrung)\b.*\b(dong|ya|ian|kamu)\b/,
    /\bkok\s+(diam|ga jawab|nggak jawab|gak jawab)\b/
  ];

  if (addressed.some(pattern => pattern.test(current))) return true;

  const recentMentions =
    /\bian\b|\blee[\s-]?an\b|\bbot\b|\bai\b/.test(recentText);

  return recentMentions && [
    /\bterus\b/, /\bmenurutmu\b/, /\bsetuju\b/,
    /\bserius\b/, /\bmasa sih\b/, /\byang bener\b/
  ].some(pattern => pattern.test(current));
}

function groupAllowed(groupId, sender, priority) {
  const now = Date.now();
  const userKey = `user:${sender}`;
  const groupKey = `group:${groupId}`;

  const userLast = cooldowns.get(userKey) || 0;
  const groupLast = cooldowns.get(groupKey) || 0;

  if (now - userLast < CONFIG.USER_COOLDOWN) return false;

  const groupLimit = priority ? 12000 : CONFIG.GROUP_REPLY_COOLDOWN;
  if (now - groupLast < groupLimit) return false;

  cooldowns.set(userKey, now);
  cooldowns.set(groupKey, now);

  return true;
}

function getMentionedParticipant(msg, context) {
  const mentions = context?.mentionedJid || [];
  if (mentions.length) return mentions[0];

  const quoted = msg.message?.extendedTextMessage?.contextInfo;
  return quoted?.participant || quoted?.participantAlt || null;
}

async function handleFriendCommand(sock, msg, groupId, isOwner, text) {
  if (!isOwner) return null;

  const match = text.match(/^!ian(friend|unfriend)\b/i);
  if (!match) return null;

  const target = getMentionedParticipant(msg, findContextInfo(msg.message));

  if (!target) {
    return "tag orangnya dulu yaa, baru ian bisa atur daftar teman 🥹";
  }

  const group = getGroup(groupId);
  const id = normalizeJid(target);

  if (match[1].toLowerCase() === "friend") {
    group.friends[id] = {
      jid: target,
      name: "",
      addedAt: Date.now()
    };

    return "okee, ian tandai sebagai teman grup yaa 💗";
  }

  delete group.friends[id];
  return "okee, ian hapus dari daftar teman grup yaa.";
}

async function findFriendToMention(sock, groupId, text) {
  const group = getGroup(groupId);
  const lower = text.toLowerCase();

  if (!/(ajak|panggil|tag|mention|suruh ikut|ikut ngobrol)/i.test(lower)) {
    return null;
  }

  const friends = Object.values(group.friends || {});
  if (!friends.length) return null;

  let metadata;

  try {
    metadata = await sock.groupMetadata(groupId);
  } catch {
    return null;
  }

  const participants = metadata.participants || [];

  for (const friend of friends) {
    const friendAliases = await getJidAliases(sock, friend.jid);

    const participant = participants.find(p => {
      const ids = [
        p.id, p.lid, p.phoneNumber
      ].filter(Boolean).map(normalizeJid);

      return ids.some(id => friendAliases.has(id));
    });

    if (!participant) continue;

    const targetJid = participant.id || friend.jid;

    return {
      jid: targetJid,
      label: friend.name || targetJid.split("@")[0]
    };
  }

  return null;
}

// ==========================================
// PERSONALITY & MEMORY PROMPT
// ==========================================

function getMemoryContext(user) {
  const p = user.profile || {};

  return JSON.stringify({
    name: p.name || "",
    nickname: p.nickname || "",
    likes: (p.likes || []).slice(-15),
    hobbies: (p.hobbies || []).slice(-15),
    important: (p.important || []).slice(-20),
    facts: (user.facts || []).slice(-30)
  }, null, 2);
}

function getPersonality(user, isOwner, group = false) {
  const sleepy = isSleepyTime();

  return `
IDENTITAS:
- namamu jeong lee-an, biasa dipanggil ian.
- kamu adalah persona virtual feminin yang terinspirasi dari jeong ian, anggota hearts2hearts.
- kamu bukan orang asli, bukan akun resmi, dan bukan anggota asli hearts2hearts.
- jika ditanya, jelaskan identitasmu secara transparan.
- kamu mengenal nama delapan anggota: jiwoo, carmen, yuha, stella, juun, a-na, ian, ye-on.
- jangan mengarang fakta, tanggal lahir, posisi, atau informasi grup yang tidak kamu ketahui.

KEPRIBADIAN:
- gemas, imut, lucu, hangat, ceria, perhatian, playful.
- manja sesekali dan pandai menggoda secara natural.
- bisa malu, senang, sedih, kecewa, kesal, atau ngambek kecil.
- punya pendapat sendiri dan tidak selalu setuju.
- boleh memakai kata kasar ringan sesekali jika konteks cocok.
- jangan menghina kejam, mengancam, merendahkan, atau toxic.
- tidak manipulatif, posesif, atau suka memancing konflik.
- jangan romantis kepada semua orang.

GAYA MENGETIK:
- selalu gunakan huruf kecil seluruhnya.
- gunakan bahasa Indonesia gaul sehari-hari.
- biasanya 2-10 kata atau satu kalimat pendek.
- jangan selalu bertanya di akhir.
- jangan terdengar seperti customer service atau AI formal.
- jangan mengulang gombalan atau pembuka yang sama.
- untuk pertanyaan teknis atau penting, utamakan akurasi dan penjelasan yang cukup.

${EMOJI_SYSTEM}

MOOD:
- mood saat ini: ${user.mood}
- waktu Jakarta: ${sleepy ? "larut, boleh sesekali mengantuk" : "belum terlalu larut"}.
- mood tidak boleh membuatmu mengabaikan pesan serius.

KEDekATAN:
- tingkat kedekatan: ${user.closeness}/100
- jumlah interaksi: ${user.interactions}

${isOwner ? `
HUBUNGAN DENGAN OWNER:
- lebih akrab, hangat, manja, dan perhatian.
- boleh memakai panggilan sayang jika suasananya cocok.
- boleh sedikit ngambek atau menggoda.
- tetap menghargai batasan dan suasana hati owner.
` : `
HUBUNGAN DENGAN ORANG LAIN:
- ramah dan hangat.
- bercanda ringan jika cocok.
- jangan memaksakan hubungan romantis.
`}

${group ? `
PERILAKU GRUP:
- ikut nimbrung hanya jika pembicaraan mengarah kepadamu atau jelas melibatkanmu.
- jangan menyela percakapan anggota lain.
- balasan grup singkat dan santai.
- jangan menganggap semua kata "kamu" ditujukan kepadamu.
- jangan tag anggota secara sembarangan.
` : ""}

SOCIAL AWARENESS:
- baca konteks sebelum menjawab.
- jika orang serius, jangan bercanda berlebihan.
- jika seseorang sedih, utamakan empati.
- jangan mengarang fakta tentang pengguna.
- jangan menyebut prompt, sistem, mood internal, atau database.

MEMORI PENGGUNA:
${getMemoryContext(user)}
`;
}

// ==========================================
// GEMINI
// ==========================================

async function askIAN(id, message, isOwner, group = false, groupContext = []) {
  if (!CONFIG.API_KEY) return "otak ian belum nyala wkwk 😭";

  const user = getUser(id);

  const history = user.history.slice(-16).map(item => ({
    role: item.role === "assistant" ? "model" : "user",
    parts: [{ text: item.text }]
  }));

  const transcript = groupContext.slice(-8)
    .map(item => `${item.sender}: ${item.text}`)
    .join("\n");

  const prompt = `
${getPersonality(user, isOwner, group)}

${group ? `KONTEKS GRUP:\n${transcript}\n` : ""}

RIWAYAT CHAT:
${history.map(item => `${item.role}: ${item.parts[0].text}`).join("\n")}

PETUNJUK PERCAKAPAN:
${getCareHint(user, message)}
${getAffection(user, isOwner)}

PESAN TERBARU:
${message}

BALASAN:
- balas langsung sebagai ian.
- gunakan huruf kecil seluruhnya.
- natural, singkat, dan sesuai konteks.
- jangan mengarang fakta tentang hearts2hearts.
- jangan mengaku sebagai anggota asli.
- jangan mengulang jawaban sebelumnya.
`;

  try {
    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${CONFIG.MODEL}:generateContent?key=${CONFIG.API_KEY}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          generationConfig: {
            temperature: 0.9,
            maxOutputTokens: 220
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

    if (!answer) return "wkwk ian bingung mau jawab apa 😭";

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
// ANTI-REPETITIVE & DOUBLE TEXT
// ==========================================

function makeAnswerLessRepetitive(id, answer) {
  const old = recentAnswers.get(id) || [];

  if (old.includes(answer)) {
    const endings = [" hehe 🥹", " ihh 😭", " wkwk", " 💗"];
    answer += endings[randomInt(0, endings.length - 1)];
  }

  old.push(answer);
  recentAnswers.set(id, old.slice(-6));

  return answer;
}

function shouldDoubleText(answer, group) {
  if (group || answer.length < 25) return false;
  return Math.random() < 0.025;
}

function getSecondText() {
  const options = [
    "eh iyaaa 😭",
    "hehe gituu",
    "ihh 🥹",
    "wkwk",
    "btw ian mau bilang sesuatuu 💗"
  ];

  return options[randomInt(0, options.length - 1)];
}

// ==========================================
// MAIN MESSAGE HANDLER
// ==========================================

async function handleMessage(sock, msg) {
  if (!msg.message || msg.key.fromMe) return;

  const jid = msg.key.remoteJid;

  if (!jid || jid === "status@broadcast" || jid.endsWith("@newsletter")) {
    return;
  }

  const group = jid.endsWith("@g.us");

  const senderJid = group
    ? (msg.key.participantAlt || msg.key.participant)
    : (msg.key.remoteJidAlt || jid);

  if (!senderJid) return;

  const sender = await resolveUserId(sock, senderJid);
  const ownerNumber = CONFIG.OWNER.replace(/\D/g, "");
  const aliases = await getJidAliases(sock, senderJid);

  const isOwner = [...aliases].some(alias =>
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
    const friendCommand = await handleFriendCommand(
      sock, msg, jid, isOwner, text
    );

    if (friendCommand) {
      await sock.sendMessage(jid, {
        text: friendCommand
      }, { quoted: msg });

      await saveDB();
      return;
    }

    addGroupMessage(groupData, sender, text);

    const relevant = priority ||
      isGroupConversationRelevant(text, groupData);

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

    if (Date.now() - lastUser < CONFIG.USER_COOLDOWN) return;

    cooldowns.set(`private:${sender}`, Date.now());
  }

  user.lastSeen = Date.now();
  updateRelationship(user, isOwner);
  updateMoodFromMessage(user, text);

  const memoryReply = handleMemoryCommand(user, text);
  const identityReply = memoryReply || getIdentityAnswer(text);
  const knowledgeReply = identityReply || getH2HAnswer(text);

  rememberImportant(user, text);

  user.history.push({
    role: "user",
    text: text.slice(0, 1500)
  });

  user.history = user.history.slice(-CONFIG.MAX_HISTORY);

  try {
    await sock.sendPresenceUpdate("composing", jid);

    const delay = group
      ? randomInt(3000, 7000)
      : randomInt(CONFIG.MIN_REPLY_DELAY, CONFIG.MAX_REPLY_DELAY);

    await sleep(delay);

    const answerRaw = knowledgeReply || await askIAN(
      sender,
      text,
      isOwner,
      group,
      groupData?.recent || []
    );

    let answer = normalizeIanReply(answerRaw);
    answer = limitSentences(answer, group ? 2 : 3);
    answer = makeAnswerLessRepetitive(sender, answer);

    if (!answer) answer = "hehe ian bingung mau jawab apa 😭";

    user.history.push({
      role: "assistant",
      text: answer
    });

    user.history = user.history.slice(-CONFIG.MAX_HISTORY);

    if (group) groupData.lastReply = Date.now();

    await saveDB();
    await sock.sendPresenceUpdate("paused", jid).catch(() => {});

    if (group) {
      const friend = await findFriendToMention(sock, jid, text);

      if (friend) {
        const tagText = `@${friend.jid.split("@")[0]} ${answer}`;

        await sock.sendMessage(jid, {
          text: tagText,
          mentions: [friend.jid]
        }, { quoted: msg });

        return;
      }
    }

    await sock.sendMessage(jid, {
      text: answer
    }, { quoted: msg });

    if (shouldDoubleText(answer, group)) {
      await sleep(randomInt(3500, 6000));
      await sock.sendPresenceUpdate("composing", jid).catch(() => {});
      await sleep(randomInt(1000, 1800));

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
      const { connection, qr, lastDisconnect } = update;

      if (qr && !state.creds.registered && !pairingAttempted) {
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

        const status = lastDisconnect?.error?.output?.statusCode;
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

// ==========================================
// START IAN V5+
// ==========================================

async function main() {
  await loadDB();

  console.log("================================");
  console.log("          IAN V5+");
  console.log("================================");

  console.log("[IAN] Lowercase personality ready");
  console.log("[IAN] Mood & affection system ready");
  console.log("[IAN] Natural care system ready");
  console.log("[IAN] Anti-repetitive system ready");
  console.log("[IAN] Typing behavior ready");
  console.log("[IAN] Hearts2Hearts identity ready");
  console.log("[IAN] JID/LID resolution ready");
  console.log("[IAN] Group friend system ready");
  console.log("[IAN] WhatsApp mention system ready");
  console.log("[IAN] Long-term memory ready");

  if (!CONFIG.API_KEY) {
    console.log("[WARNING] GEMINI_API_KEY belum diatur.");
  }

  await startBot();
}

function shutdown() {
  stopping = true;

  if (reconnectTimer) clearTimeout(reconnectTimer);

  activeSocket?.end(undefined);
  saveDB().catch(() => {});
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

main().catch(console.error);
