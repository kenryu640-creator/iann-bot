
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  downloadMediaMessage
} from "@whiskeysockets/baileys";

import P from "pino";
import sharp from "sharp";

const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const WHATSAPP_NUMBER = process.env.WHATSAPP_NUMBER;

const memory = new Map();
const games = new Map();
const mafiaRooms = new Map();

let reconnecting = false;
let pairingRequested = false;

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
            text: "Kamu adalah Ian, asisten AI WhatsApp yang ramah. Jawab dalam bahasa Indonesia."
          }]
        },
        contents: history.slice(-10),
        generationConfig: { maxOutputTokens: 1000 }
      })
    }
  );

  if (!response.ok) throw new Error(await response.text());

  const data = await response.json();
  const answer = data.candidates?.[0]?.content?.parts?.[0]?.text;

  if (!answer) throw new Error("Jawaban AI kosong.");

  history.push({ role: "model", parts: [{ text: answer }] });
  memory.set(jid, history.slice(-10));

  return answer;
}

function menu() {
  return `╭━━━ 🤖 IAN BOT V4 ━━━╮
┃
┃ ✨ AI
┃ .ai [pertanyaan]
┃
┃ 📌 INFORMASI
┃ .menu
┃ .profile
┃ .time
┃ .random
┃
┃ 🎮 MINI GAMES
┃ .tebak
┃ .suit
┃ .kuis
┃
┃ 🎭 MAFIA V2
┃ .mafia join
┃ .mafia start
┃ .mafia status
┃ .mafia night @orang
┃ .mafia check @orang
┃ .mafia protect @orang
┃ .mafia day
┃ .mafia vote @orang
┃ .mafia stop
┃
┃ 👑 GROUP CONTROL
┃ .close
┃ .open
┃
┃ 🎨 MEDIA
┃ .stiker
┃ .audio
┃
╰━━━━━━━━━━━━━━━━╯
IAN AI BOT • V4`;
}

function getText(msg) {
  return (
    msg.message?.conversation ||
    msg.message?.extendedTextMessage?.text ||
    msg.message?.imageMessage?.caption ||
    msg.message?.videoMessage?.caption ||
    ""
  ).trim();
}

function getQuotedMessage(msg) {
  const context = msg.message?.extendedTextMessage?.contextInfo;

  if (!context?.quotedMessage) return null;

  return {
    key: {
      remoteJid: msg.key.remoteJid,
      id: context.stanzaId,
      participant: context.participant
    },
    message: context.quotedMessage
  };
}

function getMention(msg) {
  return msg.message?.extendedTextMessage?.contextInfo?.mentionedJid || [];
}

function shuffle(array) {
  const result = [...array];

  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }

  return result;
}

async function isAdmin(sock, jid, sender) {
  const metadata = await sock.groupMetadata(jid);
  const participant = metadata.participants.find(p => p.id === sender);

  return participant?.admin === "admin" ||
    participant?.admin === "superadmin";
}

function mafiaResult(room) {
  const aliveMafia = room.alive.filter(
    p => room.roles[p] === "MAFIA"
  ).length;

  const aliveOthers = room.alive.length - aliveMafia;

  if (aliveMafia === 0) return "WARGA";
  if (aliveMafia >= aliveOthers) return "MAFIA";

  return null;
}

function mafiaHelp() {
  return `🎭 PANDUAN MAFIA V2

1. Semua pemain bergabung:
.mafia join

2. Pembuat permainan memulai:
.mafia start

3. Saat malam:
Mafia: .mafia night @target
Detective: .mafia check @target
Doctor: .mafia protect @target

4. Host mengakhiri malam:
.mafia day

5. Saat siang:
.mafia vote @target

6. Lihat permainan:
.mafia status

7. Hentikan:
.mafia stop

Peran dikirim secara pribadi oleh Ian.
Minimal 4 pemain.`;
}

async function startBot() {
  const { state, saveCreds } =
    await useMultiFileAuthState("auth_info");

  const sock = makeWASocket({
    auth: state,
    logger: P({ level: "silent" })
  });

  sock.ev.on("creds.update", saveCreds);

  if (!state.creds.registered &&
      WHATSAPP_NUMBER &&
      !pairingRequested) {
    pairingRequested = true;

    setTimeout(async () => {
      try {
        const code = await sock.requestPairingCode(
          WHATSAPP_NUMBER.replace(/\D/g, "")
        );
        console.log("PAIRING CODE:", code);
      } catch (error) {
        console.error("PAIRING ERROR:", error);
      }
    }, 5000);
  }

  sock.ev.on("connection.update", ({ connection, lastDisconnect }) => {
    if (connection === "open") {
      console.log("Ian berhasil terhubung!");
    }

    if (connection === "close" && !reconnecting) {
      const code = lastDisconnect?.error?.output?.statusCode;

      if (code !== DisconnectReason.loggedOut) {
        reconnecting = true;

        setTimeout(() => {
          reconnecting = false;
          startBot().catch(console.error);
        }, 5000);
      } else {
        console.error("Sesi WhatsApp logout. Pairing ulang diperlukan.");
      }
    }
  });

  sock.ev.on("messages.upsert", async ({ messages }) => {
    for (const msg of messages) {
      if (!msg.message || msg.key.fromMe) continue;

      const jid = msg.key.remoteJid;
      const sender = msg.key.participant || jid;
      const group = jid.endsWith("@g.us");
      const text = getText(msg);
      const lower = text.toLowerCase();

      if (!text && !msg.message.imageMessage &&
          !msg.message.audioMessage) continue;

      try {
        // MENU
        if (lower === ".menu") {
          await sock.sendMessage(jid, { text: menu() });
          continue;
        }

        // PROFILE
        if (lower === ".profile") {
          await sock.sendMessage(jid, {
            text: `🤖 IAN BOT PROFILE

Nama: Ian
Versi: V4
AI: Google Gemini
Game: Mafia V2
Bahasa: Indonesia
Status: Online`
          });
          continue;
        }

        // TIME
        if (lower === ".time") {
          const time = new Date().toLocaleString("id-ID", {
            timeZone: "Asia/Jakarta",
            dateStyle: "full",
            timeStyle: "medium"
          });

          await sock.sendMessage(jid, {
            text: `🕒 Waktu Jakarta:\n${time}`
          });
          continue;
        }

        // RANDOM
        if (lower === ".random") {
          const choices = [
            "Tetap semangat! ✨",
            "Jangan lupa istirahat.",
            "Terus belajar dan berkembang!",
            "Semoga harimu menyenangkan!",
            "Kamu pasti bisa!"
          ];

          await sock.sendMessage(jid, {
            text: choices[Math.floor(Math.random() * choices.length)]
          });
          continue;
        }

        // TEBAK ANGKA
        if (lower === ".tebak") {
          games.set(jid, {
            type: "tebak",
            answer: Math.floor(Math.random() * 10) + 1
          });

          await sock.sendMessage(jid, {
            text: "🎮 TEBAK ANGKA!\nIan memilih angka 1–10. Tebak dengan mengirim angkanya!"
          });
          continue;
        }

        if (games.get(jid)?.type === "tebak" && /^\d+$/.test(text)) {
          const game = games.get(jid);

          if (Number(text) === game.answer) {
            games.delete(jid);
            await sock.sendMessage(jid, {
              text: "🎉 Benar! Kamu berhasil menebak angka Ian!"
            });
          } else {
            await sock.sendMessage(jid, {
              text: Number(text) < game.answer
                ? "Terlalu kecil!"
                : "Terlalu besar!"
            });
          }
          continue;
        }

        // SUIT
        if (lower === ".suit") {
          games.set(jid, { type: "suit" });

          await sock.sendMessage(jid, {
            text: "✊ SUIT!\nKirim: batu, gunting, atau kertas."
          });
          continue;
        }

        if (games.get(jid)?.type === "suit") {
          const valid = ["batu", "gunting", "kertas"];

          if (valid.includes(lower)) {
            const bot = valid[Math.floor(Math.random() * 3)];

            const win = lower === bot
              ? "Seri!"
              : (lower === "batu" && bot === "gunting") ||
                (lower === "gunting" && bot === "kertas") ||
                (lower === "kertas" && bot === "batu")
                ? "Kamu menang!"
                : "Ian menang!";

            games.delete(jid);

            await sock.sendMessage(jid, {
              text: `Kamu: ${lower}\nIan: ${bot}\n\n${win}`
            });
          }
          continue;
        }

        // KUIS
        if (lower === ".kuis") {
          const questions = [
            { q: "Planet terbesar di tata surya?", a: "jupiter" },
            { q: "Hewan tercepat di darat?", a: "cheetah" },
            { q: "Berapa sisi segitiga?", a: "3" }
          ];

          const question =
            questions[Math.floor(Math.random() * questions.length)];

          games.set(jid, {
            type: "kuis",
            answer: question.a
          });

          await sock.sendMessage(jid, {
            text: `🧠 KUIS IAN\n\n${question.q}\n\nKirim jawabanmu!`
          });
          continue;
        }

        if (games.get(jid)?.type === "kuis") {
          const game = games.get(jid);

          if (lower === game.answer) {
            games.delete(jid);
            await sock.sendMessage(jid, {
              text: "🎉 Jawaban benar!"
            });
          } else {
            await sock.sendMessage(jid, {
              text: "Belum tepat. Coba lagi!"
            });
          }
          continue;
        }

        // GROUP CONTROL
        if (lower === ".close" || lower === ".open") {
          if (!group) {
            await sock.sendMessage(jid, {
              text: "Perintah ini hanya bisa digunakan di grup."
            });
            continue;
          }

          if (!(await isAdmin(sock, jid, sender))) {
            await sock.sendMessage(jid, {
              text: "Hanya admin grup yang bisa menggunakan perintah ini."
            });
            continue;
          }

          const metadata = await sock.groupMetadata(jid);
          const bot = metadata.participants.find(p => p.id === sock.user.id);

          if (bot?.admin !== "admin" &&
              bot?.admin !== "superadmin") {
            await sock.sendMessage(jid, {
              text: "Ian harus menjadi admin grup terlebih dahulu."
            });
            continue;
          }

          await sock.groupSettingUpdate(
            jid,
            lower === ".close" ? "announcement" : "not_announcement"
          );

          await sock.sendMessage(jid, {
            text: lower === ".close"
              ? "🔒 Grup ditutup. Hanya admin yang bisa mengirim pesan."
              : "🔓 Grup dibuka. Semua anggota bisa mengirim pesan."
          });
          continue;
        }

        // MAFIA V2
        if (lower.startsWith(".mafia")) {
          if (!group) {
            await sock.sendMessage(jid, {
              text: "Permainan Mafia hanya bisa digunakan di grup."
            });
            continue;
          }

          const parts = lower.split(/\s+/);
          const command = parts[1] || "";
          const mentioned = getMention(msg);
          let room = mafiaRooms.get(jid);

          if (command === "help") {
            await sock.sendMessage(jid, { text: mafiaHelp() });
            continue;
          }

          if (command === "join") {
            if (!room) {
              room = {
                players: [],
                alive: [],
                roles: {},
                votes: {},
                nightActions: {},
                phase: "lobby",
                started: false,
                host: null
              };
              mafiaRooms.set(jid, room);
            }

            if (room.started || room.phase !== "lobby") {
              await sock.sendMessage(jid, {
                text: "Permainan sudah dimulai."
              });
              continue;
            }

            if (!room.players.includes(sender)) {
              room.players.push(sender);
            }

            await sock.sendMessage(jid, {
              text: `🎭 Kamu bergabung!\nJumlah pemain: ${room.players.length}`
            });
            continue;
          }

          if (command === "start") {
            if (!room || room.players.length < 4) {
              await sock.sendMessage(jid, {
                text: "Minimal 4 pemain harus bergabung dengan .mafia join."
              });
              continue;
            }

            if (room.started) {
              await sock.sendMessage(jid, {
                text: "Permainan sudah dimulai."
              });
              continue;
            }

            if (!room.players.includes(sender)) {
              await sock.sendMessage(jid, {
                text: "Kamu harus bergabung dahulu dengan .mafia join."
              });
              continue;
            }

            room.host = sender;
            room.alive = [...room.players];

            const shuffled = shuffle(room.players);

            room.roles[shuffled[0]] = "MAFIA";
            room.roles[shuffled[1]] = "DETECTIVE";
            room.roles[shuffled[2]] = "DOCTOR";

            shuffled.slice(3).forEach(player => {
              room.roles[player] = "WARGA";
            });

            room.started = true;
            room.phase = "night";

            for (const player of room.players) {
              try {
                await sock.sendMessage(player, {
                  text: `🎭 PERAN RAHASIA IAN\n\nPeranmu: ${room.roles[player]}\n\nJangan beritahu pemain lain!`
                });
              } catch (error) {
                console.error("Gagal mengirim peran:", error);
              }
            }

            await sock.sendMessage(jid, {
              text: `🌙 MALAM PERTAMA DIMULAI!\n\nIan sudah mengirim peran secara pribadi.\nMafia, Detective, dan Doctor silakan gunakan kemampuan masing-masing.\n\nHost dapat menggunakan .mafia day untuk mengakhiri malam.`
            });
            continue;
          }

          if (command === "status") {
            if (!room) {
              await sock.sendMessage(jid, {
                text: "Belum ada permainan. Gunakan .mafia join."
              });
              continue;
            }

            const phase = room.phase === "lobby"
              ? "Lobi"
              : room.phase === "night"
                ? "Malam"
                : "Siang";

            await sock.sendMessage(jid, {
              text: `🎭 STATUS MAFIA

Fase: ${phase}
Pemain terdaftar: ${room.players.length}
Pemain aktif: ${room.alive.length}
Suara masuk: ${Object.keys(room.votes).length}

${room.started ? "Permainan sedang berjalan." : "Menunggu permainan dimulai."}`
            });
            continue;
          }

          if (command === "stop") {
            if (!room) {
              await sock.sendMessage(jid, {
                text: "Tidak ada permainan yang aktif."
              });
              continue;
            }

            if (room.host !== sender) {
              await sock.sendMessage(jid, {
                text: "Hanya pembuat permainan yang bisa menghentikannya."
              });
              continue;
            }

            mafiaRooms.delete(jid);

            await sock.sendMessage(jid, {
              text: "🎭 Permainan Mafia dihentikan oleh host."
            });
            continue;
          }

          if (!room?.started) {
            await sock.sendMessage(jid, {
              text: "Belum ada permainan aktif. Gunakan .mafia join."
            });
            continue;
          }

          if (!room.alive.includes(sender)) {
            await sock.sendMessage(jid, {
              text: "Kamu tidak lagi menjadi pemain aktif."
            });
            continue;
          }

          if (command === "night" ||
              command === "check" ||
              command === "protect") {
            if (room.phase !== "night") {
              await sock.sendMessage(jid, {
                text: "Kemampuan hanya bisa digunakan saat malam."
              });
              continue;
            }

            if (!mentioned.length || !room.alive.includes(mentioned[0])) {
              await sock.sendMessage(jid, {
                text: "Tandai pemain aktif yang menjadi target."
              });
              continue;
            }

            const target = mentioned[0];

            if (target === sender) {
              await sock.sendMessage(jid, {
                text: "Kamu tidak bisa memilih dirimu sendiri."
              });
              continue;
            }

            const role = room.roles[sender];

            if (command === "night") {
              if (role !== "MAFIA") {
                await sock.sendMessage(jid, {
                  text: "Perintah ini hanya untuk Mafia."
                });
                continue;
              }

              if (room.nightActions.mafiaTarget) {
                await sock.sendMessage(jid, {
                  text: "Mafia sudah menentukan target malam ini."
                });
                continue;
              }

              room.nightActions.mafiaTarget = target;

              await sock.sendMessage(jid, {
                text: "🌙 Pilihan target malam sudah diterima."
              });
              continue;
            }

            if (command === "check") {
              if (role !== "DETECTIVE") {
                await sock.sendMessage(jid, {
                  text: "Perintah ini hanya untuk Detective."
                });
                continue;
              }

              if (room.nightActions.detectiveTarget) {
                await sock.sendMessage(jid, {
                  text: "Detective sudah memeriksa seseorang malam ini."
                });
                continue;
              }

              room.nightActions.detectiveTarget = target;

              await sock.sendMessage(sender, {
                text: `🔎 HASIL PEMERIKSAAN\n\nPemain yang kamu periksa adalah ${room.roles[target] === "MAFIA" ? "MAFIA" : "BUKAN MAFIA"}.`
              });
              continue;
            }

            if (command === "protect") {
              if (role !== "DOCTOR") {
                await sock.sendMessage(jid, {
                  text: "Perintah ini hanya untuk Doctor."
                });
                continue;
              }

              if (room.nightActions.doctorTarget) {
                await sock.sendMessage(jid, {
                  text: "Doctor sudah menentukan perlindungan malam ini."
                });
                continue;
              }

              room.nightActions.doctorTarget = target;

              await sock.sendMessage(jid, {
                text: "🩺 Perlindungan malam sudah diberikan."
              });
              continue;
            }
          }

          if (command === "day") {
            if (room.host !== sender) {
              await sock.sendMessage(jid, {
                text: "Hanya host yang bisa mengakhiri fase malam."
              });
              continue;
            }

            if (room.phase !== "night") {
              await sock.sendMessage(jid, {
                text: "Sekarang bukan fase malam."
              });
              continue;
            }

            const target = room.nightActions.mafiaTarget;
            const protectedPlayer = room.nightActions.doctorTarget;

            let announcement = "☀️ PAGI TIBA!\n\n";

            if (!target) {
              announcement += "Malam berlalu tanpa pilihan target Mafia.";
            } else if (target === protectedPlayer) {
              announcement += "🩺 Doctor berhasil melindungi pemain yang menjadi target. Tidak ada pemain yang tereliminasi.";
            } else {
              room.alive = room.alive.filter(p => p !== target);
              announcement += `Seorang pemain tereliminasi: @${target.split("@")[0]}`;
            }

            const winner = mafiaResult(room);

            if (winner) {
              announcement += winner === "WARGA"
                ? "\n\n🏆 WARGA MENANG!"
                : "\n\n🏆 MAFIA MENANG!";

              mafiaRooms.delete(jid);
            } else {
              room.phase = "day";
              room.votes = {};
              announcement += "\n\n☀️ Sekarang waktunya berdiskusi dan voting.\nGunakan .mafia vote @orang";
            }

            await sock.sendMessage(jid, {
              text: announcement,
              mentions: target && target !== protectedPlayer ? [target] : []
            });
            continue;
          }

          if (command === "vote") {
            if (room.phase !== "day") {
              await sock.sendMessage(jid, {
                text: "Voting hanya bisa dilakukan saat fase siang."
              });
              continue;
            }

            if (!mentioned.length || !room.alive.includes(mentioned[0])) {
              await sock.sendMessage(jid, {
                text: "Tandai pemain aktif yang ingin kamu pilih."
              });
              continue;
            }

            const target = mentioned[0];

            if (target === sender) {
              await sock.sendMessage(jid, {
                text: "Kamu tidak bisa memilih dirimu sendiri."
              });
              continue;
            }

            room.votes[sender] = target;

            const totalVotes = Object.keys(room.votes).length;

            await sock.sendMessage(jid, {
              text: `🗳️ Suara diterima!\n${totalVotes}/${room.alive.length} pemain sudah memilih.`
            });

            if (totalVotes < room.alive.length) continue;

            const counts = {};

            Object.values(room.votes).forEach(v => {
              counts[v] = (counts[v] || 0) + 1;
            });

            const highest = Math.max(...Object.values(counts));
            const winners = Object.keys(counts).filter(
              p => counts[p] === highest
            );

            let result = "🗳️ HASIL VOTING\n\n";

            if (winners.length > 1) {
              result += "Suara seri. Tidak ada pemain yang tereliminasi.";
            } else {
              const eliminated = winners[0];
              const role = room.roles[eliminated];

              room.alive = room.alive.filter(p => p !== eliminated);

              result += `Pemain terpilih: @${eliminated.split("@")[0]}\nPeran: ${role}`;
              await sock.sendMessage(jid, {
                text: result,
                mentions: [eliminated]
              });
              result = "";
            }

            room.votes = {};

            const winner = mafiaResult(room);

            if (winner) {
              result += winner === "WARGA"
                ? "\n\n🏆 WARGA MENANG!"
                : "\n\n🏆 MAFIA MENANG!";

              mafiaRooms.delete(jid);
            } else {
              room.phase = "night";
              room.nightActions = {};
              result += "\n\n🌙 Malam berikutnya dimulai.\nMafia, Detective, dan Doctor silakan menggunakan kemampuan.";
            }

            if (result) {
              await sock.sendMessage(jid, { text: result });
            } else if (!winner) {
              await sock.sendMessage(jid, {
                text: "🌙 MALAM BERIKUTNYA DIMULAI!"
              });
            }

            continue;
          }

          await sock.sendMessage(jid, {
            text: mafiaHelp()
          });
          continue;
        }

        // STICKER
        if (lower === ".stiker" || lower === ".sticker") {
          const quoted = getQuotedMessage(msg);
          const mediaMessage = msg.message?.imageMessage ? msg : quoted;

          if (!mediaMessage) {
            await sock.sendMessage(jid, {
              text: "Kirim foto dengan caption .stiker atau balas foto menggunakan .stiker."
            });
            continue;
          }

          const buffer = await downloadMediaMessage(
            mediaMessage,
            "buffer",
            {},
            { logger: P({ level: "silent" }) }
          );

          const sticker = await sharp(buffer)
            .resize(512, 512, {
              fit: "contain",
              background: { r: 0, g: 0, b: 0, alpha: 0 }
            })
            .webp()
            .toBuffer();

          await sock.sendMessage(jid, { sticker });
          continue;
        }

        // AUDIO MENJADI PESAN SUARA
        if (lower === ".audio") {
          const quoted = getQuotedMessage(msg);
          const mediaMessage = msg.message?.audioMessage ? msg : quoted;

          if (!mediaMessage) {
            await sock.sendMessage(jid, {
              text: "Balas pesan audio dengan .audio."
            });
            continue;
          }

          const audioInfo = mediaMessage.message?.audioMessage;

          if (!audioInfo) {
            await sock.sendMessage(jid, {
              text: "Pesan yang dibalas bukan audio."
            });
            continue;
          }

          const buffer = await downloadMediaMessage(
            mediaMessage,
            "buffer",
            {},
            { logger: P({ level: "silent" }) }
          );

          await sock.sendMessage(jid, {
            audio: buffer,
            mimetype: audioInfo.mimetype || "audio/ogg",
            ptt: true
          });
          continue;
        }

        // AI GEMINI
        const question = text.startsWith(".ai ")
          ? text.slice(4).trim()
          : text;

        if (!question) continue;

        const answer = await askAI(jid, question);

        await sock.sendMessage(jid, { text: answer });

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
