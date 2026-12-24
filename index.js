
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason
} from "@whiskeysockets/baileys";

import P from "pino";
import qrcode from "qrcode-terminal";
import QRCode from "qrcode";
import { createServer } from "node:http";
const OPENAI_API_KEY = process.env.OPENAI_API_KEY;

const memory = new Map();
let reconnecting = false;
let currentQR = "";

const server = createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  const token = process.env.QR_PAGE_TOKEN;

  if (!token || url.searchParams.get("token") !== token) {
    res.statusCode = 401;
    res.end("Akses ditolak");
    return;
  }

  if (url.pathname === "/qr") {
    if (!currentQR) {
      res.end("QR belum tersedia");
      return;
    }

    res.setHeader("Content-Type", "text/html");
    res.end(`
      <html>
        <body style="text-align:center;background:#111;color:white">
          <h2>QR WhatsApp Ian</h2>
          <img src="/qr.png?token=${encodeURIComponent(token)}" width="300">
        </body>
      </html>
    `);
  } else if (url.pathname === "/qr.png") {
    if (!currentQR) {
      res.statusCode = 404;
      res.end("QR belum tersedia");
      return;
    }

    res.setHeader("Content-Type", "image/png");
    QRCode.toBuffer(currentQR).then(buffer => res.end(buffer));
  } else {
    res.end("Ian Bot aktif");
  }
});

server.listen(process.env.PORT || 8080, "0.0.0.0");

    res.setHeader("Content-Type", "text/html");
    res.end(`
      <html>
        <body style="text-align:center;background:#111;color:white">
          <h2>QR WhatsApp Ian</h2>
          <img src="/qr.png" width="300">
        </body>
      </html>
    `);
  } else if (req.url === "/qr.png") {
    if (!currentQR) {
      res.statusCode = 404;
      res.end("QR belum tersedia");
      return;
    }

    res.setHeader("Content-Type", "image/png");
    QRCode.toBuffer(currentQR).then(buffer => res.end(buffer));
  } else {
    res.end("Ian Bot aktif");
  }
});

server.listen(process.env.PORT || 8080, "0.0.0.0");
async function askAI(jid, message) {
  if (!memory.has(jid)) memory.set(jid, []);

  const history = memory.get(jid);
  history.push({ role: "user", content: message });

  const response = await fetch(
    "https://api.openai.com/v1/chat/completions",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${OPENAI_API_KEY}`
      },
      body: JSON.stringify({
        model: "gpt-4.1-mini",
        messages: [
          {
            role: "system",
            content: "Kamu adalah Ian, asisten AI WhatsApp yang ramah. Jawab menggunakan bahasa Indonesia."
          },
          ...history.slice(-10)
        ]
      })
    }
  );

  if (!response.ok) {
    throw new Error(`OpenAI error: ${response.status}`);
  }

  const data = await response.json();
  const answer = data.choices[0].message.content;

  history.push({ role: "assistant", content: answer });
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

  sock.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect, qr } = update;

  if (qr) {
  currentQR = qr;
  console.log("QR WhatsApp Ian tersedia.");
}
  

    if (connection === "connecting") {
      console.log("Ian sedang menghubungkan WhatsApp...");
    }

    if (connection === "open") {
      console.log("Ian berhasil terhubung ke WhatsApp!");
    }

    if (connection === "close") {
      const code = lastDisconnect?.error?.output?.statusCode;

      console.error(
  "DETAIL ERROR WHATSAPP:",
  lastDisconnect?.error
);

      if (
        code !== DisconnectReason.loggedOut &&
        !reconnecting
      ) {
        reconnecting = true;

        setTimeout(async () => {
          reconnecting = false;
          await startBot();
        }, 5000);
      } else if (code === DisconnectReason.loggedOut) {
        console.log("Login ulang diperlukan.");
      }
    }
  });

  sock.ev.on("messages.upsert", async ({ messages }) => {
    for (const msg of messages) {
      if (!msg.message || msg.key.fromMe) continue;

      const jid = msg.key.remoteJid;

      if (jid.endsWith("@g.us")) continue;
      if (jid === "status@broadcast") continue;

      const text =
        msg.message.conversation ||
        msg.message.extendedTextMessage?.text;

      if (!text) continue;

      try {
        await sock.sendPresenceUpdate("composing", jid);

        const answer = await askAI(jid, text);

        await sock.sendMessage(jid, {
          text: answer
        });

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

if (!OPENAI_API_KEY) {
  throw new Error("OPENAI_API_KEY belum diatur!");
}

startBot().catch(console.error);
