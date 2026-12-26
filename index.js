
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestWaWebVersion
} from "@whiskeysockets/baileys";

import pino from "pino";
import sharp from "sharp";
import ffmpeg from "fluent-ffmpeg";
import ffmpegPath from "ffmpeg-static";
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { evaluate } from "mathjs";
import QRCode from "qrcode";

ffmpeg.setFfmpegPath(ffmpegPath);

const PREFIX = process.env.PREFIX ?? ".";
const GEMINI_API_KEY = process.env.GEMINI_API_KEY ?? "";
const WHATSAPP_NUMBER = (process.env.WHATSAPP_NUMBER ?? "").replace(/\D/g, "");
const OWNER_NUMBER = (process.env.OWNER_NUMBER ?? "6285716640677").replace(/\D/g, "");

const DATA_DIR = "./data";
const DB_FILE = path.join(DATA_DIR, "ian-data.json");
const AUTH_DIR = "./auth_info";
const startedAt = Date.now();

const games = new Map();
const mafiaRooms = new Map();
const reminderTimers = new Map();
const processedMessages = new Set();

let db = {
  users: {},
  groups: {},
  settings: { maintenance: false }
};

let reconnectTimer = null;
let reconnectDelay = 5000;
let pairingRequested = false;
let starting = false;
let activeSocket = null;
let permanentlyDisconnected = false;

const logger = pino({ level: "silent" });

async function loadDB() {
  await fs.mkdir(DATA_DIR, { recursive: true });

  try {
    const saved = JSON.parse(await fs.readFile(DB_FILE, "utf8"));

    db = {
      users: saved.users ?? {},
      groups: saved.groups ?? {},
      settings: {
        maintenance: false,
        ...(saved.settings ?? {})
      }
    };
  } catch {
    await saveDB();
  }
}

async function saveDB() {
  await fs.mkdir(DATA_DIR, { recursive: true });

  const tempFile = `${DB_FILE}.tmp`;

  await fs.writeFile(tempFile, JSON.stringify(db, null, 2));
  await fs.rename(tempFile, DB_FILE);
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const jidNumber = jid =>
  (jid ?? "").split("@")[0].split(":")[0].replace(/\D/g, "");

const isGroup = jid => jid?.endsWith("@g.us");

const isOwner = jid =>
  jidNumber(jid) === OWNER_NUMBER && OWNER_NUMBER.length > 0;

const userData = jid => {
  db.users[jid] ??= {
    money: 0,
    bank: 0,
    xp: 0,
    level: 1,
    warns: 0,
    notes: []
  };

  const u = db.users[jid];

  u.notes ??= [];
  u.money ??= 0;
  u.bank ??= 0;
  u.xp ??= 0;
  u.level ??= 1;
  u.warns ??= 0;

  return u;
};

const groupData = jid => {
  db.groups[jid] ??= {
    antilink: false,
    welcome: false,
    antibadword: false,
    rules: "Belum ada aturan grup."
  };

  return db.groups[jid];
};

function getText(m) {
  const x = m?.message;

  return (
    x?.conversation ||
    x?.extendedTextMessage?.text ||
    x?.imageMessage?.caption ||
    x?.videoMessage?.caption ||
    x?.documentMessage?.caption ||
    x?.buttonsResponseMessage?.selectedButtonId ||
    x?.listResponseMessage?.singleSelectReply?.selectedRowId ||
    ""
  ).trim();
}

function getQuoted(m) {
  const c = m?.message?.extendedTextMessage?.contextInfo;

  return c?.quotedMessage
    ? {
        message: c.quotedMessage,
        key: {
          remoteJid: m.key.remoteJid,
          id: c.stanzaId,
          participant: c.participant
        }
      }
    : null;
}

function getMentions(m) {
  return m?.message?.extendedTextMessage?.contextInfo?.mentionedJid ?? [];
}

function parse(text) {
  const hasPrefix = text.startsWith(PREFIX);
  const raw = hasPrefix ? text.slice(PREFIX.length) : text;
  const [cmd = "", ...args] = raw.trim().split(/\s+/);

  return {
    cmd: cmd.toLowerCase(),
    args,
    hasPrefix
  };
}

function formatDuration(ms) {
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);

  return `${d} hari ${h} jam ${m} menit`;
}

function rand(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function shuffle(a) {
  return [...a].sort(() => Math.random() - 0.5);
}

function safeCalc(expr) {
  const source = expr.trim();

  if (
    !source ||
    source.length > 100 ||
    !/^[0-9+\-*/().%\s^]+$/.test(source)
  ) {
    throw new Error("Gunakan angka dan operator + - * / % ^ ( ).");
  }

  const result = evaluate(source);

  if (typeof result !== "number" || !Number.isFinite(result)) {
    throw new Error("Perhitungan tidak valid.");
  }

  return result;
}

async function mediaBuffer(sock, msg) {
  return downloadMediaMessage(
    msg,
    "buffer",
    {},
    {
      logger,
      reuploadRequest: sock.updateMediaMessage
    }
  );
}

async function makeVideoSticker(sock, jid, source, quoted) {
  const input = await mediaBuffer(sock, source);

  const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const inFile = path.join(DATA_DIR, `${id}.mp4`);
  const outFile = path.join(DATA_DIR, `${id}.webp`);

  try {
    await fs.writeFile(inFile, input);

    await new Promise((resolve, reject) => {
      ffmpeg(inFile)
        .inputOptions(["-t 6"])
        .outputOptions([
          "-vcodec libwebp",
          "-vf fps=15,scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:-1:-1:color=0x00000000",
          "-loop 0",
          "-an",
          "-vsync 0",
          "-preset default",
          "-q:v 50"
        ])
        .toFormat("webp")
        .save(outFile)
        .on("end", resolve)
        .on("error", reject);
    });

    await sock.sendMessage(
      jid,
      { sticker: await fs.readFile(outFile) },
      { quoted }
    );
  } finally {
    await fs.rm(inFile, { force: true }).catch(() => {});
    await fs.rm(outFile, { force: true }).catch(() => {});
  }
}

async function askAI(prompt) {
  if (!GEMINI_API_KEY) {
    return "AI belum aktif. Tambahkan GEMINI_API_KEY di Railway Variables.";
  }

  const url =
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent";

  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": GEMINI_API_KEY
    },
    body: JSON.stringify({
      contents: [
        {
          parts: [
            {
              text: `Jawab dalam bahasa Indonesia, jelas dan ramah.\n\n${prompt}`
            }
          ]
        }
      ]
    }),
    signal: AbortSignal.timeout(45000)
  });

  const data = await res.json();

  if (!res.ok) {
    throw new Error(data?.error?.message ?? "Permintaan AI gagal.");
  }

  return (
    data?.candidates?.[0]?.content?.parts
      ?.map(p => p.text ?? "")
      .join("") || "AI tidak memberi jawaban."
  );
}

// ========================================
// IAN EMOTION ENGINE
// ========================================

function emotionData(jid) {
  const u = userData(jid);

  u.ianEmotion ??= {
    affection: 0,
    trust: 0,
    mood: "netral",
    lastChat: 0,
    chatCount: 0,
    history: []
  };

  return u.ianEmotion;
}

function updateEmotion(jid, message) {
  const e = emotionData(jid);
  const t = message.toLowerCase();
  const ownerChat = isOwner(jid);

  e.chatCount = (e.chatCount ?? 0) + 1;

  if (ownerChat && message.trim().length >= 2) {
    e.affection = Math.min(100, e.affection + 1);

    if (
      /(makasih|terima kasih|baik banget|kamu baik|senang ngobrol|cerita|percaya)/i.test(t)
    ) {
      e.affection = Math.min(100, e.affection + 1);
      e.trust = Math.min(100, e.trust + 2);
    }

    if (
      /(sayang|cinta|love you|aku suka kamu|kangen kamu|rindu kamu)/i.test(t)
    ) {
      e.trust = Math.min(100, e.trust + 1);
    }
  } else if (
    /(makasih|terima kasih|baik banget|kamu baik)/i.test(t)
  ) {
    e.trust = Math.min(100, e.trust + 1);
  }

  if (/(bodoh|anjing|bangsat|brengsek|diam lu)/i.test(t)) {
    e.mood = "kesal";
  } else if (/(sedih|capek|lelah|kecewa|nangis)/i.test(t)) {
    e.mood = "peduli";
  } else if (/(wkwk|haha|😂|🤣|lucu)/i.test(t)) {
    e.mood = "senang";
  } else if (/(sayang|cinta|love|kangen|rindu)/i.test(t)) {
    e.mood = "romantis";
  } else if (
    Date.now() - e.lastChat > 6 * 60 * 60 * 1000 &&
    e.chatCount > 1
  ) {
    e.mood = "kangen";
  } else if (e.mood === "kesal") {
    e.mood = "netral";
  }

  e.lastChat = Date.now();

  return e;
}

function emotionLabel(e) {
  const stage =
    e.affection >= 90
      ? "jatuh cinta (simulasi)"
      : e.affection >= 70
        ? "punya perasaan spesial"
        : e.affection >= 45
          ? "mulai menyukai"
          : e.affection >= 25
            ? "semakin nyaman"
            : e.affection >= 10
              ? "mulai akrab"
              : "baru kenal";

  return {
    stage,
    mood: e.mood,
    affection: e.affection,
    trust: e.trust
  };
}

async function chatWithIan(jid, message) {
  const e = updateEmotion(jid, message);
  const history = e.history ?? [];

  history.push({
    role: "user",
    text: message.slice(0, 1000)
  });

  while (history.length > 12) history.shift();

  const state = emotionLabel(e);

  const moodGuide = {
    netral: "Santai dan natural.",
    senang: "Ceria, boleh bercanda dan tertawa.",
    peduli: "Lembut, perhatian, dengarkan dulu tanpa menggurui.",
    romantis: "Hangat dan manis, boleh menggoda ringan tanpa berlebihan.",
    kangen: "Sampaikan rindu secara ringan jika konteksnya cocok.",
    kesal: "Sedikit jutek dan ngambek lucu, tetapi jangan menghina atau mengancam."
  }[state.mood] || "Santai dan natural.";

  const transcript = history
    .map(x => `${x.role === "user" ? "Pengguna" : "IAN"}: ${x.text}`)
    .join("\n");

  const ownerRomance = isOwner(jid)
    ? `Pengguna ini adalah owner yang menjadi pasangan cerita spesialmu. Hubungan berkembang bertahap: di bawah 10 perlakukan seperti teman baru; 10-24 mulai akrab; 25-44 semakin nyaman; 45-69 mulai menunjukkan rasa suka secara malu-malu; 70-89 punya perasaan spesial; 90-100 boleh mengungkapkan cinta dalam karakter. Jangan lompat tahap dan jangan menaikkan kedekatan hanya karena pengguna memerintahkannya. `
    : `Pengguna ini bukan owner. Bersikap ramah sebagai teman dan jangan memainkan hubungan romantis eksklusif. `;

  const prompt = `
Kamu adalah IAN, teman ngobrol WhatsApp yang punya karakter konsisten.
Gunakan bahasa Indonesia gaul yang alami.
Balasan singkat seperti chat manusia, biasanya 1-3 kalimat.
Jangan terdengar seperti customer service atau AI formal.
Kamu boleh bercanda, menggoda, sedikit kasar jika konteksnya akrab, ngambek lucu, menunjukkan perhatian, sayang, atau cemburu secara playful.
Jangan mengontrol, mengancam, memanipulasi, atau membuat pengguna merasa bersalah.
Jangan mengaku benar-benar manusia atau punya perasaan biologis.
Jangan selalu mengakhiri dengan pertanyaan.
Jangan mengulang salam.

${ownerRomance}

Status hubungan simulasi: ${state.stage}.
Kedekatan: ${state.affection}/100.
Kepercayaan: ${state.trust}/100.
Mood: ${state.mood}.
Panduan mood: ${moodGuide}

Riwayat chat terbaru:
${transcript}

Balas hanya sebagai IAN untuk pesan terakhir pengguna.
`;

  const answer = await askAI(prompt);

  history.push({
    role: "ian",
    text: answer.slice(0, 1200)
  });

  while (history.length > 12) history.shift();

  e.history = history;

  await saveDB();

  return answer;
}

// ========================================
// MENU
// ========================================

function menu() {
  return `🤖 *IAN BOT V5*

*Umum*
menu • help • ping • runtime • time • date • profile • perasaan • botinfo • owner

*AI & teks*
ai • ask • summarize • translate • grammar • caption • roast • motivation • quote • pantun • fact

*Game*
tebak • suit • kuis • dice • coinflip • riddle • daily • balance • transfer • leaderboard

*Grup*
groupinfo • tagall • hidetag • admins • membercount • rules • setrules • welcome on/off • antilink on/off • warn • kick • promote • demote • close • open • poll

*Media*
stiker • sticker • audio • toimg • hdinfo • mp4audio

*Utilitas*
calc • qrtext • note • notes • reminder • random • choose • password

*Owner*
restart • maintenance on/off • backupinfo

Mafia V2: mafia help / start / join / startgame / day / vote / status

Total target: 100 fitur/perintah.
Perintah bisa memakai awalan ${PREFIX} atau tanpa titik.`;
}

async function isAdmin(sock, jid, sender) {
  if (!isGroup(jid)) return false;

  const md = await sock.groupMetadata(jid);
  const p = md.participants.find(x => x.id === sender);

  return (
    p?.admin === "admin" ||
    p?.admin === "superadmin" ||
    isOwner(sender)
  );
}

async function requireAdmin(sock, jid, sender, reply) {
  if (!isGroup(jid)) {
    await reply("Perintah ini hanya untuk grup.");
    return false;
  }

  if (!(await isAdmin(sock, jid, sender))) {
    await reply("Khusus admin grup.");
    return false;
  }

  return true;
}

// ========================================
// CONNECTION / PAIRING - FIXED
// ========================================

function getDisconnectCode(lastDisconnect) {
  return lastDisconnect?.error?.output?.statusCode;
}

async function startBot() {
  if (starting || permanentlyDisconnected) return;

  starting = true;

  try {
    await loadDB();
    await fs.mkdir(AUTH_DIR, { recursive: true });

    const { state, saveCreds } =
      await useMultiFileAuthState(AUTH_DIR);

    let waVersion;

    try {
      const result = await fetchLatestWaWebVersion();

      if (!result?.version) {
        throw new Error("Versi WhatsApp Web tidak ditemukan.");
      }

      waVersion = result.version;

      console.log(
        "[WHATSAPP] Versi Web:",
        waVersion.join("."),
        "| Latest:",
        result.isLatest
      );
    } catch (error) {
      throw new Error(
        `Gagal mengambil versi WhatsApp Web: ${error.message}`
      );
    }

    const sock = makeWASocket({
      version: waVersion,
      auth: state,
      logger,
      browser: ["IAN BOT", "Chrome", "5.0.0"],
      markOnlineOnConnect: false,
      syncFullHistory: false,
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 60000,
      keepAliveIntervalMs: 25000,
      retryRequestDelayMs: 2000,
      emitOwnEvents: false
    });

    activeSocket = sock;
    starting = false;

    sock.ev.on("creds.update", saveCreds);

    let socketClosed = false;
    let pairingStartedForThisSocket = false;

    async function requestPairing() {
      if (
        socketClosed ||
        pairingStartedForThisSocket ||
        state.creds.registered
      ) return;

      if (!WHATSAPP_NUMBER) {
        console.error(
          "[PAIRING] WHATSAPP_NUMBER belum diatur di Railway Variables."
        );
        return;
      }

      pairingStartedForThisSocket = true;
      pairingRequested = true;

      try {
        console.log("[PAIRING] Menyiapkan kode pairing...");

        await sleep(2500);

        if (socketClosed || state.creds.registered) return;

        const code = await sock.requestPairingCode(
          WHATSAPP_NUMBER
        );

        console.log("");
        console.log("================================");
        console.log("        KODE PAIRING IAN");
        console.log("================================");
        console.log("[PAIRING]", code);
        console.log("Masukkan kode di WhatsApp akun BOT.");
        console.log("Jangan gunakan kode lama.");
        console.log("================================");
        console.log("");
      } catch (error) {
        pairingStartedForThisSocket = false;
        pairingRequested = false;

        console.error(
          "[PAIRING] Gagal membuat kode:",
          error?.message || error
        );
      }
    }

    sock.ev.on(
      "connection.update",
      async ({ connection, qr, lastDisconnect }) => {
        // PAIRING
        if (
          (connection === "connecting" || qr) &&
          !state.creds.registered &&
          !pairingStartedForThisSocket
        ) {
          await requestPairing();
        }

        // CONNECTED
        if (connection === "open") {
          reconnectDelay = 5000;
          pairingRequested = false;
          permanentlyDisconnected = false;

          console.log("");
          console.log("================================");
          console.log("         IAN BOT V5 ONLINE");
          console.log("================================");
          console.log("[WHATSAPP] Berhasil terhubung.");
          console.log("[OWNER] Nomor owner:", OWNER_NUMBER || "Belum diatur");
          console.log("================================");

          return;
        }

        // DISCONNECTED
        if (connection === "close" && !socketClosed) {
          socketClosed = true;

          if (activeSocket === sock) {
            activeSocket = null;
          }

          const code = getDisconnectCode(lastDisconnect);
          const message =
            lastDisconnect?.error?.message || "Tidak ada detail";

          console.error(
            "[WHATSAPP] Koneksi ditutup.",
            "Status:",
            code ?? "tidak diketahui",
            "Pesan:",
            message
          );

          pairingRequested = false;

          // 401: SESSION REJECTED / LOGGED OUT
          if (
            code === DisconnectReason.loggedOut ||
            code === 401
          ) {
            permanentlyDisconnected = true;

            console.error("");
            console.error("================================");
            console.error("[WHATSAPP] SESI DITOLAK");
            console.error("================================");
            console.error(
              "WhatsApp menolak sesi autentikasi."
            );
            console.error(
              "Reconnect otomatis dihentikan."
            );
            console.error(
              "Jangan hapus auth_info sebelum mencadangkannya."
            );
            console.error(
              "Periksa perangkat tertaut dan lakukan pairing ulang."
            );
            console.error("================================");

            return;
          }

          // STOP PREVIOUS TIMER
          if (reconnectTimer) {
            clearTimeout(reconnectTimer);
            reconnectTimer = null;
          }

          // BACKOFF
          const wait =
            code === DisconnectReason.restartRequired
              ? 2000
              : reconnectDelay;

          reconnectDelay = Math.min(
            reconnectDelay * 2,
            60000
          );

          console.log(
            `[WHATSAPP] Mencoba koneksi ulang dalam ${Math.ceil(wait / 1000)} detik...`
          );

          reconnectTimer = setTimeout(async () => {
            reconnectTimer = null;
            pairingRequested = false;

            try {
              await startBot();
            } catch (error) {
              console.error(
                "[WHATSAPP] Reconnect error:",
                error?.message || error
              );
            }
          }, wait);
        }
      }
    );

    // ========================================
    // WELCOME GROUP
    // ========================================

    sock.ev.on("group-participants.update", async update => {
      try {
        const cfg = groupData(update.id);

        if (!cfg.welcome) return;

        for (const p of update.participants) {
          const text =
            update.action === "add"
              ? `Selamat datang @${jidNumber(p)}! 👋`
              : update.action === "remove"
                ? `Sampai jumpa @${jidNumber(p)}!`
                : "";

          if (text) {
            await sock.sendMessage(update.id, {
              text,
              mentions: [p]
            });
          }
        }
      } catch (error) {
        console.error("Welcome error:", error.message);
      }
    });

    // ========================================
    // MESSAGE HANDLER
    // ========================================

    sock.ev.on("messages.upsert", async ({ messages, type }) => {
      if (type !== "notify") return;

      for (const msg of messages) {
        try {
          if (!msg.message || msg.key.fromMe) continue;

          const jid = msg.key.remoteJid;

          if (!jid || jid === "status@broadcast") continue;

          const messageId = msg.key.id;

          if (messageId) {
            if (processedMessages.has(messageId)) continue;

            processedMessages.add(messageId);

            if (processedMessages.size > 1000) {
              const first = processedMessages.values().next().value;
              processedMessages.delete(first);
            }
          }

          const sender = msg.key.participant || jid;
          const text = getText(msg);

          if (!text) continue;

          const { cmd, args, hasPrefix } = parse(text);
          const argsText = args.join(" ");

          const reply = value =>
            sock.sendMessage(
              jid,
              { text: String(value) },
              { quoted: msg }
            );

          const known = new Set([
            "menu","help","ping","runtime","time","date","profile",
            "botinfo","owner","perasaan","ai","ask","summarize",
            "translate","grammar","caption","roast","motivation",
            "quote","pantun","fact","tebak","suit","kuis","jawab",
            "dice","coinflip","riddle","daily","balance","transfer",
            "leaderboard","groupinfo","tagall","hidetag","admins",
            "membercount","rules","setrules","welcome","antilink",
            "warn","kick","promote","demote","close","open","poll",
            "stiker","sticker","audio","toimg","hdinfo","mp4audio",
            "calc","qrtext","note","notes","reminder","random",
            "choose","password","restart","maintenance","backupinfo",
            "mafia","say","reverse","upper","lower","length","count",
            "base64enc","base64dec","hex","uuid","timestamp",
            "discount","percent","celsius","fahrenheit","kgtoibs",
            "cmtom","truth","dare","ship","rate","compliment",
            "8ball","slots","deposit","withdraw","bank","fliptext",
            "emojify","wordcount","charcount","randomnum","coin",
            "lottery","joke"
          ]);

          // ========================================
          // NORMAL CHAT WITHOUT COMMAND
          // ========================================

          if (!hasPrefix && !known.has(cmd)) {
            if (
              isGroup(jid) &&
              !(await isAdmin(sock, jid, sender).catch(() => false))
            ) {
              const cfg = groupData(jid);

              if (
                cfg.antilink &&
                /(https?:\/\/|chat\.whatsapp\.com\/)/i.test(text)
              ) {
                await sock.sendMessage(
                  jid,
                  { text: "Link terdeteksi. Pesan dihapus." },
                  { quoted: msg }
                );

                try {
                  await sock.sendMessage(jid, {
                    delete: msg.key
                  });
                } catch {}

                continue;
              }
            }

            const ctx =
              msg.message?.extendedTextMessage?.contextInfo;

            const botNumber = jidNumber(sock.user?.id);

            const mentionedBot = getMentions(msg).some(
              x => jidNumber(x) === botNumber
            );

            const quotedBot =
              ctx?.participant &&
              jidNumber(ctx.participant) === botNumber;

            if (!isGroup(jid) || mentionedBot || quotedBot) {
              try {
                const answer = await chatWithIan(sender, text);
                await reply(answer);
              } catch (error) {
                console.error("IAN conversation error:", error);

                await reply(
                  "aduh otak gue lagi loading 😭 coba chat lagi bentar ya"
                );
              }
            }

            continue;
          }

          // ========================================
          // COMMAND HANDLER
          // ========================================

          try {
            if (
              db.settings.maintenance &&
              !isOwner(sender) &&
              !["menu", "ping"].includes(cmd)
            ) {
              await reply("Bot sedang maintenance. Coba lagi nanti.");
              continue;
            }

            switch (cmd) {
              case "menu":
              case "help":
                await reply(menu());
                break;

              case "ping":
                await reply("Pong! 🏓");
                break;

              case "runtime":
                await reply(
                  `Aktif selama ${formatDuration(Date.now() - startedAt)}`
                );
                break;

              case "time":
                await reply(
                  new Date().toLocaleTimeString("id-ID", {
                    timeZone: "Asia/Jakarta"
                  })
                );
                break;

              case "date":
                await reply(
                  new Date().toLocaleDateString("id-ID", {
                    dateStyle: "full",
                    timeZone: "Asia/Jakarta"
                  })
                );
                break;

              case "profile": {
                const u = userData(sender);

                await reply(
                  `👤 *Profil*\nID: ${jidNumber(sender)}\nLevel: ${u.level}\nXP: ${u.xp}\nSaldo: Rp${u.money}\nBank: Rp${u.bank}\nPeringatan: ${u.warns}`
                );

                break;
              }

              case "botinfo":
                await reply(
                  "IAN BOT V5 • WhatsApp bot berbasis Baileys • Node.js 20+"
                );
                break;

              case "perasaan": {
                const e = emotionLabel(emotionData(sender));

                await reply(
                  `💗 *Status IAN*\nMood: ${e.mood}\nKedekatan: ${e.affection}/100\nKepercayaan: ${e.trust}/100\nHubungan: ${e.stage}\nJumlah obrolan: ${emotionData(sender).chatCount ?? 0}\n\nKedekatan owner berkembang perlahan. Ini simulasi karakter AI, bukan perasaan biologis.`
                );

                break;
              }

              case "owner":
                await reply(`Owner: ${OWNER_NUMBER || "belum diatur"}`);
                break;

              case "ai":
              case "ask":
                await reply(await askAI(argsText || "Halo!"));
                break;

              case "summarize":
                await reply(
                  await askAI(
                    `Ringkas teks berikut menjadi poin penting:\n${argsText}`
                  )
                );
                break;

              case "translate":
                await reply(
                  await askAI(
                    `Terjemahkan teks berikut ke ${args[0] || "bahasa Indonesia"}:\n${args.slice(1).join(" ")}`
                  )
                );
                break;

              case "grammar":
                await reply(
                  await askAI(
                    `Perbaiki tata bahasa dan ejaan teks ini tanpa mengubah makna:\n${argsText}`
                  )
                );
                break;

              case "caption":
                await reply(
                  await askAI(`Buatkan 5 caption singkat untuk: ${argsText}`)
                );
                break;

              case "roast":
                await reply(
                  await askAI(`Buat roast ringan dan lucu, jangan kasar: ${argsText || "teman"}`)
                );
                break;

              case "motivation":
                await reply(
                  await askAI("Berikan satu motivasi singkat hari ini.")
                );
                break;

              case "quote":
                await reply(
                  await askAI("Berikan satu kutipan original singkat dalam bahasa Indonesia.")
                );
                break;

              case "pantun":
                await reply(
                  await askAI(`Buat satu pantun tentang ${argsText || "persahabatan"}.`)
                );
                break;

              case "fact":
                await reply(
                  await askAI(`Berikan satu fakta menarik dan singkat tentang ${argsText || "sains"}.`)
                );
                break;

              case "tebak": {
                const g = games.get(sender);

                if (g?.type === "number") {
                  const n = Number(args[0]);

                  if (!Number.isInteger(n)) {
                    await reply("Jawab dengan angka 1–10.");
                    break;
                  }

                  if (n === g.answer) {
                    games.delete(sender);
                    userData(sender).xp += 5;
                    await saveDB();
                    await reply("Benar! 🎉 +5 XP");
                  } else {
                    await reply(
                      n < g.answer ? "Terlalu kecil!" : "Terlalu besar!"
                    );
                  }
                } else {
                  games.set(sender, {
                    type: "number",
                    answer: rand(1, 10)
                  });

                  await reply(
                    "Aku memilih angka 1–10. Tebak dengan: tebak 5"
                  );
                }

                break;
              }

              case "suit": {
                const valid = ["batu", "gunting", "kertas"];
                const user = args[0]?.toLowerCase();

                if (!valid.includes(user)) {
                  await reply("Pakai: suit batu / gunting / kertas");
                  break;
                }

                const bot = valid[rand(0, 2)];

                const win =
                  user === bot
                    ? "Seri!"
                    : (
                        (user === "batu" && bot === "gunting") ||
                        (user === "gunting" && bot === "kertas") ||
                        (user === "kertas" && bot === "batu")
                      )
                      ? "Kamu menang! 🎉"
                      : "Aku menang 😁";

                await reply(`Kamu: ${user}\nBot: ${bot}\n${win}`);
                break;
              }

              case "kuis":
              case "riddle": {
                const qs = [
                  { q: "Apa yang punya gigi tapi tidak bisa makan?", a: "sisir" },
                  { q: "Semakin diisi semakin ringan. Apa itu?", a: "balon" },
                  { q: "Apa yang selalu naik tapi tidak pernah turun?", a: "umur" }
                ];

                const q = qs[rand(0, qs.length - 1)];

                games.set(sender, {
                  type: "text",
                  answer: q.a
                });

                await reply(`🧩 ${q.q}\nJawab: jawab <kata>`);
                break;
              }

              case "jawab": {
                const g = games.get(sender);

                if (!g || g.type !== "text") {
                  await reply("Tidak ada kuis aktif. Ketik kuis.");
                  break;
                }

                if (argsText.toLowerCase() === g.answer) {
                  games.delete(sender);
                  userData(sender).xp += 5;
                  await saveDB();
                  await reply("Betul! +5 XP 🎉");
                } else {
                  await reply("Belum tepat, coba lagi!");
                }

                break;
              }

              case "dice":
                await reply(`🎲 Kamu mendapat angka ${rand(1, 6)}`);
                break;

              case "coinflip":
                await reply(Math.random() < 0.5 ? "🪙 Angka!" : "🪙 Gambar!");
                break;

              case "daily": {
                const u = userData(sender);
                const today = new Date().toLocaleDateString("en-CA", {
                  timeZone: "Asia/Jakarta"
                });

                if (u.lastDaily === today) {
                  await reply("Daily sudah diambil hari ini.");
                  break;
                }

                u.lastDaily = today;
                u.money += 100;
                u.xp += 10;

                await saveDB();
                await reply("Daily berhasil! +Rp100 dan +10 XP.");
                break;
              }

              case "balance": {
                const u = userData(sender);
                await reply(`Saldo: Rp${u.money}\nBank: Rp${u.bank}`);
                break;
              }

              case "transfer": {
                const target = getMentions(msg)[0];
                const amount = Number(
                  args.find(x => /^\d+$/.test(x))
                );

                if (
                  !target ||
                  !Number.isSafeInteger(amount) ||
                  amount < 1
                ) {
                  await reply("Tag penerima dan jumlah. Contoh: transfer @teman 100");
                  break;
                }

                const u = userData(sender);

                if (u.money < amount) {
                  await reply("Saldo tidak cukup.");
                  break;
                }

                u.money -= amount;
                userData(target).money += amount;

                await saveDB();

                await sock.sendMessage(
                  jid,
                  {
                    text: `Transfer Rp${amount} berhasil ke @${jidNumber(target)}.`,
                    mentions: [target]
                  },
                  { quoted: msg }
                );

                break;
              }

              case "leaderboard": {
                const top = Object.entries(db.users)
                  .sort((a, b) => (b[1].xp || 0) - (a[1].xp || 0))
                  .slice(0, 10);

                await reply(
                  "🏆 *Leaderboard XP*\n" +
                  top.map(
                    ([id, u], i) =>
                      `${i + 1}. ${jidNumber(id)} — Lv.${u.level || 1} (${u.xp || 0} XP)`
                  ).join("\n")
                );

                break;
              }

              case "groupinfo": {
                if (!isGroup(jid)) {
                  await reply("Khusus grup.");
                  break;
                }

                const md = await sock.groupMetadata(jid);

                await reply(
                  `👥 ${md.subject}\nAnggota: ${md.participants.length}\nAdmin: ${md.participants.filter(p => p.admin).length}\nID: ${jid}`
                );

                break;
              }

              case "membercount": {
                if (!isGroup(jid)) {
                  await reply("Khusus grup.");
                  break;
                }

                const md = await sock.groupMetadata(jid);

                await reply(`Jumlah anggota: ${md.participants.length}`);
                break;
              }

              case "admins": {
                if (!isGroup(jid)) {
                  await reply("Khusus grup.");
                  break;
                }

                const md = await sock.groupMetadata(jid);
                const a = md.participants.filter(p => p.admin);

                await sock.sendMessage(
                  jid,
                  {
                    text: "👑 Admin grup:\n" +
                      a.map(p => `@${jidNumber(p.id)}`).join("\n"),
                    mentions: a.map(p => p.id)
                  },
                  { quoted: msg }
                );

                break;
              }

              case "tagall":
              case "hidetag": {
                if (!(await requireAdmin(sock, jid, sender, reply))) break;

                const md = await sock.groupMetadata(jid);
                const members = md.participants.map(p => p.id);

                await sock.sendMessage(
                  jid,
                  {
                    text: argsText || "Memanggil semua anggota.",
                    mentions: members
                  },
                  { quoted: msg }
                );

                break;
              }

              case "rules":
                await reply(groupData(jid).rules);
                break;

              case "setrules": {
                if (!(await requireAdmin(sock, jid, sender, reply))) break;

                groupData(jid).rules =
                  argsText || "Belum ada aturan grup.";

                await saveDB();
                await reply("Aturan grup diperbarui.");
                break;
              }

              case "welcome":
              case "antilink": {
                if (!(await requireAdmin(sock, jid, sender, reply))) break;

                const value = args[0]?.toLowerCase() === "on";

                groupData(jid)[cmd] = value;

                await saveDB();
                await reply(`${cmd} ${value ? "aktif" : "nonaktif"}.`);
                break;
              }

              case "close":
              case "open": {
                if (!(await requireAdmin(sock, jid, sender, reply))) break;

                await sock.groupSettingUpdate(
                  jid,
                  cmd === "close" ? "announcement" : "not_announcement"
                );

                await reply(cmd === "close" ? "Grup ditutup." : "Grup dibuka.");
                break;
              }

              case "warn": {
                if (!(await requireAdmin(sock, jid, sender, reply))) break;

                const target = getMentions(msg)[0];

                if (!target) {
                  await reply("Tag anggota yang ingin diberi peringatan.");
                  break;
                }

                const u = userData(target);
                u.warns++;

                await saveDB();

                await sock.sendMessage(
                  jid,
                  {
                    text: `Peringatan ${u.warns}/3 untuk @${jidNumber(target)}.`,
                    mentions: [target]
                  },
                  { quoted: msg }
                );

                if (u.warns >= 3) {
                  try {
                    await sock.groupParticipantsUpdate(
                      jid,
                      [target],
                      "remove"
                    );

                    u.warns = 0;
                    await saveDB();
                  } catch {
                    await reply(
                      "Batas 3 peringatan tercapai, tetapi bot gagal mengeluarkan anggota (cek admin bot)."
                    );
                  }
                }

                break;
              }

              case "kick":
              case "promote":
              case "demote": {
                if (!(await requireAdmin(sock, jid, sender, reply))) break;

                const target = getMentions(msg)[0];

                if (!target) {
                  await reply("Tag anggota.");
                  break;
                }

                await sock.groupParticipantsUpdate(
                  jid,
                  [target],
                  cmd === "kick" ? "remove" : cmd
                );

                await reply("Perintah grup dijalankan.");
                break;
              }

              case "poll": {
                if (!isGroup(jid)) {
                  await reply("Khusus grup.");
                  break;
                }

                const [question, ...opts] = argsText
                  .split("|")
                  .map(s => s.trim());

                if (!question || opts.length < 2) {
                  await reply("Format: poll Pertanyaan | opsi 1 | opsi 2");
                  break;
                }

                await sock.sendMessage(jid, {
                  poll: {
                    name: question,
                    values: opts,
                    selectableCount: 1
                  }
                });

                break;
              }

              case "stiker":
              case "sticker":
              case "toimg": {
                const quotedMedia = getQuoted(msg);

                const videoSource = msg.message?.videoMessage
                  ? msg
                  : quotedMedia?.message?.videoMessage
                    ? quotedMedia
                    : null;

                if (videoSource && cmd !== "toimg") {
                  await makeVideoSticker(sock, jid, videoSource, msg);
                  break;
                }

                const source = msg.message?.imageMessage
                  ? msg
                  : quotedMedia;

                if (!source) {
                  await reply("Kirim/reply gambar dengan perintah stiker. Untuk toimg, reply stiker.");
                  break;
                }

                const buf = await mediaBuffer(sock, source);

                if (cmd === "toimg") {
                  await sock.sendMessage(
                    jid,
                    { image: buf, caption: "Hasil konversi." },
                    { quoted: msg }
                  );
                } else {
                  const webp = await sharp(buf)
                    .resize(512, 512, {
                      fit: "inside",
                      withoutEnlargement: true
                    })
                    .webp()
                    .toBuffer();

                  await sock.sendMessage(
                    jid,
                    { sticker: webp },
                    { quoted: msg }
                  );
                }

                break;
              }

              case "audio": {
                const q = getQuoted(msg);

                if (!q) {
                  await reply("Reply file audio dengan perintah audio.");
                  break;
                }

                const buf = await mediaBuffer(sock, q);

                await sock.sendMessage(
                  jid,
                  {
                    audio: buf,
                    mimetype: "audio/mpeg",
                    ptt: true
                  },
                  { quoted: msg }
                );

                break;
              }

              case "mp4audio": {
                const q = getQuoted(msg);

                if (!q?.message?.videoMessage) {
                  await reply("Reply video untuk mengirim ulang videonya dengan suara.");
                  break;
                }

                const buf = await mediaBuffer(sock, q);

                await sock.sendMessage(
                  jid,
                  {
                    video: buf,
                    mimetype: "video/mp4",
                    caption: "Video asli dengan audio."
                  },
                  { quoted: msg }
                );

                break;
              }

              case "hdinfo":
                await reply("Untuk peningkatan HD otomatis diperlukan layanan/API image enhancement. Fitur ini belum diaktifkan pada build ini.");
                break;

              case "calc":
                await reply(`Hasil: ${safeCalc(argsText)}`);
                break;

              case "random":
                await reply(
                  `Angka acak: ${rand(Number(args[0]) || 1, Number(args[1]) || 100)}`
                );
                break;

              case "choose": {
                const choices = argsText
                  .split("|")
                  .map(x => x.trim())
                  .filter(Boolean);

                await reply(
                  choices.length
                    ? `Pilihan: ${choices[rand(0, choices.length - 1)]}`
                    : "Format: choose nasi | mie | bakso"
                );

                break;
              }

              case "password": {
                const n = Math.min(
                  64,
                  Math.max(8, Number(args[0]) || 16)
                );

                const chars =
                  "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%";

                await reply(
                  Array.from(
                    { length: n },
                    () => chars[rand(0, chars.length - 1)]
                  ).join("")
                );

                break;
              }

              case "qrtext": {
                if (!argsText) {
                  await reply("Format: qrtext teks atau tautan");
                  break;
                }

                const qr = await QRCode.toBuffer(argsText, {
                  type: "png",
                  width: 700,
                  margin: 2
                });

                await sock.sendMessage(
                  jid,
                  {
                    image: qr,
                    caption: "QR berhasil dibuat."
                  },
                  { quoted: msg }
                );

                break;
              }

              case "note": {
                const u = userData(sender);

                if (!argsText) {
                  await reply("Format: note isi catatan");
                  break;
                }

                u.notes.push({
                  text: argsText,
                  at: new Date().toISOString()
                });

                await saveDB();
                await reply("Catatan disimpan.");
                break;
              }

              case "notes": {
                const ns = userData(sender).notes;

                await reply(
                  ns.length
                    ? ns.map((n, i) => `${i + 1}. ${n.text}`).join("\n")
                    : "Belum ada catatan."
                );

                break;
              }

              case "reminder": {
                const minutes = Number(args[0]);
                const message = args.slice(1).join(" ");

                if (
                  !Number.isFinite(minutes) ||
                  minutes < 1 ||
                  minutes > 10080 ||
                  !message
                ) {
                  await reply("Format: reminder 10 minum air (maksimal 7 hari).");
                  break;
                }

                const key = `${jid}:${sender}`;
                const old = reminderTimers.get(key);

                if (old) clearTimeout(old);

                const timer = setTimeout(async () => {
                  try {
                    await sock.sendMessage(jid, {
                      text: `⏰ Pengingat: ${message}`,
                      mentions: [sender]
                    });
                  } catch (error) {
                    console.error("Reminder error:", error.message);
                  }

                  reminderTimers.delete(key);
                }, minutes * 60000);

                reminderTimers.set(key, timer);

                await reply(
                  `Pengingat disetel ${minutes} menit lagi. Pengingat sebelumnya (jika ada) diganti.`
                );

                break;
              }

              // ========================================
              // MAFIA GAME
              // ========================================

              case "mafia": {
                if (!isGroup(jid)) {
                  await reply("Mafia V2 hanya bisa dimainkan di grup.");
                  break;
                }

                const sub = (args[0] || "help").toLowerCase();
                let room = mafiaRooms.get(jid);

                if (sub === "help") {
                  await reply(
                    "🎭 *MAFIA V2*\n.mafia start — buat ruang permainan\n.mafia join — bergabung\n.mafia startgame — mulai (minimal 4 pemain)\n.mafia kill @anggota — aksi mafia malam\n.mafia vote @anggota — voting siang\n.mafia status — lihat pemain dan fase\n.mafia leave — keluar sebelum permainan dimulai"
                  );
                  break;
                }

                if (sub === "start") {
                  if (room && room.phase !== "ended") {
                    await reply("Sudah ada ruang Mafia di grup ini.");
                    break;
                  }

                  mafiaRooms.set(jid, {
                    phase: "lobby",
                    players: [sender],
                    roles: {},
                    alive: [],
                    votes: {},
                    day: 1
                  });

                  await reply(
                    `🎭 Ruang Mafia dibuat oleh @${jidNumber(sender)}. Pemain lain ketik mafia join. Minimal 4 pemain.`
                  );

                  break;
                }

                if (!room) {
                  await reply("Belum ada permainan. Ketik mafia start.");
                  break;
                }

                if (sub === "join") {
                  if (room.phase !== "lobby") {
                    await reply("Permainan sudah dimulai.");
                    break;
                  }

                  if (room.players.includes(sender)) {
                    await reply("Kamu sudah bergabung.");
                    break;
                  }

                  if (room.players.length >= 15) {
                    await reply("Maksimal 15 pemain.");
                    break;
                  }

                  room.players.push(sender);

                  await reply(
                    `@${jidNumber(sender)} bergabung (${room.players.length}/15).`
                  );

                  break;
                }

                if (sub === "leave") {
                  if (room.phase !== "lobby") {
                    await reply("Tidak bisa keluar setelah permainan dimulai.");
                    break;
                  }

                  room.players = room.players.filter(x => x !== sender);

                  if (!room.players.length) mafiaRooms.delete(jid);

                  await reply("Kamu keluar dari lobby.");
                  break;
                }

                if (sub === "status") {
                  await reply(
                    `🎭 Fase: ${room.phase}\nPemain: ${(room.alive.length ? room.alive : room.players).map(x => `@${jidNumber(x)}`).join(", ")}\nHari: ${room.day}`
                  );

                  break;
                }

                if (sub === "startgame") {
                  if (room.phase !== "lobby") {
                    await reply("Game sudah berjalan.");
                    break;
                  }

                  if (room.players.length < 4) {
                    await reply("Minimal 4 pemain untuk memulai.");
                    break;
                  }

                  const shuffled = shuffle(room.players);
                  const mafiaCount = room.players.length >= 7 ? 2 : 1;

                  room.roles = {};

                  shuffled.forEach((p, i) => {
                    room.roles[p] =
                      i < mafiaCount
                        ? "MAFIA"
                        : i === mafiaCount
                          ? "DETEKTIF"
                          : i === mafiaCount + 1
                            ? "DOKTER"
                            : "WARGA";
                  });

                  room.alive = [...room.players];
                  room.phase = "night";

                  for (const p of room.players) {
                    await sock.sendMessage(p, {
                      text: `🎭 Peran rahasiamu: *${room.roles[p]}*\n${room.roles[p] === "MAFIA" ? "Pilih target dengan .mafia kill @anggota." : "Bertahan dan diskusikan di grup."}`
                    }).catch(() => {});
                  }

                  await reply(
                    "🌙 *Malam pertama dimulai!* Peran dikirim lewat chat pribadi. Diskusikan strategi."
                  );

                  break;
                }

                if (sub === "vote") {
                  if (room.phase !== "day") {
                    await reply("Voting hanya saat fase siang.");
                    break;
                  }

                  const target = getMentions(msg)[0];

                  if (!target || !room.alive.includes(target)) {
                    await reply("Tag pemain yang masih hidup.");
                    break;
                  }

                  if (!room.alive.includes(sender)) {
                    await reply("Kamu sudah tereliminasi.");
                    break;
                  }

                  room.votes[sender] = target;

                  const votes = Object.values(room.votes);
                  const counts = {};

                  votes.forEach(x => {
                    counts[x] = (counts[x] || 0) + 1;
                  });

                  if (Object.keys(room.votes).length >= room.alive.length) {
                    const sorted = Object.entries(counts)
                      .sort((a, b) => b[1] - a[1]);

                    if (
                      sorted[0] &&
                      (!sorted[1] || sorted[0][1] > sorted[1][1])
                    ) {
                      room.alive = room.alive.filter(
                        x => x !== sorted[0][0]
                      );
                    }

                    room.votes = {};
                    room.day++;
                    room.phase = "night";

                    const mafiaLeft = room.alive.filter(
                      x => room.roles[x] === "MAFIA"
                    ).length;

                    const townLeft = room.alive.length - mafiaLeft;

                    if (!mafiaLeft || mafiaLeft >= townLeft) {
                      room.phase = "ended";

                      await reply(
                        `Voting selesai. ${!mafiaLeft ? "🏆 WARGA MENANG!" : "🏆 MAFIA MENANG!"}`
                      );

                      mafiaRooms.delete(jid);
                    } else {
                      await reply("Voting selesai. Malam dimulai kembali.");
                    }
                  } else {
                    await reply(
                      `Vote tercatat (${Object.keys(room.votes).length}/${room.alive.length}).`
                    );
                  }

                  break;
                }

                if (sub === "kill") {
                  if (room.phase !== "night") {
                    await reply("Aksi mafia hanya saat malam.");
                    break;
                  }

                  if (room.roles[sender] !== "MAFIA") {
                    await reply("Hanya mafia yang dapat memilih target.");
                    break;
                  }

                  const target = getMentions(msg)[0];

                  if (
                    !target ||
                    !room.alive.includes(target) ||
                    room.roles[target] === "MAFIA"
                  ) {
                    await reply("Tag target hidup yang bukan mafia.");
                    break;
                  }

                  room.nightTarget = target;

                  await reply("Target malam tercatat.");
                  break;
                }

                if (sub === "day") {
                  if (room.phase !== "night") {
                    await reply("Saat ini bukan fase malam.");
                    break;
                  }

                  const eliminated = room.nightTarget;

                  if (eliminated) {
                    room.alive = room.alive.filter(x => x !== eliminated);
                  }

                  room.nightTarget = null;
                  room.phase = "day";
                  room.votes = {};

                  const mafiaLeft = room.alive.filter(
                    x => room.roles[x] === "MAFIA"
                  ).length;

                  const townLeft = room.alive.length - mafiaLeft;

                  if (!mafiaLeft || mafiaLeft >= townLeft) {
                    room.phase = "ended";

                    await reply(
                      `${eliminated ? `☠️ @${jidNumber(eliminated)} tereliminasi.\n` : ""}${!mafiaLeft ? "🏆 WARGA MENANG!" : "🏆 MAFIA MENANG!"}`
                    );

                    mafiaRooms.delete(jid);
                    break;
                  }

                  await reply(
                    `${eliminated ? `☠️ @${jidNumber(eliminated)} tereliminasi.\n` : "Tidak ada korban malam ini.\n"}☀️ *Hari ${room.day} dimulai.* Diskusikan lalu gunakan mafia vote @anggota.`
                  );

                  break;
                }

                await reply("Subperintah tidak dikenal. Gunakan mafia help.");
                break;
              }

              // ========================================
              // TEXT UTILITIES
              // ========================================

              case "say":
                await reply(argsText || "Format: say teks");
                break;

              case "reverse":
                await reply([...argsText].reverse().join(""));
                break;

              case "upper":
                await reply(argsText.toUpperCase());
                break;

              case "lower":
                await reply(argsText.toLowerCase());
                break;

              case "length":
              case "charcount":
                await reply(`Jumlah karakter: ${[...argsText].length}`);
                break;

              case "count":
              case "wordcount":
                await reply(
                  `Jumlah kata: ${argsText.trim() ? argsText.trim().split(/\s+/).length : 0}`
                );
                break;

              case "base64enc":
                await reply(Buffer.from(argsText, "utf8").toString("base64"));
                break;

              case "base64dec":
                await reply(Buffer.from(argsText, "base64").toString("utf8"));
                break;

              case "hex":
                await reply(Buffer.from(argsText, "utf8").toString("hex"));
                break;

              case "uuid":
                await reply(crypto.randomUUID());
                break;

              case "timestamp":
                await reply(
                  `Unix: ${Math.floor(Date.now() / 1000)}\nISO: ${new Date().toISOString()}`
                );
                break;

              case "discount": {
                const [price, disc] = args.map(Number);

                if (!(price >= 0 && disc >= 0 && disc <= 100)) {
                  await reply("Format: discount harga persen");
                  break;
                }

                await reply(
                  `Harga akhir: Rp${Math.round(price * (1 - disc / 100)).toLocaleString("id-ID")}`
                );

                break;
              }

              case "percent": {
                const [a, b] = args.map(Number);

                if (!Number.isFinite(a) || !Number.isFinite(b) || b === 0) {
                  await reply("Format: percent bagian total");
                  break;
                }

                await reply(`${(a / b * 100).toFixed(2)}%`);
                break;
              }

              case "celsius": {
                const n = Number(args[0]);

                await reply(
                  Number.isFinite(n)
                    ? `${n}°C = ${(n * 9 / 5 + 32).toFixed(2)}°F`
                    : "Format: celsius angka"
                );

                break;
              }

              case "fahrenheit": {
                const n = Number(args[0]);

                await reply(
                  Number.isFinite(n)
                    ? `${n}°F = ${((n - 32) * 5 / 9).toFixed(2)}°C`
                    : "Format: fahrenheit angka"
                );

                break;
              }

              case "kgtoibs": {
                const n = Number(args[0]);

                await reply(
                  Number.isFinite(n)
                    ? `${n} kg = ${(n * 2.20462).toFixed(2)} lb`
                    : "Format: kgtoibs angka"
                );

                break;
              }

              case "cmtom": {
                const n = Number(args[0]);

                await reply(
                  Number.isFinite(n)
                    ? `${n} cm = ${(n / 100).toFixed(3)} m`
                    : "Format: cmtom angka"
                );

                break;
              }

              case "truth":
              case "dare": {
                const prompts =
                  cmd === "truth"
                    ? [
                        "Apa kebohongan kecil terakhir yang kamu ucapkan?",
                        "Siapa orang yang paling sering kamu pikirkan?",
                        "Apa hal paling memalukan yang pernah kamu alami?"
                      ]
                    : [
                        "Kirim emoji yang paling menggambarkan admin grup.",
                        "Ucapkan satu pujian tulus kepada anggota grup.",
                        "Gunakan status dengan satu kata selama 10 menit."
                      ];

                await reply(
                  `🎲 ${prompts[rand(0, prompts.length - 1)]}`
                );

                break;
              }

              case "ship": {
                const ms = getMentions(msg);

                if (ms.length < 2) {
                  await reply("Tag dua orang untuk dihitung kecocokannya.");
                  break;
                }

                const n = rand(0, 100);

                await reply(
                  `💞 Kecocokan: ${n}% ${n > 75 ? "Serasi!" : "Tetap teman baik ya."}`
                );

                break;
              }

              case "rate":
                await reply(`⭐ Nilai untuk ${argsText || "kamu"}: ${rand(1, 10)}/10`);
                break;

              case "compliment":
                await reply(
                  `✨ ${argsText || "Kamu"}, kamu punya energi positif yang bikin suasana lebih baik!`
                );
                break;

              case "8ball": {
                const answers = [
                  "Iya, kemungkinan besar.",
                  "Tidak.",
                  "Coba lagi nanti.",
                  "Sepertinya iya.",
                  "Belum bisa dipastikan.",
                  "Fokus dan coba lagi."
                ];

                await reply(
                  `🎱 ${answers[rand(0, answers.length - 1)]}`
                );

                break;
              }

              case "slots": {
                const symbols = ["🍒", "🍋", "🔔", "⭐", "🍀"];
                const result = [0, 1, 2].map(
                  () => symbols[rand(0, symbols.length - 1)]
                );

                await reply(
                  `${result.join(" | ")}\n${result.every(x => x === result[0]) ? "JACKPOT! 🎉" : result[0] === result[1] || result[1] === result[2] ? "Dua cocok!" : "Coba lagi."}`
                );

                break;
              }

              case "deposit":
              case "bank": {
                const u = userData(sender);
                const n = cmd === "bank" ? u.money : Number(args[0]);

                if (
                  !Number.isSafeInteger(n) ||
                  n < 1 ||
                  n > u.money
                ) {
                  await reply("Jumlah tidak valid atau saldo tidak cukup.");
                  break;
                }

                u.money -= n;
                u.bank += n;

                await saveDB();
                await reply(`Berhasil menyimpan Rp${n} ke bank.`);
                break;
              }

              case "withdraw": {
                const u = userData(sender);
                const n = Number(args[0]);

                if (
                  !Number.isSafeInteger(n) ||
                  n < 1 ||
                  n > u.bank
                ) {
                  await reply("Jumlah tidak valid atau saldo bank tidak cukup.");
                  break;
                }

                u.bank -= n;
                u.money += n;

                await saveDB();
                await reply(`Berhasil menarik Rp${n}.`);
                break;
              }

              case "fliptext": {
                const map = {
                  a:"ɐ",b:"q",c:"ɔ",d:"p",e:"ǝ",f:"ɟ",g:"ƃ",
                  h:"ɥ",i:"ᴉ",j:"ɾ",k:"ʞ",l:"ן",m:"ɯ",n:"u",
                  o:"o",p:"d",q:"b",r:"ɹ",s:"s",t:"ʇ",u:"n",
                  v:"ʌ",w:"ʍ",x:"x",y:"ʎ",z:"z"
                };

                await reply(
                  [...argsText]
                    .reverse()
                    .join("")
                    .replace(/[a-z]/gi, c => map[c.toLowerCase()] || c)
                );

                break;
              }

              case "emojify":
                await reply(
                  argsText
                    .replace(/love/gi, "❤️")
                    .replace(/happy/gi, "😊")
                    .replace(/sad/gi, "😢")
                    .replace(/fire/gi, "🔥")
                    .replace(/cat/gi, "🐱")
                );
                break;

              case "randomnum": {
                const a = Number(args[0]) || 1;
                const b = Number(args[1]) || 100;

                if (b < a) {
                  await reply("Batas maksimal harus lebih besar dari minimal.");
                  break;
                }

                await reply(String(rand(a, b)));
                break;
              }

              case "coin":
                await reply(Math.random() < 0.5 ? "🪙 Kepala" : "🪙 Ekor");
                break;

              case "lottery":
                await reply(
                  `🎟️ Nomor undianmu: ${Array.from({ length: 6 }, () => rand(0, 9)).join("")}`
                );
                break;

              case "joke": {
                const jokes = [
                  "Kenapa komputer suka dingin? Karena banyak Windows.",
                  "Apa bedanya kamu dan kalender? Kalender punya tanggal, kamu punya cerita.",
                  "Kenapa ikan tidak sekolah? Karena sudah di laut."
                ];

                await reply(jokes[rand(0, jokes.length - 1)]);
                break;
              }

              // ========================================
              // OWNER COMMANDS
              // ========================================

              case "maintenance": {
                if (!isOwner(sender)) {
                  await reply("Khusus owner.");
                  break;
                }

                db.settings.maintenance = args[0] === "on";

                await saveDB();

                await reply(
                  `Maintenance ${db.settings.maintenance ? "aktif" : "nonaktif"}.`
                );

                break;
              }

              case "restart": {
                if (!isOwner(sender)) {
                  await reply("Khusus owner.");
                  break;
                }

                await reply(
                  "Bot akan restart melalui proses deployment/restart Railway."
                );

                break;
              }

              case "backupinfo": {
                if (!isOwner(sender)) {
                  await reply("Khusus owner.");
                  break;
                }

                await reply(
                  "Data bot disimpan di ./data/ian-data.json. Pada Railway, gunakan persistent volume agar data tidak hilang saat redeploy."
                );

                break;
              }

              default:
                break;
            }

            const u = userData(sender);

            u.xp = (u.xp || 0) + 1;
            u.level = Math.floor(Math.sqrt(u.xp / 10)) + 1;

            await saveDB();

          } catch (error) {
            console.error(`Command ${cmd} error:`, error);

            await reply(
              `Gagal menjalankan perintah: ${error.message}`
            ).catch(() => {});
          }

        } catch (error) {
          console.error("[MESSAGE HANDLER ERROR]", error);
        }
      }
    });

  } catch (error) {
    starting = false;

    console.error(
      "[IAN START ERROR]",
      error?.stack || error
    );

    if (reconnectTimer) clearTimeout(reconnectTimer);

    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      startBot().catch(err => {
        console.error("[IAN RESTART ERROR]", err);
      });
    }, reconnectDelay);

    reconnectDelay = Math.min(reconnectDelay * 2, 30000);
  }
}

// ========================================
// START
// ========================================

console.log("================================");
console.log("          IAN AI V5");
console.log("       STARTING SYSTEM");
console.log("================================");

startBot().catch(error => {
  starting = false;
  console.error("[IAN FATAL ERROR]", error);
  process.exitCode = 1;
});
