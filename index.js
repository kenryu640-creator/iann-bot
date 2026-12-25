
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
  history.push({ role: "user", parts: [{ text: message }] });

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
            text: "Kamu adalah Ian, asisten AI WhatsApp yang ramah. Jawab menggunakan bahasa Indonesia."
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
    const error = await response.text();
    throw new Error(`Gemini error ${response.status}: ${error}`);
  }

  const data = await response.json();
  const answer =
    data.candidates?.[0]?.content?.parts?.[0]?.text;

  if (!answer) throw new Error("Gemini tidak memberikan jawaban.");

  history.push({ role: "model", parts: [{ text: answer }] });
  memory.set(jid, history.slice(-10));

  return answer;
}

async function startBot() {
  const { state, saveCreds } =
    await useMultiFileAuthState("auth_info");

  const sock = makeWASocket({
    auth: state,
    logger: P({ level: "silent" })
  });

  sock.ev.on("creds.update", saveCreds);

  if (!state.creds.registered) {
    if (!WHATSAPP_NUMBER) {
      throw new Error("WHATSAPP_NUMBER belum diatur!");
    }

    setTimeout(async () => {
      try {
        const code = await sock.requestPairingCode(WHATSAPP_NUMBER);
        console.log("KODE PAIRING WHATSAPP IAN:");
        console.log(code);
      } catch (error) {
        console.error("Gagal membuat pairing code:", error);
      }
    }, 3000);
  }

  sock.ev.on("connection.update", (update) => {
    const { connection, lastDisconnect } = update;

    if (connection === "connecting") {
      console.log("Ian sedang menghubungkan WhatsApp...");
    }

    if (connection === "open") {
      console.log("Ian berhasil terhubung!");
    }

    if (connection === "close" && !reconnecting) {
      const code = lastDisconnect?.error?.output?.statusCode;

      if (code !== DisconnectReason.loggedOut) {
        reconnecting = true;
        setTimeout(async () => {
          reconnecting = false;
          await startBot();
        }, 5000);
      } else {
        console.log("Login ulang diperlukan.");
      }
    }
  });

  sock.ev.on("messages.upsert", async ({ messages }) => {
    for (const msg of messages) {
      if (!msg.message || msg.key.fromMe) continue;

      const jid = msg.key.remoteJid;

      if (jid.endsWith("@g.us") || jid === "status@broadcast") continue;

      const text =
        msg.message.conversation ||
        msg.message.extendedTextMessage?.text;

      if (!text) continue;

      try {
        await sock.sendPresenceUpdate("composing", jid);
        const answer = await askAI(jid, text);
        await sock.sendMessage(jid, { text: answer });
        await sock.sendPresenceUpdate("paused", jid);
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
