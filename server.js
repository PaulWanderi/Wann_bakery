// Wann Bakery: website + order API. Orders are saved in orders.json.
const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const ADMIN = process.env.ADMIN_PASSWORD || '';
const FILE = path.join(process.env.DATA_DIR || __dirname, 'orders.json');
// Prices live in menu.json. The server always calculates the total itself.
const MENU = Object.fromEntries(JSON.parse(fs.readFileSync(path.join(__dirname, 'menu.json'), 'utf8')).map(i => [i.id, i]));

// Shop rules. Nairobi is UTC+3 all year, and servers usually run in UTC.
const TZ_OFFSET = 3 * 3600e3;
const OPEN = 7 * 60, CLOSE = 17 * 60, STEP = 30;   // pickups 7:00 to 16:30, every 30 minutes
const NOTICE = 120;        // minutes of notice needed
const MAX_PER_SLOT = 5;    // orders per pickup time
const MAX_DAYS = 30;       // how far ahead people can order
const STATUSES = ['new', 'ready', 'collected', 'cancelled'];

let orders;
try { orders = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { orders = []; }
const save = () => { fs.writeFileSync(FILE + '.tmp', JSON.stringify(orders, null, 2)); fs.renameSync(FILE + '.tmp', FILE); };

const fail = (res, code, error) => res.status(code).json({ error });
const fmt = m => String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
const shopNow = () => new Date(Date.now() + TZ_OFFSET);
const shopToday = () => shopNow().toISOString().slice(0, 10);
const nowMin = () => shopNow().getUTCHours() * 60 + shopNow().getUTCMinutes();
const asDate = d => new Date(d + 'T00:00:00Z');
const validDate = d => /^\d{4}-\d{2}-\d{2}$/.test(d) && !isNaN(asDate(d)) && asDate(d).toISOString().slice(0, 10) === d;
const isSunday = d => asDate(d).getUTCDay() === 0;
const daysAhead = d => Math.round((asDate(d) - asDate(shopToday())) / 864e5);
const active = o => o.status !== 'cancelled';

function checkDate(date) {
  if (!validDate(date)) return 'Pick a valid date.';
  const n = daysAhead(date);
  if (n < 0) return 'That date has passed.';
  if (n > MAX_DAYS) return `You can order up to ${MAX_DAYS} days ahead.`;
  return null;
}
function freeTimes(date) {
  const out = [];
  for (let s = OPEN; s < CLOSE; s += STEP) {
    if (date === shopToday() && s < nowMin() + NOTICE) continue;
    if (orders.filter(o => active(o) && o.date === date && o.time === fmt(s)).length >= MAX_PER_SLOT) continue;
    out.push(fmt(s));
  }
  return out;
}

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(express.json({ limit: '10kb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ---------- customers ----------
app.get('/api/slots', (req, res) => {
  const date = String(req.query.date || '');
  const e = checkDate(date); if (e) return fail(res, 400, e);
  if (isSunday(date)) return res.json({ times: [], closed: true });
  res.json({ times: freeTimes(date) });
});

app.post('/api/order', (req, res) => {
  const b = req.body || {};
  const date = String(b.date), time = String(b.time);
  const name = String(b.name || '').trim().slice(0, 60), phone = String(b.phone || '').trim().slice(0, 20);
  const e = checkDate(date); if (e) return fail(res, 400, e);
  if (isSunday(date)) return fail(res, 400, 'We are closed on Sundays.');
  if (!Array.isArray(b.items) || !b.items.length || b.items.length > 30) return fail(res, 400, 'Add at least one item to your order.');
  const items = [];
  for (const it of b.items) {
    const m = MENU[String(it && it.id)], qty = Number(it && it.qty);
    if (!m) return fail(res, 400, 'One of the items is no longer on the menu.');
    if (!Number.isInteger(qty) || qty < 1 || qty > 20) return fail(res, 400, 'Each item can be ordered 1 to 20 times.');
    items.push({ id: m.id, name: m.name, price: m.price, qty });
  }
  if (!name) return fail(res, 400, 'Enter your name.');
  const digits = phone.replace(/\D/g, '');
  if (digits.length < 9 || digits.length > 15) return fail(res, 400, 'Enter a valid phone number.');
  const open = orders.filter(o => active(o) && o.phone.replace(/\D/g, '') === digits && o.date >= shopToday()).length;
  if (open >= 3) return fail(res, 400, 'This number already has 3 upcoming orders. Please call the bakery.');
  if (!freeTimes(date).includes(time)) return fail(res, 409, 'Sorry, that pickup time is no longer available. Please pick another.');
  const order = {
    id: crypto.randomBytes(6).toString('hex'), number: orders.reduce((n, o) => Math.max(n, o.number), 1000) + 1,
    date, time, name, phone, items, total: items.reduce((s, i) => s + i.price * i.qty, 0),
    status: 'new', created: new Date().toISOString()
  };
  orders.push(order); save();
  res.status(201).json({ ok: true, number: order.number, total: order.total, items: items.reduce((n, i) => n + i.qty, 0) });
});

// ---------- owner ----------
const fails = {};
function admin(req, res, next) {
  if (!ADMIN) return fail(res, 503, 'Admin is not set up. Add an ADMIN_PASSWORD setting on the server.');
  const rec = fails[req.ip] || { n: 0, until: 0 };
  if (rec.until > Date.now()) return fail(res, 429, 'Too many attempts. Try again in 15 minutes.');
  const hash = s => crypto.createHash('sha256').update(s).digest();
  const given = (req.headers.authorization || '').replace(/^Bearer /, '');
  if (!crypto.timingSafeEqual(hash(given), hash(ADMIN))) {
    rec.n++; if (rec.n >= 10) { rec.until = Date.now() + 15 * 60e3; rec.n = 0; }
    fails[req.ip] = rec;
    return fail(res, 401, 'Wrong password.');
  }
  delete fails[req.ip];
  next();
}
app.get('/api/admin/orders', admin, (req, res) => {
  const t = shopToday();
  res.json(orders.filter(o => o.date >= t).sort((a, b) => (a.date + a.time + a.number).localeCompare(b.date + b.time + b.number)));
});
app.patch('/api/admin/orders/:id', admin, (req, res) => {
  const o = orders.find(x => x.id === req.params.id);
  if (!o) return fail(res, 404, 'Order not found.');
  const status = String((req.body || {}).status);
  if (!STATUSES.includes(status)) return fail(res, 400, 'Unknown status.');
  o.status = status; save(); res.json({ ok: true });
});

app.listen(PORT, () => console.log(`Wann Bakery running at http://localhost:${PORT}`));
