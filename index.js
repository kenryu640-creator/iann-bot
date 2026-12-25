
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason
} from "@whiskeysockets/baileys";

import P from "pino";

const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const WHATSAPP_NUMBER = process.env.WHATSAPP_NUMBER;

const memory = new Map();
let reconnecting = false;

async function askAI(jid, message) {
  if (!memory.has(jid)) memory.set(jid, []);

  const history = memory.get(jid);
  history.push({
    role: "user",
    parts: [{ text: message }]
  });

  const response = await fetch(
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": GEMINI_API_KEY
      },
      body: JSON.stringify({
        system_instruction: {
          parts: [{
            text: "Kamu adalah Ian, asisten AI WhatsApp yang ramah. Jawab dalam bahasa Indonesia."
          }]
        },
        contents: history.slice(-10),
        generationConfig: {
          maxOutputTokens: 1000
        }
      })
    }
  );

  if (!response.ok) {
    throw new Error(await response.text());
  }

  const data = await response.json();
  const answer =
    data.candidates?.[0]?.content?.parts?.[0]?.text;

  if (!answer) throw new Error("Jawaban AI kosong.");

  history.push({
    role: "model",
    parts: [{ text: answer }]
  });

  memory.set(jid, history.slice(-10));
  return answer;
}

function getMenu() {
  return `╭━━━ 🤖 IAN BOT ━━━╮
┃
┃ ✨ AI ASSISTANT
┃ .ai [pertanyaan]
┃
┃ 📌 INFORMASI
┃ .menu
┃ .profile
┃ .time
┃ .random
┃
┃ 🎮 MINI GAMES
┃ Segera hadir
┃
┃ 👑 GROUP CONTROL
┃ Segera hadir
┃
┃ 🎭 MAFIA GAME
┃ Segera hadir
┃
┃ 🎨 STICKER MAKER
┃ Segera hadir
┃
╰━━━━━━━━━━━━━━━━╯
IAN AI BOT • ONLINE`;
}

async function startBot() {
  const { state, saveCreds } =
    await useMultiFileAuthState("auth_info");

  const sock = makeWASocket({
    auth: state,
    logger: P({ level: "silent" })
  });

  sock.ev.on("creds.update", saveCreds);

  if (!state.creds.registered && WHATSAPP_NUMBER) {
    setTimeout(async () => {
      try {
        const code =
          await sock.requestPairingCode(
            WHATSAPP_NUMBER.replace(/\D/g, "")
          );

        console.log("PAIRING CODE:", code);
      } catch (error) {
        console.error("PAIRING ERROR:", error);
      }
    }, 5000);
  }

  sock.ev.on(
    "connection.update",
    ({ connection, lastDisconnect }) => {
      if (connection === "open") {
        console.log("Ian berhasil terhubung!");
      }

      if (connection === "close" && !reconnecting) {
        const code =
          lastDisconnect?.error?.output?.statusCode;

        if (code !== DisconnectReason.loggedOut) {
          reconnecting = true;

          setTimeout(() => {
            reconnecting = false;
            startBot().catch(console.error);
          }, 5000);
        } else {
          console.error(
            "Sesi WhatsApp terputus. Perlu tautkan ulang."
          );
        }
      }
    }
  );

  sock.ev.on("messages.upsert", async ({ messages }) => {
    for (const msg of messages) {
      if (!msg.message || msg.key.fromMe) continue;

      const jid = msg.key.remoteJid;

      if (
        jid.endsWith("@g.us") ||
        jid === "status@broadcast"
      ) continue;

      const text = (
        msg.message.conversation ||
        msg.message.extendedTextMessage?.text ||
        ""
      ).trim();

      if (!text) continue;

      try {
        if (text.toLowerCase() === ".menu") {
          await sock.sendMessage(jid, {
            text: getMenu()
          });
          continue;
        }

        if (text.toLowerCase() === ".profile") {
          await sock.sendMessage(jid, {
            text: `╭━━━ 🤖 PROFILE ━━━╮
┃ Nama: Ian
┃ Tipe: AI WhatsApp Bot
┃ AI: Google Gemini
┃ Bahasa: Indonesia
┃ Status: Aktif
╰━━━━━━━━━━━━━━━━╯`
          });
          continue;
        }

        if (text.toLowerCase() === ".time") {
          const time = new Date().toLocaleString(
            "id-ID",
            {
              timeZone: "Asia/Jakarta",
              dateStyle: "full",
              timeStyle: "medium"
            }
          );

          await sock.sendMessage(jid, {
            text: `🕒 Waktu sekarang:\n${time}`
          });
          continue;
        }

        if (text.toLowerCase() === ".random") {
          const messages = [
            "Tetap semangat! ✨",
            "Jangan lupa istirahat.",
            "Hari yang baik dimulai dengan pikiran positif.",
            "Terus belajar dan berkembang!",
            "Kamu pasti bisa!"
          ];

          const random =
            messages[Math.floor(Math.random() * messages.length)];

          await sock.sendMessage(jid, {
            text: random
          });
          continue;
        }

        const question = text.startsWith(".ai ")
          ? text.slice(4).trim()
          : text;

        if (!question) continue;

        const answer = await askAI(jid, question);

        await sock.sendMessage(jid, {
          text: answer
        });

      } catch (error) {
        console.error("Kesalahan:", error);

        await sock.sendMessage(jid, {
          text: "Maaf, Ian sedang mengalami gangguan. Coba lagi nanti."
        });
      }
    }
  });
}

if (!GEMINI_API_KEY) {
  throw new Error("GEMINI_API_KEY belum diatur!");
}

startBot().catch(console.error);
