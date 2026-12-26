import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason
} from '@whiskeysockets/baileys';

import pino from 'pino';
import fs from 'node:fs';
import path from 'node:path';

const AUTH_DIR = process.env.AUTH_DIR || './auth_info';
const DATA_DIR = process.env.DATA_DIR || './data';
const WHATSAPP_NUMBER = (process.env.WHATSAPP_NUMBER || '').replace(/\D/g, '');
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';
const PREFIX = '.';

const DB_FILE = path.join(DATA_DIR, 'ian-ai-data.json');

fs.mkdirSync(AUTH_DIR, { recursive: true });
fs.mkdirSync(DATA_DIR, { recursive: true });

let db = { users: {}, groups: {} };

try {
  if (fs.existsSync(DB_FILE)) {
    db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  }
} catch {
  console.log('Database dibuat ulang.');
}

function saveDB() {
  fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
}

function getUser(jid) {
  db.users[jid] ||= {
    history: [],
    balance: 100,
    level: 1,
    xp: 0,
    lastDaily: 0
  };

  return db.users[jid];
}

function getGroup(jid) {
  db.groups[jid] ||= {
    antilink: false,
    welcome: false
  };

  return db.groups[jid];
}

async function askGemini(jid, prompt) {
  if (!GEMINI_API_KEY) {
    return 'API Gemini belum dipasang di Railway Variables.';
  }

  const user = getUser(jid);

  user.history.push({
    role: 'user',
    parts: [{ text: prompt }]
  });

  user.history = user.history.slice(-16);

  try {
    const response = await fetch(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': GEMINI_API_KEY
        },
        body: JSON.stringify({
          systemInstruction: {
            parts: [{
              text: 'Kamu adalah IAN AI, asisten WhatsApp yang cerdas, ramah, natural, dan membantu. Jawab dengan bahasa pengguna.'
            }]
          },
          contents: user.history,
          generationConfig: {
            temperature: 0.8,
            maxOutputTokens: 2048
          }
        })
      }
    );

    const data = await response.json();

    if (!response.ok) {
      user.history.pop();
      return 'Gemini sedang bermasalah. Coba lagi nanti.';
    }

    const answer =
      data.candidates?.[0]?.content?.parts
        ?.map(p => p.text || '')
        .join('') || 'AI belum menghasilkan jawaban.';

    user.history.push({
      role: 'model',
      parts: [{ text: answer }]
    });

    saveDB();
    return answer;

  } catch {
    user.history.pop();
    return 'Tidak dapat terhubung ke Gemini.';
  }
}

const MENU = `
╭━━━〔 IAN AI MULTIBOT 〕━━━
│
│ 🤖 AI CHAT
│ .ai <pertanyaan>
│ reset ai
│
│ 🎮 GAME
│ .tebak
│ .mathgame
│ .slot
│ .suit
│
│ 💰 EKONOMI
│ .profile
│ .daily
│ .balance
│ .transfer
│ .leaderboard
│
│ 🛠 TOOLS
│ .ping
│ .menu
│ .quote
│ .math
│
│ 👥 GRUP
│ .tagall
│ .hidetag
│ .groupinfo
│ .link
│ .kick
│ .promote
│ .demote
│ .open
│ .close
│
╰━━━━━━━━━━━━━━━━━━━
IAN AI MULTIBOT
`;
