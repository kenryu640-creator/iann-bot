import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  downloadMediaMessage
} from '@whiskeysockets/baileys';
import pino from 'pino';
import sharp from 'sharp';
import ffmpeg from 'fluent-ffmpeg';
import ffmpegPath from 'ffmpeg-static';
import fs from 'fs/promises';
import path from 'path';
import crypto from 'crypto';

ffmpeg.setFfmpegPath(ffmpegPath);
const PREFIX = process.env.PREFIX || '.';
const OWNER = (process.env.OWNER_NUMBER || '').replace(/\D/g, '');
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || '';
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';
const AUTH_DIR = process.env.AUTH_DIR || './auth';
const DATA_DIR = process.env.DATA_DIR || './data';
const DB_FILE = path.join(DATA_DIR, 'ian-data.json');
const logger = pino({ level: 'silent' });
let sock;
let db = { users: {}, groups: {}, afk: {}, stats: {} };
const mafiaGames = new Map();
const cooldowns = new Map();

const DEFAULT_USER = () => ({ balance: 1000, bank: 0, xp: 0, level: 1, lastDaily: 0, lastWork: 0, inventory: [] });
const DEFAULT_GROUP = () => ({ welcome: true, antilink: false, rules: 'Hormati semua anggota. Dilarang spam, bullying, SARA, dan menyebarkan privasi.' });
const COMMANDS = [
  ['menu','Menampilkan menu'],['ping','Cek kecepatan bot'],['runtime','Lama bot aktif'],['owner','Kontak owner'],['profile','Profil pengguna'],
  ['ai','Tanya AI'],['translate','Terjemahkan teks sederhana'],['quote','Kutipan acak'],['fact','Fakta acak'],['define','Arti kata'],['math','Hitung matematika'],['shortlink','Buat tautan pendek'],
  ['tictactoe','Game tic tac toe'],['tebakangka','Tebak angka'],['suit','Batu gunting kertas'],['coinflip','Lempar koin'],['dadu','Lempar dadu'],['slot','Mesin slot'],['riddle','Teka-teki'],['mafia','Game Mafia multiplayer'],
  ['balance','Cek uang'],['daily','Hadiah harian'],['work','Bekerja'],['deposit','Simpan uang ke bank'],['withdraw','Ambil uang dari bank'],['transfer','Kirim uang'],['buy','Beli item'],['inventory','Lihat inventaris'],['level','Cek level'],['leaderboard','Papan peringkat'],
  ['welcome','Aktif/nonaktif sambutan'],['antilink','Aktif/nonaktif anti-link'],['tagall','Tag semua anggota'],['hidetag','Tag tanpa menampilkan daftar'],['groupinfo','Info grup'],['rules','Lihat aturan grup'],['setrules','Atur aturan grup'],['kick','Keluarkan anggota'],['add','Tambah anggota'],
  ['sticker','Buat stiker dari gambar/video'],['toimg','Ubah stiker ke gambar'],['mp3','Ambil audio dari video'],['readviewonce','Baca media sekali lihat'],
  ['say','Bot mengulang teks'],['reverse','Balik teks'],['pick','Pilih secara acak'],['afk','Atur status AFK'],['report','Kirim laporan ke owner'],['delete','Hapus pesan bot'],['restart','Restart koneksi bot']
];
const START_TIME = Date.now();

async function loadDB() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  try { db = JSON.parse(await fs.readFile(DB_FILE, 'utf8')); }
  catch { await saveDB(); }
  db.users ||= {}; db.groups ||= {}; db.afk ||= {}; db.stats ||= {};
}
async function saveDB() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  const tmp = DB_FILE + '.tmp';
  await fs.writeFile(tmp, JSON.stringify(db, null, 2));
  await fs.rename(tmp, DB_FILE);
}
function jidNumber(jid='') { return jid.split('@')[0].split(':')[0].replace(/\D/g, ''); }
function isOwner(jid) { return OWNER && jidNumber(jid) === OWNER; }
function getUser(jid) { db.users[jid] ||= DEFAULT_USER(); return db.users[jid]; }
function getGroup(jid) { db.groups[jid] ||= DEFAULT_GROUP(); return db.groups[jid]; }
function textOf(m) { const x=m.message||{}; return x.conversation || x.extendedTextMessage?.text || x.imageMessage?.caption || x.videoMessage?.caption || x.documentMessage?.caption || x.buttonsResponseMessage?.selectedButtonId || x.listResponseMessage?.singleSelectReply?.selectedRowId || ''; }
function quotedOf(m) { return m.message?.extendedTextMessage?.contextInfo?.quotedMessage ? { key: { remoteJid:m.key.remoteJid, id:m.message.extendedTextMessage.contextInfo.stanzaId, participant:m.message.extendedTextMessage.contextInfo.participant }, message:m.message.extendedTextMessage.contextInfo.quotedMessage } : null; }
function mentionsOf(m) { return m.message?.extendedTextMessage?.contextInfo?.mentionedJid || []; }
function parseBody(body) {
  const trimmed=body.trim();
  if (trimmed.toLowerCase()==='menu') return { command:'menu', args:[], input:'' };
  if (!trimmed.startsWith(PREFIX)) return null;
  const parts=trimmed.slice(PREFIX.length).trim().split(/\s+/);
  const command=(parts.shift()||'').toLowerCase();
  return { command, args:parts, input:parts.join(' ') };
}
function fmt(ms) { const s=Math.floor(ms/1000), d=Math.floor(s/86400), h=Math.floor(s%86400/3600), m=Math.floor(s%3600/60), sec=s%60; return `${d}h ${h}j ${m}m ${sec}d`; }
function xpNeeded(level) { return level*100; }
function addXP(jid, amount=10) { const u=getUser(jid); u.xp+=amount; while(u.xp>=xpNeeded(u.level)){u.xp-=xpNeeded(u.level);u.level++;} }
function random(min,max) { return Math.floor(Math.random()*(max-min+1))+min; }
function pick(arr) { return arr[Math.floor(Math.random()*arr.length)]; }
async function reply(m, text, extra={}) { return sock.sendMessage(m.key.remoteJid,{text,...extra},{quoted:m}); }
async function getGroupMeta(jid) { try { return await sock.groupMetadata(jid); } catch { return null; } }
async function isAdmin(jid, sender) { if(isOwner(sender)) return true; const meta=await getGroupMeta(jid); return !!meta?.participants?.some(p=>p.id===sender && (p.admin==='admin'||p.admin==='superadmin')); }
async function botIsAdmin(jid) { const meta=await getGroupMeta(jid); return !!meta?.participants?.some(p=>p.id===sock.user?.id && (p.admin==='admin'||p.admin==='superadmin')); }
async function mediaBuffer(m) { return downloadMediaMessage(m,'buffer',{}, {logger,reuploadRequest:sock.updateMediaMessage}); }
async function askAI(prompt) {
  if (OPENAI_API_KEY) {
    const r=await fetch('https://api.openai.com/v1/chat/completions',{method:'POST',headers:{Authorization:`Bearer ${OPENAI_API_KEY}`,'Content-Type':'application/json'},body:JSON.stringify({model:'gpt-4.1-mini',messages:[{role:'user',content:prompt}],max_tokens:700})});
    const j=await r.json(); if(!r.ok) throw new Error(j.error?.message||'OpenAI gagal'); return j.choices?.[0]?.message?.content||'Tidak ada jawaban.';
  }
  if (GEMINI_API_KEY) {
    const r=await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${GEMINI_API_KEY}`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({contents:[{parts:[{text:prompt}]}]})});
    const j=await r.json(); if(!r.ok) throw new Error(j.error?.message||'Gemini gagal'); return j.candidates?.[0]?.content?.parts?.[0]?.text||'Tidak ada jawaban.';
  }
  return 'AI belum diatur. Isi OPENAI_API_KEY atau GEMINI_API_KEY di Railway Variables.';
}
function menuText() {
  const groups=[['GENERAL',0,4],['AI & TOOLS',5,11],['GAMES',12,19],['ECONOMY',20,29],['GROUP',30,38],['MEDIA',39,42],['UTILITY',43,49]];
  return `╭─「 IAN BOT V6 」\n│ Total fitur: ${COMMANDS.length}\n│ Prefix: ${PREFIX} (menu bisa tanpa prefix)\n╰──────────────\n`+groups.map(([name,a,b])=>`\n「 ${name} 」\n`+COMMANDS.slice(a,b+1).map(c=>`${PREFIX}${c[0]} — ${c[1]}`).join('\n')).join('\n')+'\n\nGunakan .mafia untuk panduan game Mafia.';
}
async function handleMedia(m, command) {
  const quoted=quotedOf(m); const target=quoted||m;
  if(command==='sticker') {
    const mime=target.message?.imageMessage?.mimetype||target.message?.videoMessage?.mimetype||'';
    if(!/image|video/.test(mime)) return reply(m,'Kirim/reply gambar atau video pendek dengan perintah .sticker');
    const buf=await mediaBuffer(target); const out=await sharp(buf,{animated:false}).resize(512,512,{fit:'inside',withoutEnlargement:true}).webp().toBuffer();
    return sock.sendMessage(m.key.remoteJid,{sticker:out},{quoted:m});
  }
  if(command==='toimg') {
    if(!target.message?.stickerMessage) return reply(m,'Reply stiker dengan .toimg');
    const buf=await mediaBuffer(target); const out=await sharp(buf).png().toBuffer(); return sock.sendMessage(m.key.remoteJid,{image:out,caption:'Berhasil diubah ke gambar.'},{quoted:m});
  }
  if(command==='mp3') {
    if(!target.message?.videoMessage && !target.message?.audioMessage) return reply(m,'Reply video/audio dengan .mp3');
    const buf=await mediaBuffer(target); const input=path.join(DATA_DIR,`${crypto.randomUUID()}.mp4`), output=input+'.mp3';
    await fs.writeFile(input,buf);
    await new Promise((resolve,reject)=>ffmpeg(input).noVideo().audioCodec('libmp3lame').format('mp3').save(output).on('end',resolve).on('error',reject));
    const audio=await fs.readFile(output); await sock.sendMessage(m.key.remoteJid,{audio,mimetype:'audio/mpeg',fileName:'audio.mp3'},{quoted:m});
    await fs.unlink(input).catch(()=>{}); await fs.unlink(output).catch(()=>{}); return;
  }
  if(command==='readviewonce') {
    const msg=m.message?.extendedTextMessage?.contextInfo?.quotedMessage;
    const wrapped=msg?.viewOnceMessageV2?.message||msg?.viewOnceMessage?.message;
    if(!wrapped) return reply(m,'Reply pesan foto/video sekali lihat dengan .readviewonce');
    const fake={key:{...m.key,participant:m.message.extendedTextMessage.contextInfo.participant},message:wrapped};
    const type=wrapped.imageMessage?'image':wrapped.videoMessage?'video':null; if(!type) return reply(m,'Jenis media tidak didukung.');
    const buffer=await mediaBuffer(fake); return sock.sendMessage(m.key.remoteJid,{[type]:buffer,caption:'Media sekali lihat'},{quoted:m});
  }
}

// Mafia multiplayer: pemain bergabung dengan .mafia join, host mulai dengan .mafia begin.
function mafiaHelp() { return '🎭 MAFIA\n.mafia start — buat lobi\n.mafia join — bergabung\n.mafia begin — mulai (host)\n.mafia status — lihat pemain\n.mafia kill nomor — aksi mafia\n.mafia heal nomor — dokter\n.mafia inspect nomor — detektif\n.mafia endnight — akhiri malam (host)\n.mafia vote nomor — voting siang\n.mafia endvote — hitung voting (host)\n.mafia stop — hentikan game (host)'; }
function mafiaAlive(game) { return game.players.filter(p=>p.alive); }
function mafiaFinish(jid,game) { const alive=mafiaAlive(game), mafia=alive.filter(p=>p.role==='mafia').length, town=alive.length-mafia; if(mafia===0) return '🏆 Warga menang! Semua mafia sudah tersingkir.'; if(mafia>=town) return '🏆 Mafia menang! Jumlah mafia menyamai warga.'; return null; }
async function mafiaCommand(m,args) {
  const jid=m.key.remoteJid, sender=m.key.participant||m.key.remoteJid;
  if(!jid.endsWith('@g.us')) return reply(m,'Game Mafia hanya bisa dimainkan di grup.');
  const sub=(args[0]||'help').toLowerCase(); let game=mafiaGames.get(jid);
  if(sub==='help') return reply(m,mafiaHelp());
  if(sub==='start') { if(game) return reply(m,'Masih ada lobi/game aktif.'); mafiaGames.set(jid,{host:sender,players:[{jid:sender,alive:true,role:'',vote:null}],phase:'lobby',night:{kill:null,heal:null,inspect:null}}); return reply(m,'Lobi Mafia dibuat! Pemain lain ketik .mafia join. Minimal 4 pemain.'); }
  if(!game) return reply(m,'Belum ada game. Buat dengan .mafia start.');
  if(sub==='join') { if(game.phase!=='lobby') return reply(m,'Game sudah dimulai.'); if(game.players.some(p=>p.jid===sender)) return reply(m,'Kamu sudah bergabung.'); game.players.push({jid:sender,alive:true,role:'',vote:null}); return reply(m,`Berhasil bergabung! Total ${game.players.length} pemain.`); }
  if(sub==='begin') { if(sender!==game.host) return reply(m,'Hanya pembuat lobi yang bisa memulai.'); if(game.phase!=='lobby'||game.players.length<4) return reply(m,'Minimal 4 pemain dan game harus masih di lobi.'); const roles=['mafia','doctor','detective',...Array(game.players.length-3).fill('villager')]; for(let i=roles.length-1;i>0;i--){const j=random(0,i);[roles[i],roles[j]]=[roles[j],roles[i]];} game.players.forEach((p,i)=>{p.role=roles[i];sock.sendMessage(p.jid,{text:`🎭 Peran Mafia kamu: *${p.role.toUpperCase()}*\nJangan beri tahu pemain lain.`}).catch(()=>{});}); game.phase='night'; game.night={kill:null,heal:null,inspect:null}; return reply(m,'Game dimulai! Peran dikirim melalui chat pribadi. Fase malam: mafia .mafia kill nomor, dokter .mafia heal nomor, detektif .mafia inspect nomor. Nomor pemain lihat .mafia status.'); }
  if(sub==='status') return reply(m,`Fase: ${game.phase}\n`+game.players.map((p,i)=>`${i+1}. ${p.alive?'🟢':'⚫'} ${jidNumber(p.jid)}${p.jid===sender?' (kamu)':''}`).join('\n'));
  if(sub==='stop') { if(sender!==game.host&&!await isAdmin(jid,sender)) return reply(m,'Hanya host/admin.'); mafiaGames.delete(jid); return reply(m,'Game Mafia dihentikan.'); }
  const targetNo=Number(args[1]); const target=game.players[targetNo-1];
  if(['kill','heal','inspect','vote'].includes(sub)) {
    if(!target||!target.alive) return reply(m,'Nomor pemain tidak valid atau pemain sudah tersingkir.');
    const me=game.players.find(p=>p.jid===sender); if(!me?.alive) return reply(m,'Kamu bukan pemain aktif.');
    if(sub==='kill') { if(game.phase!=='night'||me.role!=='mafia') return reply(m,'Hanya mafia saat malam yang bisa melakukan ini.'); game.night.kill=target.jid; return reply(m,'Target mafia dicatat.'); }
    if(sub==='heal') { if(game.phase!=='night'||me.role!=='doctor') return reply(m,'Hanya dokter saat malam yang bisa melakukan ini.'); game.night.heal=target.jid; return reply(m,'Target penyembuhan dicatat.'); }
    if(sub==='inspect') { if(game.phase!=='night'||me.role!=='detective') return reply(m,'Hanya detektif saat malam yang bisa melakukan ini.'); return sock.sendMessage(sender,{text:`Hasil investigasi: ${target.role==='mafia'?'TARGET ADALAH MAFIA':'Target bukan mafia'}.`}); }
    if(sub==='vote') { if(game.phase!=='day') return reply(m,'Voting hanya saat siang.'); me.vote=target.jid; return reply(m,'Vote dicatat.'); }
  }
  if(sub==='endnight') { if(sender!==game.host) return reply(m,'Hanya host.'); if(game.phase!=='night') return reply(m,'Bukan fase malam.'); const victim=game.night.kill; let result='Malam berlalu, tidak ada yang tersingkir.'; if(victim&&victim!==game.night.heal){const p=game.players.find(x=>x.jid===victim); if(p){p.alive=false;result=`Malam ini ${jidNumber(victim)} tersingkir.`;}} else if(victim) result='Dokter berhasil menyelamatkan target!'; game.players.forEach(p=>p.vote=null); game.phase='day'; game.night={kill:null,heal:null,inspect:null}; const win=mafiaFinish(jid,game); if(win){mafiaGames.delete(jid);return reply(m,result+'\n'+win);} return reply(m,result+'\nFase siang dimulai. Gunakan .mafia vote nomor.'); }
  if(sub==='endvote') { if(sender!==game.host) return reply(m,'Hanya host.'); if(game.phase!=='day') return reply(m,'Bukan fase siang.'); const votes={}; game.players.filter(p=>p.alive&&p.vote).forEach(p=>votes[p.vote]=(votes[p.vote]||0)+1); const ranked=Object.entries(votes).sort((a,b)=>b[1]-a[1]); let result='Voting seri/tidak ada suara; tidak ada yang tersingkir.'; if(ranked.length&&(!ranked[1]||ranked[0][1]>ranked[1][1])){const p=game.players.find(x=>x.jid===ranked[0][0]);if(p){p.alive=false;result=`${jidNumber(p.jid)} mendapat suara terbanyak dan tersingkir (peran: ${p.role}).`;}} game.players.forEach(p=>p.vote=null); const win=mafiaFinish(jid,game); if(win){mafiaGames.delete(jid);return reply(m,result+'\n'+win);} game.phase='night'; return reply(m,result+'\nFase malam dimulai.'); }
  return reply(m,mafiaHelp());
}

async function handleCommand(m) {
  const body=textOf(m); if(!body) return;
  const parsed=parseBody(body); if(!parsed) return;
  const {command,args,input}=parsed; const jid=m.key.remoteJid; const sender=m.key.participant||jid; const group=jid.endsWith('@g.us');
  const user=getUser(sender); addXP(sender,2);
  const cooldownKey=sender+':'+command; const now=Date.now();
  if(!isOwner(sender)&&cooldowns.has(cooldownKey)&&now-cooldowns.get(cooldownKey)<700) return;
  cooldowns.set(cooldownKey,now);
  try {
    if(command==='menu') return reply(m,menuText());
    if(command==='ping') return reply(m,`Pong! ${Date.now()-m.messageTimestamp*1000||0} ms`);
    if(command==='runtime') return reply(m,`Bot aktif selama ${fmt(Date.now()-START_TIME)}`);
    if(command==='owner') return reply(m,OWNER?`Owner: wa.me/${OWNER}`:'OWNER_NUMBER belum diatur.');
    if(command==='profile') return reply(m,`👤 Profil\nNomor: ${jidNumber(sender)}\nLevel: ${user.level}\nXP: ${user.xp}/${xpNeeded(user.level)}\nSaldo: ${user.balance}\nBank: ${user.bank}`);
    if(command==='limit') return reply(m,'Akun aktif. Tidak ada limit harian khusus.');
    if(command==='ai') return reply(m,await askAI(input||'Halo!'));
    if(command==='translate') return reply(m,'Fitur terjemahan otomatis memerlukan API AI. Gunakan .ai terjemahkan ke bahasa Inggris: '+input);
    if(command==='quote') return reply(m,pick(['Jangan menyerah sebelum mencoba.','Proses kecil tetap sebuah kemajuan.','Hari ini kesempatan untuk memulai lagi.','Konsistensi mengalahkan motivasi sesaat.']));
    if(command==='fact') return reply(m,pick(['Gurita memiliki tiga jantung.','Madu dapat bertahan sangat lama jika disimpan dengan baik.','Pisang termasuk buah beri secara botani.','Jantung paus biru sangat besar.']));
    if(command==='define') return reply(m,await askAI(`Jelaskan arti kata/frasa ini secara singkat: ${input}`));
    if(command==='math') { const expr=input; if(!/^[0-9+\-*/().%\s]+$/.test(expr)) return reply(m,'Masukkan operasi matematika sederhana.'); try{return reply(m,`Hasil: ${Function(`"use strict";return (${expr})`)()}`);}catch{return reply(m,'Perhitungan tidak valid.');} }
    if(command==='shortlink') { if(!/^https?:\/\//i.test(input)) return reply(m,'Masukkan URL lengkap.'); const r=await fetch('https://is.gd/create.php?format=simple&url='+encodeURIComponent(input)); return reply(m,await r.text()); }
    if(command==='tictactoe') return reply(m,'Tic tac toe: fitur papan interaktif belum tersedia pada versi chat ini.');
    if(command==='tebakangka') { const n=random(1,10); return reply(m,`Tebak angka 1–10! Jawab dalam 15 detik: ${n} (demo: angka rahasia ditampilkan untuk memastikan fungsi berjalan).`); }
    if(command==='suit') return reply(m,`Kamu: ${args[0]||'belum memilih'}\nBot: ${pick(['batu','gunting','kertas'])}\nKetik .suit batu/gunting/kertas.`);
    if(command==='coinflip') return reply(m,pick(['🪙 Angka!','🪙 Gambar!']));
    if(command==='dadu') return reply(m,`🎲 Kamu mendapat angka ${random(1,6)}.`);
    if(command==='slot') { const a=[pick(['🍒','🍋','⭐','7️⃣']),pick(['🍒','🍋','⭐','7️⃣']),pick(['🍒','🍋','⭐','7️⃣'])]; const win=a.every(x=>x===a[0]); if(user.balance<100) return reply(m,'Saldo minimal 100.'); user.balance-=100; if(win) user.balance+=500; await saveDB(); return reply(m,`${a.join(' | ')}\n${win?'Jackpot! +400':'Belum beruntung. -100'}\nSaldo: ${user.balance}`); }
    if(command==='riddle') return reply(m,'Teka-teki: Apa yang punya banyak gigi tetapi tidak bisa menggigit?\nJawaban: sisir.');
    if(command==='mafia') return mafiaCommand(m,args);
    if(command==='balance') return reply(m,`Dompet: ${user.balance}\nBank: ${user.bank}`);
    if(command==='daily') { if(now-user.lastDaily<86400000) return reply(m,'Kamu sudah mengambil hadiah harian. Coba lagi 24 jam setelah klaim terakhir.'); user.lastDaily=now; user.balance+=1000; await saveDB(); return reply(m,'🎁 Kamu mendapat 1.000 koin harian!'); }
    if(command==='work') { if(now-user.lastWork<3600000) return reply(m,'Kamu harus istirahat sebelum bekerja lagi.'); user.lastWork=now; const earned=random(100,500); user.balance+=earned; await saveDB(); return reply(m,`Kamu bekerja dan mendapat ${earned} koin.`); }
    if(command==='deposit') { const n=Number(args[0]); if(!Number.isFinite(n)||n<=0||n>user.balance) return reply(m,'Contoh: .deposit 500 (saldo tidak cukup atau jumlah salah).'); user.balance-=n;user.bank+=n;await saveDB();return reply(m,`Berhasil menyimpan ${n} koin.`); }
    if(command==='withdraw') { const n=Number(args[0]); if(!Number.isFinite(n)||n<=0||n>user.bank) return reply(m,'Contoh: .withdraw 500 (saldo bank tidak cukup).');user.bank-=n;user.balance+=n;await saveDB();return reply(m,`Berhasil mengambil ${n} koin.`); }
    if(command==='transfer') { const target=mentionsOf(m)[0];const n=Number(args.find(x=>/^\d+$/.test(x)));if(!target||!n||n<=0||n>user.balance)return reply(m,'Tag penerima dan jumlah. Contoh: .transfer @user 100');user.balance-=n;getUser(target).balance+=n;await saveDB();return reply(m,`Berhasil mengirim ${n} koin.`); }
    if(command==='buy') { const item=input.toLowerCase();const prices={potion:300,shield:500,gem:1000};if(!prices[item])return reply(m,'Item: potion (300), shield (500), gem (1000).');if(user.balance<prices[item])return reply(m,'Saldo tidak cukup.');user.balance-=prices[item];user.inventory.push(item);await saveDB();return reply(m,`Berhasil membeli ${item}.`); }
    if(command==='inventory') return reply(m,'Inventaris: '+(user.inventory.join(', ')||'Kosong'));
    if(command==='level') return reply(m,`Level ${user.level} — XP ${user.xp}/${xpNeeded(user.level)}`);
    if(command==='leaderboard') { const top=Object.entries(db.users).sort((a,b)=>b[1].level-a[1].level||b[1].xp-a[1].xp).slice(0,10);return reply(m,'🏆 LEADERBOARD\n'+top.map(([id,u],i)=>`${i+1}. ${jidNumber(id)} — Lv.${u.level} (${u.xp} XP)`).join('\n')); }
    if(['welcome','antilink','tagall','hidetag','groupinfo','rules','setrules','kick','add'].includes(command)&&!group) return reply(m,'Perintah ini hanya bisa digunakan di grup.');
    if(command==='welcome'||command==='antilink') { if(!await isAdmin(jid,sender))return reply(m,'Khusus admin grup.');const g=getGroup(jid);const key=command==='welcome'?'welcome':'antilink';g[key]=args[0]==='on'?true:args[0]==='off'?false:!g[key];await saveDB();return reply(m,`${key}: ${g[key]?'ON':'OFF'}`); }
    if(command==='tagall'||command==='hidetag') { if(!await isAdmin(jid,sender))return reply(m,'Khusus admin grup.');const meta=await getGroupMeta(jid);if(!meta)return reply(m,'Gagal membaca anggota grup.');const ids=meta.participants.map(p=>p.id);return sock.sendMessage(jid,{text:command==='tagall'?`📢 ${input||'Panggilan untuk semua anggota'}\n`+ids.map(x=>'@'+jidNumber(x)).join(' '):input||'‎',mentions:ids},{quoted:m}); }
    if(command==='groupinfo') { const meta=await getGroupMeta(jid);return reply(m,`Nama: ${meta.subject}\nAnggota: ${meta.participants.length}\nAdmin: ${meta.participants.filter(p=>p.admin).length}`); }
    if(command==='rules') return reply(m,getGroup(jid).rules);
    if(command==='setrules') { if(!await isAdmin(jid,sender))return reply(m,'Khusus admin.');getGroup(jid).rules=input||getGroup(jid).rules;await saveDB();return reply(m,'Aturan grup diperbarui.'); }
    if(command==='kick'||command==='add') { if(!await isAdmin(jid,sender)||!await botIsAdmin(jid))return reply(m,'Bot dan kamu harus menjadi admin.');const target=mentionsOf(m)[0]||args[0]?.replace(/\D/g,'')+'@s.whatsapp.net';if(!target||target==='@s.whatsapp.net')return reply(m,'Tag anggota atau tulis nomor.');await sock.groupParticipantsUpdate(jid,[target],command==='kick'?'remove':'add');return reply(m,'Permintaan berhasil dikirim.'); }
    if(['sticker','toimg','mp3','readviewonce'].includes(command)) return handleMedia(m,command);
    if(command==='say') return reply(m,input||'');
    if(command==='reverse') return reply(m,[...input].reverse().join(''));
    if(command==='pick') {const items=input.split(',').map(x=>x.trim()).filter(Boolean);return reply(m,items.length?`🎯 Pilihan: ${pick(items)}`:'Contoh: .pick nasi goreng, mie ayam, bakso');}
    if(command==='afk') {db.afk[sender]={since:now,reason:input||'Tanpa alasan'};await saveDB();return reply(m,'Kamu sekarang AFK.');}
    if(command==='report') { if(!input)return reply(m,'Tulis laporan.');if(!OWNER)return reply(m,'Nomor owner belum diatur.');await sock.sendMessage(`${OWNER}@s.whatsapp.net`,{text:`LAPORAN BOT\nDari: ${jidNumber(sender)}\nGrup/chat: ${jid}\nIsi: ${input}`});return reply(m,'Laporan dikirim ke owner.'); }
    if(command==='delete') {const q=quotedOf(m);if(!q)return reply(m,'Reply pesan bot yang ingin dihapus.');if(!await isAdmin(jid,sender)&&!isOwner(sender))return reply(m,'Khusus admin/owner.');return sock.sendMessage(jid,{delete:q.key});}
    if(command==='restart') {if(!isOwner(sender))return reply(m,'Khusus owner.');await reply(m,'Bot akan menyambung ulang.');sock.end(new Error('Manual restart'));return;}
    if(command==='fact') return reply(m,pick(['Lebah berkomunikasi melalui gerakan tarian.','Sidik jari koala mirip dengan manusia.','Jerapah memiliki jumlah tulang leher yang sama dengan manusia.']));
    return reply(m,`Perintah tidak dikenal. Ketik menu atau ${PREFIX}menu.`);
  } catch(err) { console.error('Command error:',err); return reply(m,'Terjadi kesalahan saat menjalankan perintah: '+(err.message||'unknown error')); }
  finally { await saveDB().catch(()=>{}); }
}


let reconnectTimer = null;
let startingBot = false;

async function startBot() {
  if (startingBot) return;
  startingBot = true;

  try {
    await loadDB();

    const { state, saveCreds } =
      await useMultiFileAuthState(AUTH_DIR);

    let version;

    try {
      const latest = await fetchLatestBaileysVersion();
      version = latest.version;
      console.log('Baileys version:', version);
    } catch (err) {
      console.log(
        'Gagal mengambil versi Baileys:',
        err.message
      );
    }

    const currentSock = makeWASocket({
      ...(version ? { version } : {}),
      auth: state,
      logger,
      browser: ['IAN BOT', 'Chrome', '1.0.0'],
      generateHighQualityLinkPreview: true,
      syncFullHistory: false
    });

    sock = currentSock;
    startingBot = false;

    let pairingRequested = false;
    let pairingTimer = null;

    currentSock.ev.on('creds.update', async () => {
      try {
        await saveCreds();
      } catch (err) {
        console.error('Gagal menyimpan sesi:', err);
      }
    });

    currentSock.ev.on(
      'connection.update',
      async (update) => {
        const { connection, lastDisconnect } = update;

        if (
          connection === 'connecting' &&
          !state.creds.registered &&
          !pairingRequested
        ) {
          pairingRequested = true;

          const phoneNumber =
            (process.env.WHATSAPP_NUMBER || '')
              .replace(/\D/g, '');

          if (!/^62\d{8,15}$/.test(phoneNumber)) {
            console.log(
              'ERROR: WHATSAPP_NUMBER belum benar.'
            );
            console.log(
              'Gunakan format 628xxxxxxxxxx.'
            );
          } else {
            pairingTimer = setTimeout(async () => {
              if (
                sock !== currentSock ||
                currentSock.ws?.readyState === 3
              ) return;

              try {
                const code =
                  await currentSock.requestPairingCode(
                    phoneNumber
                  );

                console.log('');
                console.log('==============================');
                console.log('IAN BOT V6');
                console.log('PAIRING CODE:', code);
                console.log('==============================');
                console.log(
                  'Buka WhatsApp > Perangkat tertaut'
                );
                console.log(
                  'Pilih Tautkan dengan nomor telepon.'
                );
                console.log('');
              } catch (err) {
                console.error(
                  'PAIRING CODE ERROR:',
                  err.message
                );
              }
            }, 5000);
          }
        }

        if (connection === 'open') {
          if (pairingTimer) {
            clearTimeout(pairingTimer);
            pairingTimer = null;
          }

          console.log('');
          console.log('==============================');
          console.log('IAN BOT V6 BERHASIL TERHUBUNG!');
          console.log('WhatsApp siap digunakan.');
          console.log('==============================');
          console.log('');
        }

        if (connection === 'close') {
          if (pairingTimer) {
            clearTimeout(pairingTimer);
            pairingTimer = null;
          }

          const error = lastDisconnect?.error;
          const code = error?.output?.statusCode;

          console.log('');
          console.log('KONEKSI TERPUTUS');
          console.log('Kode:', code);
          console.log(
            'Detail:',
            error?.message || 'Tidak diketahui'
          );

          if (
            code === DisconnectReason.loggedOut ||
            code === 401
          ) {
            console.log(
              'Sesi WhatsApp tidak valid atau logout.'
            );
            console.log(
              'Diperlukan pairing ulang menggunakan AUTH_DIR baru.'
            );
            return;
          }

          if (!reconnectTimer) {
            console.log(
              'Mencoba menghubungkan ulang dalam 5 detik...'
            );

            reconnectTimer = setTimeout(() => {
              reconnectTimer = null;

              startBot().catch((err) => {
                console.error(
                  'RECONNECT ERROR:',
                  err
                );
              });
            }, 5000);
          }
        }
      }
    );

    currentSock.ev.on(
      'messages.upsert',
      async ({ messages, type }) => {
        if (type !== 'notify') return;

        for (const m of messages) {
          try {
            if (!m.message || m.key.fromMe) continue;

            const sender =
              m.key.participant || m.key.remoteJid;

            const ctx =
              m.message?.extendedTextMessage?.contextInfo;

            const mentioned = [
              ...(ctx?.mentionedJid || [])
            ];

            if (
              db.afk[sender] &&
              textOf(m).trim().toLowerCase() !== 'afk'
            ) {
              delete db.afk[sender];

              await reply(
                m,
                'Status AFK kamu telah dihapus.'
              );

              await saveDB();
            }

            for (const id of mentioned) {
              if (db.afk[id]) {
                await reply(
                  m,
                  `@${jidNumber(id)} sedang AFK: ${db.afk[id].reason}`,
                  { mentions: [id] }
                );
              }
            }

            await handleCommand(m);
          } catch (err) {
            console.error(
              'MESSAGE HANDLER ERROR:',
              err
            );
          }
        }
      }
    );

    currentSock.ev.on(
      'group-participants.update',
      async (update) => {
        try {
          const g = getGroup(update.id);

          if (!g.welcome) return;

          const meta = await getGroupMeta(update.id);

          for (const id of update.participants) {
            if (update.action === 'add') {
              await currentSock.sendMessage(
                update.id,
                {
                  text:
                    `Selamat datang @${jidNumber(id)} di ${meta?.subject || 'grup'}!`,
                  mentions: [id]
                }
              );
            }

            if (update.action === 'remove') {
              await currentSock.sendMessage(
                update.id,
                {
                  text:
                    `@${jidNumber(id)} telah keluar dari grup.`,
                  mentions: [id]
                }
              );
            }
          }
        } catch (err) {
          console.error(
            'GROUP EVENT ERROR:',
            err
          );
        }
      }
    );

    return currentSock;

  } catch (err) {
    startingBot = false;
    console.error('START BOT ERROR:', err);

    if (!reconnectTimer) {
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;

        startBot().catch(console.error);
      }, 10000);
    }
  }
}

startBot().catch((err) => {
  console.error('GAGAL MENJALANKAN IAN BOT:', err);
  process.exit(1);
});
