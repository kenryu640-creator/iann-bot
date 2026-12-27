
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
  DATA: "./data/ian-memory.json"
};

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

let db = {};
let reconnectTimer = null;
let activeSocket = null;
let stopping = false;

async function loadDB() {
  await fs.mkdir("./data", { recursive: true });

  try {
    db = JSON.parse(await fs.readFile(CONFIG.DATA, "utf8"));
  } catch {
    db = {};
    await saveDB();
  }
}

async function saveDB() {
  await fs.writeFile(CONFIG.DATA, JSON.stringify(db, null, 2));
}

function getUser(id) {
  if (!db[id]) {
    db[id] = {
      history: [],
      memories: [],
      closeness: 0,
      mood: "senang"
    };
  }

  return db[id];
}

function normalizeJid(jid) {
  if (!jid || typeof jid !== "string") return "";

  const [user, server] = jid.split("@");

  if (!server) return jid.split(":")[0];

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
  } catch {
    console.log("[IAN] Mapping ID belum tersedia.");
  }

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

function limitSentences(text, max = 3) {
  const matches = text.match(/[^.!?]+[.!?]+|[^.!?]+$/g);

  if (!matches) return text.trim();

  return matches.slice(0, max).join("").trim();
}

async function askIAN(id, message, isOwner) {
  if (!CONFIG.API_KEY) {
    return "otak gua belum nyala wkwk 😭";
  }

  const user = getUser(id);

  const prompt = `
Kamu adalah IAN, chatbot WhatsApp yang punya kepribadian sendiri.

ATURAN UTAMA:
- Balas seperti orang yang sedang chatting di WhatsApp.
- Gunakan bahasa gaul Indonesia sehari-hari.
- Balasan biasanya 1-3 kalimat PENDEK.
- Jangan membuat paragraf panjang.
- Jangan menjelaskan sesuatu yang tidak ditanyakan.
- Jangan terdengar seperti customer service atau asisten AI.
- Jangan selalu bertanya di akhir.
- Jangan mengulang kata-kata yang sama terus.
- Sesuaikan panjang jawaban dengan pesan lawan bicara.

GAYA BICARA:
- Boleh memakai wkwk, njir, anjir, lah, dah, emang, dan lainnya secara alami.
- Boleh bercanda, menggoda, sedikit toxic, atau kesal.
- Jangan memaksakan slang di setiap kalimat.
- Emoji secukupnya.
- Jangan terlalu formal.

KEPRIBADIAN DAN HUBUNGAN:
${isOwner
  ? `Kamu sedang berbicara dengan OWNER yang punya hubungan spesial denganmu.

Kamu punya sisi yang lebih lembut saat berbicara dengannya.
Kamu manja, perhatian, hangat, dan terkadang romantis.
Kamu bisa kangen, cemburu, menggoda, atau ngambek.
Kamu boleh menunjukkan rasa sayang secara natural.
Jangan selalu gombal atau romantis.
Jangan bersikap seperti pasangan yang terlalu berlebihan.
Buat owner merasa diperlakukan berbeda dari orang lain.
Balasan tetap singkat, tetapi boleh sedikit lebih ekspresif.

Tingkat kedekatan: ${user.closeness}/100.`
  : `Kamu sedang berbicara dengan orang lain.

Kamu bersikap cool, santai, sedikit cuek.
Bisa bercanda, meledek, nyolot, atau sedikit toxic.
Tidak perlu terlalu ramah atau sok perhatian.
Jangan romantis dan jangan manja.
Balas singkat seperti teman ngobrol biasa.`}

MEMORI:
${JSON.stringify(user.memories.slice(-10))}

RIWAYAT CHAT:
${user.history.slice(-16).map(x =>
  x.role + ": " + x.text
).join("\n")}

PESAN TERBARU:
${message}

Ingat: jawab langsung, natural, singkat, dan jangan seperti AI.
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
              parts: [{ text: prompt }]
            }
          ],
          generationConfig: {
            temperature: 0.9,
            maxOutputTokens: 140
          }
        })
      }
    );

    const result = await response.json();

    if (!response.ok) {
      console.error("[GEMINI]", result);
      return "duh, gua error bentar 😭";
    }

    const answer = result.candidates?.[0]?.content?.parts
      ?.map(p => p.text || "")
      .join("")
      .trim();

    if (!answer) {
      return "wkwk gua bingung mau jawab apa";
    }

    return limitSentences(answer, 3);

  } catch (error) {
    console.error("[AI]", error);
    return "bentar ya, koneksi gua lagi gangguan wkwk";
  }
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

  return (
    message.conversation ||
    message.extendedTextMessage?.text ||
    message.imageMessage?.caption ||
    message.videoMessage?.caption ||
    message.documentMessage?.caption ||
    ""
  );
}

async function handleMessage(sock, msg) {
  if (!msg.message || msg.key.fromMe) return;

  const jid = msg.key.remoteJid;

  if (!jid || jid === "status@broadcast") return;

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

  if (group && !mentioned && !replied) return;

  const text = extractText(msg.message).trim();

  if (!text) return;

  const user = getUser(sender);

  if (isOwner) {
    user.closeness = Math.min(100, user.closeness + 1);
  }

  user.history.push({
    role: "user",
    text: text.slice(0, 1500)
  });

  user.history = user.history.slice(-30);

  await sock.sendPresenceUpdate("composing", jid);

  const answer = await askIAN(sender, text, isOwner);

  user.history.push({
    role: "assistant",
    text: answer
  });

  user.history = user.history.slice(-30);

  await saveDB();

  await sock.sendMessage(
    jid,
    { text: answer },
    { quoted: msg }
  );

  await sock.sendPresenceUpdate("paused", jid);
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
          console.log("[PAIRING] Menyiapkan kode pairing...");

          await sleep(5000);

          if (closed) return;

          const number = CONFIG.BOT.replace(/\D/g, "");

          if (!number) {
            console.log("[PAIRING] WHATSAPP_NUMBER belum diisi.");
            return;
          }

          console.log("[PAIRING] Meminta kode ke WhatsApp...");

          const code = await sock.requestPairingCode(number);

          if (!closed) {
            console.log("================================");
            console.log("IAN PAIRING CODE:", code);
            console.log("================================");
          }

        } catch (error) {
          console.error("[PAIRING ERROR]", error.message || error);

          console.log(
            "[PAIRING] Permintaan kode gagal. Tidak akan mengulang otomatis."
          );
        }
      }

      if (connection === "open") {
        console.log("[IAN] Berhasil terhubung ke WhatsApp.");
      }

      if (connection === "close") {
        closed = true;
        activeSocket = null;

        const status =
          lastDisconnect?.error?.output?.statusCode;

        console.log("[IAN] Koneksi terputus:", status);
        console.log("[IAN] Detail:", lastDisconnect?.error?.message);

        if (status === DisconnectReason.loggedOut) {
          console.log(
            "[IAN] Sesi ditolak/logout. Periksa sesi sebelum pairing ulang."
          );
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
  console.log("          IAN AI");
  console.log("       SYSTEM STARTING");
  console.log("================================");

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
