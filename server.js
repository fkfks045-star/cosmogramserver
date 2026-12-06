// cosmogramserver — сервер Космограма (HTTP + WebSocket, хранение в JSON-файле)
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const CREATOR = 'cosmogramcreator';
const CREATOR_KEY = process.env.CREATOR_KEY || '';          // секретный ключ создателя (ОБЯЗАТЕЛЬНО задать)
const TWILIO = { sid: process.env.TWILIO_SID, token: process.env.TWILIO_TOKEN, from: process.env.TWILIO_FROM };
const SMS_ON = !!(TWILIO.sid && TWILIO.token && TWILIO.from);
const DEV_CODES = !SMS_ON && process.env.DEV_CODES !== '0'; // без SMS-провайдера код отдаётся приложению (демо)

const GIFTS = [
  { id: 'rose', e: '🌹', n: 'Роза', p: 10 }, { id: 'cake', e: '🎂', n: 'Торт', p: 25 },
  { id: 'bear', e: '🧸', n: 'Мишка', p: 50 }, { id: 'rocket', e: '🚀', n: 'Ракета', p: 100 },
  { id: 'ring', e: '💍', n: 'Кольцо', p: 250 }, { id: 'planet', e: '🪐', n: 'Планета', p: 500 },
  { id: 'crown', e: '👑', n: 'Корона', p: 1000 }, { id: 'diamond', e: '💎', n: 'Алмаз', p: 2500 },
];

fs.mkdirSync(path.join(DIR, 'media'), { recursive: true });
const FILE = path.join(DIR, 'data.json');
let DB = { users: {}, chats: {}, tokens: {} };
try { DB = Object.assign(DB, JSON.parse(fs.readFileSync(FILE, 'utf8'))); } catch {}
let dirty = false;
const save = () => { dirty = true; };
function flush() { if (!dirty) return; dirty = false; try { fs.writeFileSync(FILE + '.tmp', JSON.stringify(DB)); fs.renameSync(FILE + '.tmp', FILE); } catch (e) { console.error('save', e.message); } }
setInterval(flush, 2000);
for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => { flush(); process.exit(0); });

const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const norm = p => { const d = String(p || '').replace(/\D/g, ''); return d.length >= 7 && d.length <= 15 ? '+' + d : null; };
const isCr = u => u && u.username === CREATOR;
const pub = u => ({ phone: u.phone, name: u.name, username: u.username || '', avatar: u.avatar || '', gifts: (u.gifts || []).slice(-60) });
const self = u => ({ ...pub(u), coins: isCr(u) ? 0 : (u.coins || 0) });

/* ---------- онлайн-клиенты и рассылка ---------- */
const online = new Map(); // phone -> Set<ws>
const sendTo = (phone, obj) => { const s = online.get(phone); if (s) { const j = JSON.stringify(obj); s.forEach(w => w.readyState === 1 && w.send(j)); } };
const myChats = p => Object.values(DB.chats).filter(c => c.members.includes(p));
const peersOf = p => { const s = new Set([p]); myChats(p).forEach(c => c.members.forEach(m => s.add(m))); return s; };
const chatMeta = c => ({ id: c.id, type: c.type, title: c.title || '', avatar: c.avatar || '', members: c.members, owner: c.owner || null, created: c.created });
function pushChat(c, withMsgs) {
  const users = {}; c.members.forEach(m => DB.users[m] && (users[m] = pub(DB.users[m])));
  c.members.forEach(p => sendTo(p, { push: 'chat', chat: withMsgs ? { ...chatMeta(c), msgs: c.msgs.slice(-300) } : chatMeta(c), users }));
}
function pushUser(u) {
  peersOf(u.phone).forEach(p => sendTo(p, { push: 'user', user: p === u.phone ? self(u) : pub(u) }));
}
function snapshot(u) {
  const users = {}; const chats = {};
  myChats(u.phone).forEach(c => { chats[c.id] = { ...chatMeta(c), msgs: c.msgs.slice(-300) }; c.members.forEach(m => DB.users[m] && (users[m] = pub(DB.users[m]))); });
  return { me: self(u), users, chats };
}

/* ---------- коды и SMS ---------- */
const codes = {}, verified = {}, ipHits = {};
async function sendSms(to, body) {
  const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${TWILIO.sid}/Messages.json`, {
    method: 'POST',
    headers: { Authorization: 'Basic ' + Buffer.from(TWILIO.sid + ':' + TWILIO.token).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ To: to, From: TWILIO.from, Body: body }),
  });
  if (!r.ok) { console.error('twilio', r.status, await r.text()); throw 'Не удалось отправить SMS'; }
}

function checkUsername(x, phone, key) {
  x = String(x || '').replace(/^@/, '').trim();
  if (!x) return '';
  if (!/^[A-Za-z0-9_]{3,32}$/.test(x)) throw 'Username: 3–32 символа, латиница, цифры и _';
  const owner = Object.values(DB.users).find(u => (u.username || '').toLowerCase() === x.toLowerCase());
  if (owner && owner.phone !== phone) throw 'Это имя пользователя занято';
  if (x.toLowerCase() === CREATOR) {
    if (!(owner && owner.phone === phone)) {
      if (!CREATOR_KEY) throw 'Имя зарезервировано';
      const a = Buffer.from(sha(String(key || ''))), b = Buffer.from(sha(CREATOR_KEY));
      if (!crypto.timingSafeEqual(a, b)) throw 'Неверный ключ создателя';
    }
    return CREATOR;
  }
  return x;
}
const cleanName = n => String(n || '').trim().slice(0, 64);
const cleanAvatar = a => { a = String(a || ''); if (a && (!/^data:image\/(jpeg|png|webp);base64,/.test(a) || a.length > 200000)) throw 'Некорректный аватар'; return a; };
const newToken = phone => { const t = crypto.randomBytes(32).toString('hex'); DB.tokens[sha(t)] = phone; save(); return t; };
const mediaOk = u => typeof u === 'string' && /^\/media\/[a-f0-9]{32}$/.test(u);

/* ---------- обработчики операций ---------- */
const H = {
  async sendCode(ws, d) {
    const phone = norm(d.phone); if (!phone) throw 'Некорректный номер';
    const ip = ws._ip, now = Date.now();
    ipHits[ip] = (ipHits[ip] || []).filter(t => now - t < 3600e3); if (ipHits[ip].length >= 15) throw 'Слишком много попыток, попробуйте позже';
    if (codes[phone] && now - codes[phone].last < 30e3) throw 'Подождите 30 секунд перед повторной отправкой';
    ipHits[ip].push(now);
    const code = String(crypto.randomInt(10000, 100000));
    codes[phone] = { code, exp: now + 5 * 60e3, tries: 0, last: now };
    if (SMS_ON) await sendSms(phone, `Космограм: ваш код ${code}`);
    else console.log(`[DEV] код для ${phone}: ${code}`);
    return DEV_CODES ? { dev: code } : {};
  },
  async verify(ws, d) {
    const phone = norm(d.phone), c = codes[phone];
    if (!c || Date.now() > c.exp) throw 'Код истёк, запросите новый';
    if (++c.tries > 5) { delete codes[phone]; throw 'Слишком много попыток'; }
    if (String(d.code) !== c.code) throw 'Неверный код';
    delete codes[phone];
    const u = DB.users[phone];
    if (u) { return { token: newToken(phone), ...snapshot(u) }; }
    verified[phone] = Date.now() + 15 * 60e3; return { needProfile: true };
  },
  async register(ws, d) {
    const phone = norm(d.phone); if (!phone || !(verified[phone] > Date.now())) throw 'Сначала подтвердите номер';
    if (DB.users[phone]) throw 'Аккаунт уже существует';
    const name = cleanName(d.name); if (!name) throw 'Введите имя';
    const username = checkUsername(d.username, phone, d.key);
    const u = DB.users[phone] = { phone, name, username, avatar: cleanAvatar(d.avatar), coins: 0, gifts: [], created: Date.now() };
    delete verified[phone]; save();
    return { token: newToken(phone), ...snapshot(u) };
  },
  async auth(ws, d) {
    const phone = DB.tokens[sha(String(d.token || ''))]; const u = phone && DB.users[phone];
    if (!u) throw 'Сессия недействительна';
    attach(ws, u); return snapshot(u);
  },
  async logout(ws, d, u) { for (const k of Object.keys(DB.tokens)) if (DB.tokens[k] === u.phone && k === sha(ws._tok || '')) delete DB.tokens[k]; save(); return {}; },
  async updateProfile(ws, d, u) {
    const name = cleanName(d.name); if (!name) throw 'Введите имя';
    if (isCr(u) && String(d.username || '').replace(/^@/, '') !== CREATOR) throw 'Создатель не может сменить username';
    u.username = checkUsername(d.username, u.phone, d.key); u.name = name;
    if (d.avatar !== undefined) u.avatar = cleanAvatar(d.avatar);
    save(); pushUser(u); return { me: self(u) };
  },
  async search(ws, d, u) {
    const q = String(d.q || '').trim().replace(/^@/, '').toLowerCase(), dg = q.replace(/\D/g, '');
    if (q.length < 3) return { users: [] };
    const res = Object.values(DB.users).filter(x => (x.username || '').toLowerCase() === q || (dg.length >= 7 && x.phone === '+' + dg));
    return { users: res.map(pub) };
  },
  async openPrivate(ws, d, u) {
    const ph = norm(d.phone), t = ph && DB.users[ph]; if (!t) throw 'Пользователь не найден';
    const id = 'p:' + [u.phone, ph].sort().join('|');
    let c = DB.chats[id];
    if (!c) { c = DB.chats[id] = { id, type: 'private', members: [...new Set([u.phone, ph])], msgs: [], created: Date.now() }; save(); }
    const users = {}; c.members.forEach(m => users[m] = pub(DB.users[m]));
    return { chat: { ...chatMeta(c), msgs: c.msgs.slice(-300) }, users };
  },
  async createGroup(ws, d, u) {
    const kind = d.kind === 'channel' ? 'channel' : 'group'; const title = cleanName(d.title); if (!title) throw 'Введите название';
    const members = [...new Set([u.phone, ...(Array.isArray(d.members) ? d.members : []).map(norm).filter(p => p && DB.users[p])])].slice(0, 5000);
    const id = (kind === 'channel' ? 'c:' : 'g:') + crypto.randomUUID();
    const c = DB.chats[id] = { id, type: kind, title, avatar: cleanAvatar(d.avatar), members, owner: u.phone, msgs: [], created: Date.now() };
    save(); pushChat(c, true);
    return { id };
  },
  async chatEdit(ws, d, u) {
    const c = DB.chats[d.chat]; if (!c || c.owner !== u.phone) throw 'Нет прав';
    if (d.title !== undefined) { const t = cleanName(d.title); if (!t) throw 'Пустое название'; c.title = t; }
    if (d.avatar !== undefined) c.avatar = cleanAvatar(d.avatar);
    save(); pushChat(c, false); return {};
  },
  async addMember(ws, d, u) {
    const c = DB.chats[d.chat]; if (!c || c.owner !== u.phone || c.type === 'private') throw 'Нет прав';
    const ph = norm(d.phone); if (!ph || !DB.users[ph]) throw 'Пользователь не найден';
    if (!c.members.includes(ph)) { c.members.push(ph); save(); pushChat(c, true); }
    return {};
  },
  async leave(ws, d, u) {
    const c = DB.chats[d.chat]; if (!c || c.type === 'private' || !c.members.includes(u.phone)) throw 'Чат не найден';
    c.members = c.members.filter(m => m !== u.phone);
    sendTo(u.phone, { push: 'removed', chat: c.id });
    if (!c.members.length) delete DB.chats[c.id];
    else { if (c.owner === u.phone) c.owner = c.members[0]; pushChat(c, false); }
    save(); return {};
  },
  async clear(ws, d, u) {
    const c = DB.chats[d.chat]; if (!c || c.type !== 'private' || !c.members.includes(u.phone)) throw 'Чат не найден';
    c.msgs = []; save(); c.members.forEach(p => sendTo(p, { push: 'cleared', chat: c.id })); return {};
  },
  async send(ws, d, u) {
    const c = DB.chats[d.chat]; if (!c || !c.members.includes(u.phone)) throw 'Чат не найден';
    if (c.type === 'channel' && c.owner !== u.phone) throw 'В канале пишет только владелец';
    const m = { id: crypto.randomUUID(), from: u.phone, t: Date.now(), text: String(d.text || '').slice(0, 4000) };
    if (d.sticker) m.sticker = String(d.sticker).slice(0, 8);
    if (d.img) { if (!mediaOk(d.img)) throw 'Некорректное фото'; m.img = d.img; }
    if (d.file) { if (!d.file.url || !mediaOk(d.file.url)) throw 'Некорректный файл'; m.file = { name: String(d.file.name || 'file').slice(0, 120), size: +d.file.size || 0, url: d.file.url }; }
    if (d.gift) {
      if (c.type !== 'private' || c.members.length !== 2) throw 'Подарки можно дарить в личных чатах';
      const g = GIFTS.find(x => x.id === d.gift); if (!g) throw 'Нет такого подарка';
      const to = DB.users[c.members.find(x => x !== u.phone)];
      if (!isCr(u)) { if ((u.coins || 0) < g.p) throw 'Недостаточно монет'; u.coins -= g.p; }
      (to.gifts = to.gifts || []).push({ id: g.id, e: g.e, n: g.n, from: u.phone, t: m.t });
      m.gift = { ...g };
      sendTo(u.phone, { push: 'me', user: self(u) }); pushUser(to);
    }
    if (!m.text && !m.sticker && !m.img && !m.file && !m.gift) throw 'Пустое сообщение';
    c.msgs.push(m); if (c.msgs.length > 3000) c.msgs.splice(0, c.msgs.length - 3000);
    save(); c.members.forEach(p => sendTo(p, { push: 'msg', chat: c.id, msg: m })); return {};
  },
  /* --- панель создателя --- */
  async 'cr.users'(ws, d, u) { needCr(u); return { users: Object.values(DB.users).map(x => ({ ...pub(x), coins: x.coins || 0 })) }; },
  async 'cr.give'(ws, d, u) {
    needCr(u); const t = DB.users[norm(d.phone)]; const n = Math.trunc(+d.amount); if (!t || !n || Math.abs(n) > 1e9) throw 'Некорректные данные';
    t.coins = Math.max(0, (t.coins || 0) + n); save(); sendTo(t.phone, { push: 'me', user: self(t) }); return { coins: t.coins };
  },
  async 'cr.giveAll'(ws, d, u) {
    needCr(u); const n = Math.trunc(+d.amount); if (!n || Math.abs(n) > 1e9) throw 'Некорректная сумма';
    Object.values(DB.users).forEach(t => { if (isCr(t)) return; t.coins = Math.max(0, (t.coins || 0) + n); sendTo(t.phone, { push: 'me', user: self(t) }); }); save(); return {};
  },
};
function needCr(u) { if (!isCr(u)) throw 'Только для создателя'; }
const OPEN = new Set(['sendCode', 'verify', 'register', 'auth']);

function attach(ws, u) {
  if (ws._phone === u.phone) return;
  detach(ws); ws._phone = u.phone;
  if (!online.has(u.phone)) online.set(u.phone, new Set()); online.get(u.phone).add(ws);
}
function detach(ws) { if (ws._phone) { const s = online.get(ws._phone); if (s) { s.delete(ws); if (!s.size) online.delete(ws._phone); } ws._phone = null; } }

/* ---------- HTTP (загрузка/отдача файлов) ---------- */
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' };
const server = http.createServer((req, res) => {
  const out = (code, body, h = {}) => { res.writeHead(code, { ...CORS, ...h }); res.end(body); };
  if (req.method === 'OPTIONS') return out(204, '');
  if (req.url === '/' || req.url === '/health') return out(200, 'cosmogramserver OK', { 'Content-Type': 'text/plain; charset=utf-8' });
  const m = req.url.match(/^\/media\/([a-f0-9]{32})$/);
  if (req.method === 'GET' && m) {
    const f = path.join(DIR, 'media', m[1]);
    try {
      const meta = JSON.parse(fs.readFileSync(f + '.json', 'utf8'));
      const safe = /^(image\/(jpeg|png|webp|gif)|video\/(mp4|webm)|audio\/(mpeg|ogg|mp4))$/.test(meta.mime);
      res.writeHead(200, { ...CORS, 'Content-Type': safe ? meta.mime : 'application/octet-stream', 'Content-Disposition': safe ? 'inline' : `attachment; filename*=UTF-8''${encodeURIComponent(meta.name)}`, 'Cache-Control': 'public, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff' });
      return fs.createReadStream(f).pipe(res);
    } catch { return out(404, 'not found'); }
  }
  if (req.method === 'POST' && req.url === '/upload') {
    const tok = (req.headers.authorization || '').replace(/^Bearer /, '');
    if (!DB.tokens[sha(tok)]) return out(401, JSON.stringify({ error: 'Не авторизован' }), { 'Content-Type': 'application/json' });
    let size = 0; const parts = [];
    req.on('data', c => { size += c.length; if (size > 14e6) { req.destroy(); } else parts.push(c); });
    req.on('end', () => {
      try {
        const j = JSON.parse(Buffer.concat(parts).toString()); const mm = String(j.data).match(/^data:([\w.+\/-]*);base64,(.+)$/s);
        if (!mm) throw 0; const buf = Buffer.from(mm[2], 'base64'); if (buf.length > 10e6) throw 0;
        const id = crypto.randomBytes(16).toString('hex');
        fs.writeFileSync(path.join(DIR, 'media', id), buf);
        fs.writeFileSync(path.join(DIR, 'media', id + '.json'), JSON.stringify({ mime: mm[1] || 'application/octet-stream', name: String(j.name || 'file').slice(0, 120) }));
        out(200, JSON.stringify({ url: '/media/' + id }), { 'Content-Type': 'application/json' });
      } catch { out(400, JSON.stringify({ error: 'Некорректный файл (макс. 10 МБ)' }), { 'Content-Type': 'application/json' }); }
    });
    return;
  }
  out(404, 'not found');
});

/* ---------- WebSocket ---------- */
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 1e6 });
wss.on('connection', (ws, req) => {
  ws._ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  ws.alive = true; ws.on('pong', () => ws.alive = true);
  let hits = 0; const rl = setInterval(() => hits = 0, 10000);
  ws.on('message', async raw => {
    let d; try { d = JSON.parse(raw); } catch { return; }
    const reply = (ok, v) => ws.readyState === 1 && ws.send(JSON.stringify(ok ? { id: d.id, ok: true, data: v } : { id: d.id, ok: false, error: String(v) }));
    if (++hits > 60) return reply(false, 'Слишком часто');
    try {
      const h = H[d.op]; if (!h) throw 'Неизвестная операция';
      let u = null;
      if (!OPEN.has(d.op)) { u = ws._phone && DB.users[ws._phone]; if (!u) throw 'Нужен вход'; }
      const r = await h(ws, d, u);
      if (r && r.token) { ws._tok = r.token; attach(ws, DB.users[r.me.phone]); }
      if (d.op === 'auth') ws._tok = d.token;
      reply(true, r);
    } catch (e) { if (typeof e !== 'string') console.error(e); reply(false, typeof e === 'string' ? e : 'Ошибка сервера'); }
  });
  ws.on('close', () => { clearInterval(rl); detach(ws); });
});
setInterval(() => wss.clients.forEach(w => { if (!w.alive) return w.terminate(); w.alive = false; w.ping(); }), 30000);

server.listen(PORT, () => console.log(`cosmogramserver на порту ${PORT} | SMS: ${SMS_ON ? 'Twilio' : DEV_CODES ? 'DEV (код возвращается приложению)' : 'выключены'} | ключ создателя: ${CREATOR_KEY ? 'задан' : 'НЕ ЗАДАН'}`));
