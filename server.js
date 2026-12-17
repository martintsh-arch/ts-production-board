'use strict';
const path = require('path');
const express = require('express');
const { Pool, types } = require('pg');
types.setTypeParser(1082, (v) => v); // DATE columns stay 'YYYY-MM-DD' strings
const APS = require('./aps');
const GEO = require('./geo');
const DEL = require('./delivery');

const PORT = process.env.PORT || 3000;
const DATABASE_URL = process.env.DATABASE_URL;
const APP_PIN = (process.env.APP_PIN || '').trim();
const TZ = 'Asia/Taipei';

if (!DATABASE_URL) {
  console.error('缺少 DATABASE_URL 環境變數（請貼上 Neon 的連線字串）');
  process.exit(1);
}

const isLocal = /localhost|127\.0\.0\.1|\/var\/run|host=\//.test(DATABASE_URL);
const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: isLocal ? false : { rejectUnauthorized: false },
  max: 5,
});

/* ---------- default codes ---------- */
const DEFAULT_CONFIG = {
  people: [],
  cats: {
    S: { name: '糖漿', rule: 'material', mat: '果糖' },
    P: { name: '純蜜', rule: 'month' },
    J: { name: '果樂茶', rule: 'month', auto: true },
    O: { name: '油品', rule: 'month' },
    V: { name: '蜂蜜醋', rule: 'month' },
    R: { name: '玫瑰蜜露', rule: 'month', auto: true, code: 'S' },
  },
  varieties: {
    P: { 1: '台灣龍眼蜜', 2: '泰國龍眼蜜', 3: '荔枝蜜', 4: '百花蜜' },
    J: { 1: '檸檬', 2: '百香果與紅葡萄柚', 3: '芒果柳橙與草莓', 4: '蜜桃與荔枝' },
    O: { 1: '苦茶油', 2: '芥花苦茶油' },
    V: { 1: '鳳梨', 2: '白柚' },
    R: { X1: '小批量' },
  },
  lotModeV: 2,
};

/* ---------- schema ---------- */
async function migrate() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS products (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      cat TEXT NOT NULL,
      variety TEXT NOT NULL DEFAULT '',
      active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS tasks (
      id SERIAL PRIMARY KEY,
      customer TEXT NOT NULL,
      product_id INTEGER REFERENCES products(id),
      product_name TEXT NOT NULL,
      cat TEXT NOT NULL,
      variety TEXT NOT NULL DEFAULT '',
      qty INTEGER NOT NULL CHECK (qty > 0),
      ordered_qty INTEGER,
      ship_date TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'open',
      sort_order INTEGER NOT NULL DEFAULT 0,
      lot TEXT,
      completed_at TIMESTAMPTZ,
      operator TEXT,
      mat_date TEXT,
      mat_arr TEXT,
      parent_id INTEGER,
      lot_history JSONB NOT NULL DEFAULT '[]'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      void_at TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS tasks_status_idx ON tasks(status);
    CREATE INDEX IF NOT EXISTS tasks_lot_idx ON tasks(lot);
    CREATE TABLE IF NOT EXISTS config (
      id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
      data JSONB NOT NULL
    );
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value BIGINT NOT NULL
    );
  `);
  await pool.query(`
    ALTER TABLE products ADD COLUMN IF NOT EXISTS code TEXT;
    ALTER TABLE products ADD COLUMN IF NOT EXISTS components JSONB NOT NULL DEFAULT '[]'::jsonb;
    ALTER TABLE tasks ADD COLUMN IF NOT EXISTS contents JSONB;
    CREATE UNIQUE INDEX IF NOT EXISTS products_code_idx ON products(code);
    ALTER TABLE tasks ADD COLUMN IF NOT EXISTS unit TEXT NOT NULL DEFAULT '';
    ALTER TABLE tasks ADD COLUMN IF NOT EXISTS urgent BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE tasks ADD COLUMN IF NOT EXISTS urgent_at TIMESTAMPTZ;
    ALTER TABLE tasks ADD COLUMN IF NOT EXISTS ship_method TEXT NOT NULL DEFAULT '';
    CREATE TABLE IF NOT EXISTS customers (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      code TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    ALTER TABLE customers ADD COLUMN IF NOT EXISTS address TEXT NOT NULL DEFAULT '';
    ALTER TABLE customers ADD COLUMN IF NOT EXISTS lat DOUBLE PRECISION;
    ALTER TABLE customers ADD COLUMN IF NOT EXISTS lng DOUBLE PRECISION;
    ALTER TABLE customers ADD COLUMN IF NOT EXISTS address_suggest TEXT NOT NULL DEFAULT '';
    ALTER TABLE customers ADD COLUMN IF NOT EXISTS suggest_lat DOUBLE PRECISION;
    ALTER TABLE customers ADD COLUMN IF NOT EXISTS suggest_lng DOUBLE PRECISION;
    ALTER TABLE customers ADD COLUMN IF NOT EXISTS suggest_src TEXT NOT NULL DEFAULT '';
    ALTER TABLE customers ADD COLUMN IF NOT EXISTS suggest_conf TEXT NOT NULL DEFAULT '';
    ALTER TABLE customers ADD COLUMN IF NOT EXISTS geo_tried_at TIMESTAMPTZ;
    ALTER TABLE customers ADD COLUMN IF NOT EXISTS geo_addr TEXT NOT NULL DEFAULT '';
    ALTER TABLE customers ADD COLUMN IF NOT EXISTS geo_precision TEXT NOT NULL DEFAULT '';
    ALTER TABLE customers ADD COLUMN IF NOT EXISTS recv_open TEXT NOT NULL DEFAULT '';
    ALTER TABLE customers ADD COLUMN IF NOT EXISTS recv_close TEXT NOT NULL DEFAULT '';
    ALTER TABLE customers ADD COLUMN IF NOT EXISTS recv_lunch_from TEXT NOT NULL DEFAULT '';
    ALTER TABLE customers ADD COLUMN IF NOT EXISTS recv_lunch_to TEXT NOT NULL DEFAULT '';
    CREATE TABLE IF NOT EXISTS road_legs (a TEXT NOT NULL, b TEXT NOT NULL, minutes REAL NOT NULL, km REAL NOT NULL, PRIMARY KEY (a, b));
    ALTER TABLE products ADD COLUMN IF NOT EXISTS no_lot BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE tasks ADD COLUMN IF NOT EXISTS locked BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE tasks ADD COLUMN IF NOT EXISTS started_at TIMESTAMPTZ;
    ALTER TABLE tasks ADD COLUMN IF NOT EXISTS hold_until DATE;
    ALTER TABLE tasks ADD COLUMN IF NOT EXISTS hold_reason TEXT NOT NULL DEFAULT '';
    ALTER TABLE tasks ADD COLUMN IF NOT EXISTS make_fresh BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE tasks ADD COLUMN IF NOT EXISTS edit_log JSONB NOT NULL DEFAULT '[]'::jsonb;
    CREATE TABLE IF NOT EXISTS plan_runs (
      id SERIAL PRIMARY KEY,
      at TIMESTAMPTZ NOT NULL DEFAULT now(),
      reason TEXT NOT NULL DEFAULT '',
      summary JSONB NOT NULL DEFAULT '{}'
    );
    CREATE TABLE IF NOT EXISTS aps_snap (id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1), data JSONB NOT NULL);
    CREATE TABLE IF NOT EXISTS customer_products (
      customer TEXT NOT NULL,
      product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
      times INTEGER NOT NULL DEFAULT 1,
      last_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (customer, product_id)
    );
    CREATE TABLE IF NOT EXISTS line_msgs (
      id SERIAL PRIMARY KEY,
      event_id TEXT UNIQUE,
      msg_id TEXT,
      group_id TEXT NOT NULL DEFAULT '',
      text TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'new',
      task_ids JSONB NOT NULL DEFAULT '[]',
      sent_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      handled_at TIMESTAMPTZ,
      handled_by TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS stock_moves (
      id SERIAL PRIMARY KEY,
      product_id INTEGER NOT NULL,
      product_name TEXT NOT NULL DEFAULT '',
      unit TEXT NOT NULL DEFAULT '',
      lot TEXT NOT NULL DEFAULT '',
      qty INTEGER NOT NULL,
      kind TEXT NOT NULL,
      task_id INTEGER,
      customer TEXT NOT NULL DEFAULT '',
      operator TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS stock_moves_pl ON stock_moves (product_id, lot);
    ALTER TABLE stock_moves ADD COLUMN IF NOT EXISTS expiry TEXT NOT NULL DEFAULT '';
    ALTER TABLE products ADD COLUMN IF NOT EXISTS pack_size INT;
    ALTER TABLE products ADD COLUMN IF NOT EXISTS base_unit TEXT;
    ALTER TABLE tasks ADD COLUMN IF NOT EXISTS ship_lots JSONB NOT NULL DEFAULT '[]';
    ALTER TABLE tasks ADD COLUMN IF NOT EXISTS from_stock BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE tasks ADD COLUMN IF NOT EXISTS use_stock BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE tasks ADD COLUMN IF NOT EXISTS delivery_at TIMESTAMPTZ;
    ALTER TABLE tasks ADD COLUMN IF NOT EXISTS delivered_by TEXT NOT NULL DEFAULT '';
    ALTER TABLE tasks ADD COLUMN IF NOT EXISTS delivery_issue TEXT NOT NULL DEFAULT '';
    ALTER TABLE tasks ADD COLUMN IF NOT EXISTS trip_id INTEGER;
    ALTER TABLE tasks ADD COLUMN IF NOT EXISTS stop_seq INTEGER;
    ALTER TABLE tasks ADD COLUMN IF NOT EXISTS trip_driver TEXT NOT NULL DEFAULT '';
    ALTER TABLE tasks ADD COLUMN IF NOT EXISTS created_by TEXT NOT NULL DEFAULT '';
    CREATE TABLE IF NOT EXISTS trips (id SERIAL PRIMARY KEY, driver TEXT NOT NULL, ship_date TEXT NOT NULL, departed_at TIMESTAMPTZ NOT NULL DEFAULT now());
  `);
  await pool.query(
    `INSERT INTO config (id, data) VALUES (1, $1) ON CONFLICT (id) DO NOTHING`,
    [JSON.stringify(DEFAULT_CONFIG)]
  );
  { // delivery tracking: orders finished before this feature existed are "legacy" (not shown as undelivered)
    const { rows: has } = await pool.query(`SELECT 1 FROM information_schema.columns WHERE table_name='tasks' AND column_name='delivery_status'`);
    if (!has.length) {
      await pool.query(`ALTER TABLE tasks ADD COLUMN delivery_status TEXT NOT NULL DEFAULT ''`);
      await pool.query(`UPDATE tasks SET delivery_status='legacy' WHERE status IN ('done','void')`);
    }
  }
  await pool.query(`INSERT INTO meta (key, value) VALUES ('rev', 1) ON CONFLICT (key) DO NOTHING`);
  // v2 lot mode: manual lot entry by default; 果樂茶 J and 玫瑰蜜露 R are locked to system-generated lots
  const cfg = await getConfig();
  if (!cfg.lotModeV) {
    cfg.lotModeV = 1;
    if (cfg.cats.J) cfg.cats.J.auto = true;
    if (!cfg.cats.R) cfg.cats.R = { name: '玫瑰蜜露', rule: 'month' };
    cfg.cats.R.auto = true;
    cfg.varieties = cfg.varieties || {};
    cfg.varieties.R = Object.assign({ 1: '玫瑰蜜露' }, cfg.varieties.R || {});
    await pool.query(`UPDATE config SET data=$1 WHERE id=1`, [JSON.stringify(cfg)]);
    await pool.query(`UPDATE products SET cat='R', variety='1', active=TRUE
      WHERE cat='' AND (name LIKE '%玫瑰%' OR name LIKE '%花露%' OR name LIKE '%蜜露%') AND name NOT LIKE '%禮盒%'
        AND components = '[]'::jsonb`);
  }
  // v2: 玫瑰蜜露 small-batch lots look like HS10X1-A (letter S, variety X1)
  if (cfg.lotModeV < 2) {
    cfg.lotModeV = 2;
    if (cfg.cats.R) {
      cfg.cats.R.code = 'S';
      cfg.cats.R.auto = true;
      cfg.varieties = cfg.varieties || {};
      cfg.varieties.R = { X1: '小批量' };
    }
    await pool.query(`UPDATE config SET data=$1 WHERE id=1`, [JSON.stringify(cfg)]);
    await pool.query(`UPDATE products SET variety='X1' WHERE cat='R'`);
    await pool.query(`UPDATE tasks SET variety='X1' WHERE cat='R' AND status='open'`);
  }
}

/* ---------- helpers ---------- */
async function bump(client) {
  // leftovers of an urgent order stay urgent
  await (client || pool).query(`UPDATE tasks c SET urgent=TRUE, urgent_at=p.urgent_at FROM tasks p
    WHERE c.parent_id=p.id AND p.urgent AND NOT c.urgent AND c.status='open'`);
  // leftovers / extra lots keep the delivery method of their order
  await (client || pool).query(`UPDATE tasks c SET ship_method=p.ship_method FROM tasks p
    WHERE c.parent_id=p.id AND c.ship_method='' AND p.ship_method<>''`);
  // leftovers keep who placed the order
  await (client || pool).query(`UPDATE tasks c SET created_by=p.created_by FROM tasks p
    WHERE c.parent_id=p.id AND c.created_by='' AND p.created_by<>''`);
  await (client || pool).query(`UPDATE meta SET value = value + 1 WHERE key = 'rev'`);
}
function taipeiParts(d = new Date()) {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
  const [y, m, day] = f.format(d).split('-');
  return { y: +y, m, d: day };
}
function taipeiDate(d) { const t = taipeiParts(new Date(d)); return t.y + '-' + t.m + '-' + t.d; }
const yearCode = (y) => String.fromCharCode(65 + (y - 2019)); // 2026 = H
const str = (v, max = 200) => String(v == null ? '' : v).trim().slice(0, max);
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s);

function rowTask(r) {
  return {
    id: r.id, customer: r.customer, productId: r.product_id, productName: r.product_name, shipLots: r.ship_lots || [],
    cat: r.cat, variety: r.variety, qty: r.qty, orderedQty: r.ordered_qty, shipDate: r.ship_date,
    note: r.note, status: r.status, order: r.sort_order, lot: r.lot,
    completedAt: r.completed_at, operator: r.operator, matDate: r.mat_date, matArr: r.mat_arr,
    unit: r.unit || '', contents: r.contents || null, parentId: r.parent_id, lotHistory: r.lot_history, editLog: r.edit_log || [], createdAt: r.created_at,
    urgent: !!r.urgent, urgentAt: r.urgent_at, shipMethod: r.ship_method || '',
    deliveryStatus: r.delivery_status || '', deliveryAt: r.delivery_at || null, deliveredBy: r.delivered_by || '', deliveryIssue: r.delivery_issue || '', tripId: r.trip_id || null, tripDriver: r.trip_driver || '', createdBy: r.created_by || '', fromStock: !!r.from_stock, useStock: !!r.use_stock, makeFresh: !!r.make_fresh, locked: !!r.locked, startedAt: r.started_at || null, holdUntil: r.hold_until || null, holdReason: r.hold_reason || '',
  };
}
async function getConfig(client) {
  const { rows } = await (client || pool).query('SELECT data FROM config WHERE id = 1');
  return rows[0] ? rows[0].data : DEFAULT_CONFIG;
}
class UserError extends Error {}
const wrap = (fn) => (req, res) =>
  fn(req, res).catch((e) => {
    if (e instanceof UserError) return res.status(400).json({ error: e.message });
    console.error(e);
    res.status(500).json({ error: '伺服器錯誤，請稍後再試' });
  });

/* ---------- app ---------- */
const app = express();
app.set('trust proxy', 1); // Render 在前面有一層代理，才拿得到真實 IP（防暴力破解用）
app.disable('x-powered-by');
app.use((req, res, next) => {
  // 資安標頭：禁止被嵌入別的網站、禁止猜檔案類型、不送出來源網址、不讓搜尋引擎收錄、API 回應不被快取
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
  if (/^\/(api|driver-api)\//.test(req.path)) res.setHeader('Cache-Control', 'no-store');
  next();
});
app.get('/robots.txt', (req, res) => res.type('text/plain').send('User-agent: *\nDisallow: /\n'));

/* ---------- LINE 叫貨群機器人（Messaging API webhook） ----------
   Only requests signed with LINE_CHANNEL_SECRET are accepted. Only groups approved in 設定 are read,
   and only messages that look like an order (a number + 桶/箱/瓶/打/件/罐/支) are kept; chat is dropped. */
const LINE_ORDER_RE = /[0-9０-９零〇一二兩两三四五六七八九十百]+\s*(桶|箱|瓶|打|件|罐|支)/;
async function lineStore(events) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(`SELECT data->'lineGroups' AS g FROM config WHERE id=1 FOR UPDATE`);
    const lg = (rows[0] && rows[0].g) || {};
    lg.allowed = Array.isArray(lg.allowed) ? lg.allowed : []; lg.pending = Array.isArray(lg.pending) ? lg.pending : [];
    let cfgChanged = false, added = 0;
    const fresh = [];
    for (const ev of events) {
      const src = (ev && ev.source) || {};
      const gid = String(src.groupId || src.roomId || '').slice(0, 64);
      if (!gid) continue; // one-to-one chats with the bot are ignored
      const isText = ev.type === 'message' && ev.message && ev.message.type === 'text';
      if (!lg.allowed.some((g) => g.id === gid)) {
        if (ev.type === 'join' || isText) {
          const p = lg.pending.find((g) => g.id === gid);
          const sample = isText ? String(ev.message.text).replace(/\s+/g, ' ').slice(0, 30) : '';
          if (p) { if (sample) { p.sample = sample; cfgChanged = true; } }
          else if (lg.pending.length < 10) { lg.pending.push({ id: gid, at: new Date().toISOString(), sample }); cfgChanged = true; }
        }
        continue;
      }
      if (!isText) continue;
      const text = String(ev.message.text || '').slice(0, 2000);
      if (!LINE_ORDER_RE.test(text.normalize('NFKC'))) continue;
      const r = await client.query(
        `INSERT INTO line_msgs (event_id, msg_id, group_id, text, sent_at) VALUES ($1,$2,$3,$4,to_timestamp($5/1000.0)) ON CONFLICT (event_id) DO NOTHING RETURNING id`,
        [String(ev.webhookEventId || ev.message.id).slice(0, 80), String(ev.message.id || '').slice(0, 40), gid, text, Number(ev.timestamp) || Date.now()]);
      added += r.rowCount;
      if (r.rowCount) fresh.push({ id: r.rows[0].id, replyToken: String(ev.replyToken || '') });
    }
    if (cfgChanged) await client.query(`UPDATE config SET data = jsonb_set(data, '{lineGroups}', $1::jsonb) WHERE id=1`, [JSON.stringify(lg)]);
    await client.query(`DELETE FROM line_msgs WHERE (status <> 'new' AND created_at < now() - interval '14 days') OR created_at < now() - interval '60 days'`);
    if (added || cfgChanged) await bump(client);
    await client.query('COMMIT');
    return fresh;
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}
app.post('/line/webhook', express.raw({ type: '*/*', limit: '1mb' }), async (req, res) => {
  const secret = process.env.LINE_CHANNEL_SECRET || '';
  if (!secret) return res.status(503).send('LINE not configured');
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  const a = Buffer.from(String(req.get('x-line-signature') || ''));
  const b = Buffer.from(require('crypto').createHmac('sha256', secret).update(raw).digest('base64'));
  if (a.length !== b.length || !require('crypto').timingSafeEqual(a, b)) return res.status(401).send('bad signature');
  let body;
  try { body = JSON.parse(raw.toString('utf8')); } catch (e) { return res.status(400).send('bad json'); }
  try {
    const evs = Array.isArray(body.events) ? body.events.slice(0, 100) : [];
    const fresh = evs.length ? await lineStore(evs) : [];
    res.status(200).send('ok');
    // 機器人自動入單（在 v2.js）：看得懂的訊息直接建單，不確定的留在接單台給人確認
    if (fresh.length && app.locals.lineAuto) app.locals.lineAuto(fresh).catch((e) => console.error('line auto:', e.message));
  } catch (e) { console.error('line webhook:', e.message); res.status(500).send('error'); } // non-2xx lets LINE redeliver
});

app.use(express.json({ limit: '3mb' }));

app.get('/healthz', (req, res) => res.send('ok'));

// 看板共用 PIN：比對不洩漏時間差；同一個 IP 10 分鐘內錯 10 次就先鎖住；PIN 只收 header，不收網址參數（網址會留在紀錄裡）
const pinFails = new Map();
function samePin(a, b) { a = String(a || ''); b = String(b || ''); let d = a.length ^ b.length; for (let i = 0; i < Math.max(a.length, b.length); i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0); return d === 0; }
setInterval(() => { const now = Date.now(); for (const [k, v] of pinFails) if (now - v.t > 10 * 60 * 1000) pinFails.delete(k); }, 5 * 60 * 1000).unref();
app.use('/api', (req, res, next) => {
  if (!APP_PIN) return next();
  if (req.path === '/auth-required') return next();
  const ip = req.ip || 'x', f = pinFails.get(ip), live = f && Date.now() - f.t < 10 * 60 * 1000;
  if (samePin(req.get('x-pin'), APP_PIN)) { if (live && f.n < 10) pinFails.delete(ip); return next(); }
  if (live && f.n >= 10) return res.status(429).json({ error: '輸入錯誤太多次，請 10 分鐘後再試' });
  if (req.get('x-pin')) pinFails.set(ip, { n: (live ? f.n : 0) + 1, t: Date.now() });
  res.status(401).json({ error: 'pin' });
});
app.get('/api/auth-required', (req, res) => res.json({ required: !!APP_PIN }));

app.get('/api/rev', wrap(async (req, res) => {
  const { rows } = await pool.query(`SELECT value FROM meta WHERE key = 'rev'`);
  res.json({ rev: Number(rows[0].value) });
}));

app.get('/api/state', wrap(async (req, res) => {
  const [rev, open, done, products, config, customers, history, stockBal, stockLog, recent] = await Promise.all([
    pool.query(`SELECT value FROM meta WHERE key = 'rev'`),
    pool.query(`SELECT * FROM tasks WHERE status = 'open' ORDER BY urgent DESC, urgent_at, sort_order, id`),
    pool.query(`SELECT * FROM tasks WHERE status = 'done' ORDER BY completed_at DESC LIMIT 2000`),
    pool.query(`SELECT * FROM products ORDER BY code NULLS LAST, name`),
    getConfig(),
    pool.query(`SELECT id, name, code, address, lat, lng, address_suggest, suggest_src, suggest_conf, geo_precision, geo_tried_at, recv_open, recv_close, recv_lunch_from, recv_lunch_to FROM customers ORDER BY name`),
    pool.query(`SELECT customer, product_id, times FROM customer_products ORDER BY times DESC, last_at DESC`),
    pool.query(`SELECT product_id, MAX(product_name) AS name, unit, lot, expiry, SUM(qty)::int AS qty, MAX(created_at) AS at FROM stock_moves GROUP BY product_id, unit, lot, expiry HAVING SUM(qty) > 0 ORDER BY (expiry = ''), expiry, MIN(created_at)`),
    pool.query(`SELECT id, product_id, product_name, unit, lot, expiry, qty, kind, customer, operator, note, created_at FROM stock_moves ORDER BY id DESC LIMIT 40`),
    pool.query(`SELECT product_id, lot, MAX(completed_at) AS at FROM tasks
                WHERE status='done' AND lot ~ '^[A-Z0-9]+-[A-Z]$' AND completed_at > now() - interval '400 days'
                GROUP BY product_id, lot ORDER BY at DESC`),
  ]);
  const recentLots = {};
  recent.rows.forEach((r) => {
    const a = recentLots[r.product_id] = recentLots[r.product_id] || [];
    if (a.length < 8) a.push([r.lot, taipeiDate(r.at)]);
  });
  const aps = await computeAps(null, [open.rows, done.rows.filter((t) => t.started_at), customers.rows, config]).catch((e) => ({ error: e.message }));
  const ex = { aps: aps && !aps.error ? aps : null, legs: legsGet, nowMin: nowMinTW(), need: [] };
  const plan = smartPlan(open.rows, customers.rows, config, ex);
  if (ex.need.length) legsWant(ex.need);
  res.json({
    rev: Number(rev.rows[0].value),
    open: open.rows.map(rowTask),
    done: done.rows.map(rowTask),
    products: products.rows,
    customers: customers.rows,
    history: history.rows.map((h) => [h.customer, h.product_id, h.times]),
    recentLots,
    stock: stockBal.rows.map((r) => ({ productId: r.product_id, name: r.name, unit: r.unit, lot: r.lot, expiry: r.expiry || '', qty: r.qty, at: r.at })),
    stockLog: stockLog.rows.map((r) => ({ id: r.id, productId: r.product_id, name: r.product_name, unit: r.unit, lot: r.lot, expiry: r.expiry || '', qty: r.qty, kind: r.kind, customer: r.customer, operator: r.operator, note: r.note, at: r.created_at })),
    config: (({ driverPin, ...c }) => ({ ...c, driverPinSet: !!driverPin, drivers: driversOf(c), lineReady: !!process.env.LINE_CHANNEL_SECRET }))(config),
    now: taipeiParts(),
    plan, aps,
    lineInbox: (await pool.query(`SELECT id, text, sent_at FROM line_msgs WHERE status='new' ORDER BY sent_at DESC, id DESC LIMIT 50`)).rows.map((r) => ({ id: r.id, text: r.text, at: r.sent_at })),
    // 每張完成單已經轉進庫存的「多做」數量（完成時填的＋事後補登的），生產紀錄顯示用
    extras: (await pool.query(`SELECT task_id, unit, SUM(qty)::int AS n FROM stock_moves WHERE kind='make' AND task_id IS NOT NULL AND note NOT LIKE '訂單轉庫存%' AND created_at > now() - interval '70 days' GROUP BY task_id, unit`)).rows.map((r) => [r.task_id, r.n, r.unit]),
    runs: (await pool.query(`SELECT id, at, reason, summary FROM plan_runs ORDER BY id DESC LIMIT 30`)).rows.map((r) => ({ id: r.id, at: r.at, reason: r.reason, diff: r.summary.diff, late: r.summary.late, overload: r.summary.overload, undo: !!r.summary.undo })),
  });
}));

/* ---------- delivery: when can the truck leave? (production finish times from the APS) ---------- */
function readiness(d, tasks, aps, dcfg, nowMin) {
  let dep = DEL.tm(dcfg.depart), basis = '預設', why = '', note = '', holdBack = null;
  const late = [], rows = [];
  if (aps && aps.tasks) {
    let unknown = 0;
    tasks.forEach((t) => {
      if (t.use_stock) return;
      const p = aps.tasks[t.id];
      if (!p || !p.day || !p.line || (p.flags || []).includes('工時未知')) { unknown++; return; }
      if (p.day > d) { late.push({ customer: t.customer, day: p.day }); return; }
      if (p.day === d && p.end) rows.push({ customer: t.customer, end: p.end, at: DEL.tm(p.end) + dcfg.load });
    });
    rows.sort((a, b) => b.at - a.at);
    if (rows.length && rows[0].at > dep) { dep = rows[0].at; basis = '完工'; why = rows[0].customer + ' 的貨 ' + rows[0].end + ' 完工，再加裝車 ' + dcfg.load + ' 分'; }
    if (rows.length > 1 && rows[0].at - rows[1].at >= 60) holdBack = { customer: rows[0].customer, end: rows[0].end, otherAt: DEL.hm(rows[1].at) };
    if (!(aps.lines || []).length) note = '還沒有設定生產線，出發時間先用預設 ' + dcfg.depart + '。到「排程參數」設好產線與每小時產量後，會依貨的完工時間自動決定。';
    else if (unknown) note = unknown + ' 張訂單算不出完工時間（沒指定產線或沒有工時資料），出發時間只依其他訂單與預設 ' + dcfg.depart + ' 決定。';
  } else note = '出發時間用預設 ' + dcfg.depart + '。';
  if (nowMin != null && dep < nowMin) { dep = Math.ceil(nowMin / 5) * 5; basis = '現在'; why = '今天這趟已過預設出發時間，從現在算起'; }
  return { depart: dep, basis, why, note, holdBack, late };
}

/* ---------- road drive-time cache (OSRM public server, free). Matrix is fetched in the background; until it arrives the estimate is used ---------- */
const OSRM = (process.env.OSRM_URL || 'https://router.project-osrm.org').replace(/\/$/, '');
const LEGS = new Map();                 // 'latA,lngA|latB,lngB' → { min, km }
const legsGet = (a, b) => LEGS.get(a + '|' + b) || null;
const legsWanted = new Map(), legsFailed = new Map();
let legsBusy = false, legsTimer = null;
function legsWant(list) {
  list.forEach((pts) => {
    const keys = [...new Set(pts.map((p) => DEL.pk(p.lat, p.lng)))].sort(), key = keys.join(';');
    if (legsWanted.has(key) || (legsFailed.get(key) || 0) > Date.now() - 600000) return;
    legsWanted.set(key, pts);
  });
  if (legsWanted.size) legsKick(300);
}
function legsKick(ms) { clearTimeout(legsTimer); legsTimer = setTimeout(legsTick, ms == null ? 1200 : ms); }
async function legsTick() {
  if (process.env.OSRM_OFF === '1' || legsBusy || !legsWanted.size) return;
  legsBusy = true;
  const [key, pts] = legsWanted.entries().next().value; legsWanted.delete(key);
  let next = 1500;
  try {
    const seen = new Set(), uniq = pts.filter((p) => { const k = DEL.pk(p.lat, p.lng); if (seen.has(k)) return false; seen.add(k); return true; });
    const co = uniq.map((p) => (+p.lng).toFixed(5) + ',' + (+p.lat).toFixed(5)).join(';');
    const ctl = new AbortController(), to = setTimeout(() => ctl.abort(), 12000);
    let j;
    try { const r = await fetch(OSRM + '/table/v1/driving/' + co + '?annotations=duration,distance', { signal: ctl.signal, headers: { 'User-Agent': GEO.UA } }); j = await r.json(); } finally { clearTimeout(to); }
    if (!j || j.code !== 'Ok' || !j.durations || !j.distances) throw new Error('osrm ' + (j && j.code));
    const keys = uniq.map((p) => DEL.pk(p.lat, p.lng)), A = [], B = [], Mn = [], Km = [];
    for (let i = 0; i < keys.length; i++) for (let k = 0; k < keys.length; k++) {
      const du = j.durations[i][k], di = j.distances[i][k];
      if (i === k || du == null || di == null) continue;
      A.push(keys[i]); B.push(keys[k]); Mn.push(du / 60); Km.push(di / 1000);
    }
    if (A.length) {
      await pool.query(`INSERT INTO road_legs (a,b,minutes,km) SELECT * FROM unnest($1::text[],$2::text[],$3::real[],$4::real[])
        ON CONFLICT (a,b) DO UPDATE SET minutes=EXCLUDED.minutes, km=EXCLUDED.km`, [A, B, Mn, Km]);
      A.forEach((a, i) => LEGS.set(a + '|' + B[i], { min: Mn[i], km: Km[i] }));
      await bump();
    }
  } catch (e) { console.error('legs', e.message); legsFailed.set(key, Date.now()); next = 30000; }
  legsBusy = false;
  if (legsWanted.size) legsKick(next);
}
async function legsLoad() {
  const { rows } = await pool.query(`SELECT a, b, minutes, km FROM road_legs`);
  rows.forEach((r) => LEGS.set(r.a + '|' + r.b, { min: r.minutes, km: r.km }));
}

/* ---------- smart scheduling: merge same batch, earliest ship date first, logistics → own delivery → pickup ---------- */
const METHOD_RANK = { '物流配送': 0, '公司配送': 1, '': 1, '門市自取': 2 };
const MERGE_DAYS = 2;
const DEPOT = { name: '統香蜂蜜（高雄市三民區重慶街67號）', lat: 22.64359, lng: 120.30189 };
const FAR_KM = 40;
function kmBetween(a, b) { const R = 6371, r = Math.PI / 180, dLa = (b[0] - a[0]) * r, dLo = (b[1] - a[1]) * r; const h = Math.sin(dLa / 2) ** 2 + Math.cos(a[0] * r) * Math.cos(b[0] * r) * Math.sin(dLo / 2) ** 2; return 2 * R * Math.asin(Math.sqrt(h)); } // pull a later order forward to share a batch when it ships within this many days
const addDaysStr = (s, n) => { const d = new Date(s + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
function regionOf(addr) {
  const a = String(addr || '').replace(/\s/g, '').replace(/^\d{3,6}/, '').replace(/台/g, '臺');
  const m = a.match(/^(.{2}[市縣])(.{1,4}?[區鄉鎮市])/);
  if (m) return m[1] + m[2];
  const c = a.match(/^(.{2}[市縣])/);
  return c ? c[1] : '';
}
function smartPlan(open, customers, cfg, extra) {
  const tp = taipeiParts(), td = tp.y + '-' + tp.m + '-' + tp.d;
  const cats = (cfg && cfg.cats) || {}, vars = (cfg && cfg.varieties) || {};
  const eff = (t) => (t.ship_date < td ? td : t.ship_date);
  const keyOf = (t) => (t.cat ? 'c:' + t.cat + '|' + (t.variety || '') : 'p:' + t.product_id);
  const labelOf = (t) => {
    if (!t.cat) return t.product_name;
    const vn = (vars[t.cat] || {})[t.variety] || '';
    return ((cats[t.cat] || {}).name || t.cat) + (vn ? '・' + vn : '') + '（' + t.cat + (t.variety || '') + '）';
  };
  const urgent = open.filter((t) => t.urgent).sort((a, b) => String(a.urgent_at).localeCompare(String(b.urgent_at)) || a.sort_order - b.sort_order);
  const rest = open.filter((t) => !t.urgent).sort((a, b) => eff(a).localeCompare(eff(b)) || a.ship_date.localeCompare(b.ship_date) || a.sort_order - b.sort_order);
  const clusters = [];
  for (const t of rest) {
    const k = keyOf(t), d = eff(t);
    let c = clusters.find((x) => x.key === k && d <= addDaysStr(x.anchor, MERGE_DAYS));
    if (!c) { c = { key: k, anchor: d, label: labelOf(t), tasks: [], cat: t.cat || '~', variety: t.variety || '' }; clusters.push(c); }
    c.tasks.push(t);
  }
  clusters.forEach((c) => {
    c.over = c.tasks.some((t) => t.ship_date < td);
    c.mrank = Math.min(...c.tasks.map((t) => METHOD_RANK[t.ship_method] ?? 1));
    c.tasks.sort((a, b) => eff(a).localeCompare(eff(b)) || (METHOD_RANK[a.ship_method] ?? 1) - (METHOD_RANK[b.ship_method] ?? 1) || a.product_id - b.product_id || a.sort_order - b.sort_order);
    // keep the same package next to each other inside a batch
    const seen = []; c.tasks.forEach((t) => { if (!seen.includes(t.product_id)) seen.push(t.product_id); });
    c.tasks.sort((a, b) => seen.indexOf(a.product_id) - seen.indexOf(b.product_id));
  });
  clusters.sort((a, b) => a.anchor.localeCompare(b.anchor) || (b.over - a.over) || a.mrank - b.mrank || a.cat.localeCompare(b.cat) || a.variety.localeCompare(b.variety) || b.tasks.length - a.tasks.length);
  const current = open.filter((t) => !t.urgent).slice().sort((a, b) => a.sort_order - b.sort_order || a.id - b.id).map((t) => t.id);
  const fixed = new Set(open.filter((t) => !t.urgent && (t.locked || t.started_at)).map((t) => t.id));
  const planRest = APS.mergeLocked(current, [].concat(...clusters.map((c) => c.tasks.map((t) => t.id))), fixed);
  const order = urgent.map((t) => t.id).concat(planRest);
  const moved = planRest.filter((id, i) => current[i] !== id).length;
  // plain-language reasons for where each order sits, shown to operators
  const md2 = (d) => String(d).slice(5).replace('-', '/');
  const why = {};
  urgent.forEach((t) => { why[t.id] = ['緊急單，最優先']; });
  clusters.forEach((c) => c.tasks.forEach((t, i) => {
    const w = [];
    if (t.started_at) w.push('已開工');
    if (t.locked) w.push('人工鎖定，不自動移動');
    if (t.ship_date < td) w.push('已逾期（' + md2(t.ship_date) + '），要先補');
    else w.push(eff(t) === td ? '今天出貨' : eff(t) === addDaysStr(td, 1) ? '明天出貨' : md2(t.ship_date) + ' 出貨');
    if (eff(t) > c.anchor) w.push('提前併做：和 ' + md2(c.anchor) + ' 同原料一起做');
    else if (c.tasks.length > 1) w.push(i === 0 ? '同原料 ' + c.tasks.length + ' 張一起做' : '同原料接著做，免換線');
    if (t.ship_method === '物流配送') w.push('物流收件前完成');
    if (t.hold_until && t.hold_until > td) w.push('待料至 ' + md2(t.hold_until));
    why[t.id] = w;
  }));

  const sumUnits = (ts) => { const u = {}; ts.forEach((t) => { u[t.unit || ''] = (u[t.unit || ''] || 0) + t.qty; }); return Object.entries(u).map(([k, v]) => v + (k ? ' ' + k : '')).join('＋'); };
  const merges = clusters.filter((c) => c.tasks.length > 1).map((c) => {
    const dates = [...new Set(c.tasks.map((t) => t.ship_date))].sort();
    const pulled = c.tasks.filter((t) => eff(t) > c.anchor);
    return {
      label: c.label, ids: c.tasks.map((t) => t.id), orders: c.tasks.length,
      customers: [...new Set(c.tasks.map((t) => t.customer))].length,
      products: [...new Set(c.tasks.map((t) => t.product_name))],
      total: sumUnits(c.tasks), dates, anchor: c.anchor, pulled: pulled.length,
      shareLot: !!c.tasks[0].cat,
    };
  }).filter((m) => m.anchor <= addDaysStr(td, 3)).slice(0, 12);

  // delivery: own-truck orders grouped by day. Stop order = best order by drive time and each customer's receiving hours.
  const addr = {}, crow = {}; customers.forEach((c) => { addr[c.name] = c.address || ''; crow[c.name] = c; });
  const horizon = addDaysStr(td, 3);
  const own = open.filter((t) => t.ship_method === '公司配送' && eff(t) <= horizon);
  const geo = {}; customers.forEach((c) => { if (c.lat != null && c.lng != null && c.address) geo[c.name] = [+c.lat, +c.lng]; });
  const depot = (cfg && cfg.depot) || DEPOT;
  const dcfg = DEL.normCfg(cfg && cfg.delivery);
  const ex = extra || {};
  const days = {};
  own.forEach((t) => { const m = days[eff(t)] = days[eff(t)] || {}; m[t.customer] = (m[t.customer] || 0) + 1; });
  const routes = Object.keys(days).sort().map((d) => {
    const names = Object.keys(days[d]);
    const located = names.filter((n) => geo[n] && regionOf(addr[n])).slice(0, DEL.MAX_STOPS);
    const unlocated = names.filter((n) => !located.includes(n));
    const rd = readiness(d, own.filter((t) => eff(t) === d), ex.aps, dcfg, d === td ? ex.nowMin : null);
    const pr = DEL.planRoute({ cust: located.map((n) => ({ name: n, lat: geo[n][0], lng: geo[n][1], c: crow[n] })), depot, cfg: dcfg, depart: rd.depart, legs: ex.legs });
    if (pr.points.length && pr.basis === 'estimate' && ex.need) ex.need.push(pr.pts);
    // stops = consecutive customers in the same district
    const stops = [];
    pr.points.forEach((p) => {
      const rg = regionOf(addr[p.name]), last = stops[stops.length - 1];
      if (last && last.region === rg) { last.customers.push(p.name); last.orders += days[d][p.name]; last.km = Math.round((last.km + p.legKm) * 10) / 10; }
      else stops.push({ region: rg, customers: [p.name], orders: days[d][p.name], km: p.legKm });
      p.stop = stops.length;
    });
    const rest = {};
    unlocated.forEach((n) => { const rg = regionOf(addr[n]) || '未填地址'; const g = rest[rg] = rest[rg] || { region: rg, customers: [], orders: 0 }; g.customers.push(n); g.orders += days[d][n]; });
    const rest2 = Object.values(rest).sort((a, b) => (a.region === '未填地址') - (b.region === '未填地址') || a.region.localeCompare(b.region, 'zh-Hant'));
    const warn = [];
    rd.late.forEach((x) => warn.push({ level: 'bad', text: x.customer + ' 的貨預計 ' + x.day.slice(5).replace('-', '/') + ' 才做完，晚於送貨日 ' + d.slice(5).replace('-', '/') + '，趕不上這趟。' }));
    pr.points.forEach((p) => {
      if (p.status === 'late') warn.push({ level: 'bad', text: '預計 ' + DEL.hmd(p.arrive) + ' 才到 ' + p.name + '，晚於他們的下班時間 ' + p.win.close + '（晚 ' + p.lateMin + ' 分）。要準時到，整趟約需提早 ' + p.lateMin + ' 分出發（目前 ' + DEL.hm(rd.depart) + ' 出發' + (rd.basis === '完工' ? '，由貨的完工時間決定' : '') + '）。' });
      else if (p.status === 'lunch') warn.push({ level: 'warn', text: p.name + ' 預計 ' + DEL.hm(p.arrive) + ' 到會遇到午休，已排到 ' + DEL.hm(p.start) + ' 之後（等 ' + p.wait + ' 分）。' });
      else if (p.wait >= 30) warn.push({ level: 'warn', text: p.name + ' 預計 ' + DEL.hm(p.arrive) + ' 就到了，但他們 ' + p.win.open + ' 才開門，要等 ' + p.wait + ' 分。' });
    });
    if (rd.holdBack) warn.push({ level: 'info', text: rd.holdBack.customer + ' 的貨 ' + rd.holdBack.end + ' 才做完，拖慢整趟出發；其他貨 ' + rd.holdBack.otherAt + ' 前就緒，可考慮把它排到最前面先做，或這家改下一趟。' });
    if (!pr.exact && pr.points.length > DEL.EXACT_MAX) warn.push({ level: 'info', text: '站數超過 ' + DEL.EXACT_MAX + ' 家，站序是近似最佳解（通常很接近最佳）。' });
    return {
      date: d, stops: stops.concat(rest2), km: Math.round(pr.km),
      points: pr.points, backKm: pr.backKm, backMin: pr.backMin, pathKm: pr.km, back: pr.back,
      depart: rd.depart, departBasis: rd.basis, departWhy: rd.why, departNote: rd.note,
      basis: pr.basis, exact: pr.exact, svc: dcfg.svc, warn,
      depot: { name: depot.name, lat: depot.lat, lng: depot.lng },
    };
  });
  // far own-truck customers → suggest logistics instead
  const far = [...new Set(own.map((t) => t.customer))].filter((n) => geo[n] && kmBetween([depot.lat, depot.lng], geo[n]) > FAR_KM)
    .map((n) => ({ customer: n, km: Math.round(kmBetween([depot.lat, depot.lng], geo[n])) }));
  // tell operators which delivery stop an order belongs to
  routes.forEach((r) => r.stops.forEach((st, i) => { if (st.region === '未填地址') return;
    own.filter((t) => eff(t) === r.date && st.customers.includes(t.customer)).forEach((t) => { const pt = r.points.find((x) => x.name === t.customer); (why[t.id] = why[t.id] || []).push('配送第 ' + (pt ? pt.seq : i + 1) + ' 站（' + st.region.replace(/^.{2}[市縣]/, '') + '）' + (pt ? '・預計 ' + DEL.hm(pt.arrive) + ' 到' : '')); }); }));
  // same customer, different nearby days → one trip
  const byCust = {};
  own.forEach((t) => { (byCust[t.customer] = byCust[t.customer] || new Set()).add(eff(t)); });
  const combine = Object.entries(byCust).filter(([, s]) => s.size > 1).map(([c, s]) => ({ customer: c, dates: [...s].sort() }));
  // same region on adjacent days → could go on one trip
  const regionDays = {};
  routes.forEach((r) => r.stops.forEach((s) => { if (s.region !== '未填地址') (regionDays[s.region] = regionDays[s.region] || []).push(r.date); }));
  const sameArea = Object.entries(regionDays).filter(([, ds]) => ds.length > 1).map(([region, dates]) => ({ region, dates }));
  const noAddr = [...new Set(own.filter((t) => !regionOf(addr[t.customer])).map((t) => t.customer))];
  const logistics = {};
  open.filter((t) => t.ship_method === '物流配送' && eff(t) <= horizon).forEach((t) => { logistics[eff(t)] = (logistics[eff(t)] || 0) + 1; });
  const noMethod = open.filter((t) => !t.ship_method && eff(t) <= horizon).length;
  return { order, moved, why, far, merges, routes, combine, sameArea, noAddr, logistics, noMethod, auto: !!(cfg && cfg.autoPlan), today: td };
}
async function applyPlan(client) {
  const db = client || pool;
  const [{ rows: open }, { rows: customers }, cfg] = await Promise.all([
    db.query(`SELECT * FROM tasks WHERE status='open'`), db.query(`SELECT name, address, lat, lng FROM customers`), getConfig(client)]);
  const p = smartPlan(open, customers, cfg);
  pendingUndo = open.map((t) => [t.id, t.sort_order]);
  for (let i = 0; i < p.order.length; i++) await db.query(`UPDATE tasks SET sort_order=$1 WHERE id=$2 AND status='open'`, [(i + 1) * 10, p.order[i]]);
  return p;
}
async function autoPlan() {
  try { const cfg = await getConfig(); if (cfg && cfg.autoPlan) { await applyPlan(); await bump(); } } catch (e) { console.error('autoPlan', e.message); }
}
async function saveAddress(customer, address) {
  address = str(address, 200);
  if (!customer || !address) return;
  await pool.query(`INSERT INTO customers (name, address) VALUES ($1,$2) ON CONFLICT (name) DO UPDATE SET address=EXCLUDED.address,
    lat=CASE WHEN customers.address=EXCLUDED.address THEN customers.lat END, lng=CASE WHEN customers.address=EXCLUDED.address THEN customers.lng END`, [customer, address]);
}

/* ---------- APS: finite-capacity schedule, run log, undo ---------- */
let pendingUndo = null;
function nowMinTW() { const f = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date()); const [h, m] = f.split(':'); return (+h % 24) * 60 + +m; }
async function computeAps(db, given) {
  db = db || pool;
  const [open, done, customers, cfg] = given || await Promise.all([
    db.query(`SELECT * FROM tasks WHERE status='open' ORDER BY urgent DESC, urgent_at, sort_order, id`).then((r) => r.rows),
    db.query(`SELECT cat, unit, qty, started_at, completed_at FROM tasks WHERE status='done' AND started_at IS NOT NULL ORDER BY completed_at DESC LIMIT 1000`).then((r) => r.rows),
    db.query(`SELECT name, address, lat, lng FROM customers`).then((r) => r.rows),
    getConfig(),
  ]);
  const tp = taipeiParts();
  const learned = APS.learnRates(done);
  const addr = {}; customers.forEach((c) => { addr[c.name] = c.address || ''; });
  const sch = APS.schedule(open.filter((t) => !t.use_stock), { aps: cfg.aps, today: tp.y + '-' + tp.m + '-' + tp.d, nowMin: nowMinTW(), customers: addr, learned });
  sch.learned = learned;
  return sch;
}
const RUN_LABEL = [
  [/^\/tasks\/batch$/, '新增訂單'], [/^\/tasks\/\d+$/, '修改訂單'], [/\/void$/, '取消訂單'], [/\/urgent$/, '緊急插單'],
  [/^\/stock\/use/, '庫存出貨'], [/^\/stock\/adjust/, '庫存調整'], [/finish/, '完成生產'], [/^\/tasks\/reorder$/, '手動調整順序'], [/^\/plan\/apply$/, '套用智慧排程'], [/^\/plan\/auto$/, '切換自動排程'],
  [/^\/plan\/undo/, '還原排程'], [/\/lock$/, '人工鎖定'], [/\/hold$/, '待料／缺料'], [/\/start$/, '開工'], [/^\/aps$/, '修改排程參數'], [/^\/delivery$/, '修改配送參數'], [/^\/customers\/window$/, '修改客戶收貨時間'],
];
let runTimer = null, runReasons = [];
app.use('/api', (req, res, next) => {
  if (req.method === 'GET' || /lot-preview|import-history/.test(req.path)) return next();
  const p = req.path;
  res.on('finish', () => {
    if (res.statusCode >= 400) return;
    const hit = RUN_LABEL.find(([re]) => re.test(p));
    if (!hit) return;
    runReasons.push(p === '/tasks/batch' && req.body && req.body.urgent === true ? '緊急插單' : hit[1]);
    clearTimeout(runTimer);
    runTimer = setTimeout(() => recordRun().catch((e) => console.error('recordRun', e.message)), 400);
  });
  next();
});
async function recordRun() {
  const reasons = [...new Set(runReasons)]; runReasons = [];
  const undo = pendingUndo; pendingUndo = null;
  const sch = await computeAps();
  const { rows: sn } = await pool.query('SELECT data FROM aps_snap WHERE id=1');
  const prev = sn[0] ? sn[0].data : {};
  const cur = {};
  Object.values(sch.tasks).forEach((p) => { cur[p.id] = { id: p.id, day: p.day || null, start: p.start || null, startDay: p.startDay || null, line: p.line || null, late: !!p.late }; });
  const { rows: names } = await pool.query(`SELECT id, customer, product_name FROM tasks WHERE id = ANY($1::int[])`, [[...new Set(Object.keys(cur).concat(Object.keys(prev)).map(Number))]]);
  const nm = {}; names.forEach((r) => { nm[r.id] = r.customer + '｜' + r.product_name; });
  const diff = APS.diffPlans(prev, cur, nm);
  const changed = diff.moved.length || diff.newlyLate.length || diff.recovered.length || diff.added.length || diff.removed.length || undo;
  await pool.query(`INSERT INTO aps_snap (id, data) VALUES (1, $1) ON CONFLICT (id) DO UPDATE SET data=EXCLUDED.data`, [JSON.stringify(cur)]);
  if (!changed) return;
  const summary = { diff, late: sch.late.length, overload: sch.overload.length, undo: undo || undefined };
  await pool.query(`INSERT INTO plan_runs (reason, summary) VALUES ($1, $2)`, [reasons.join('、') || '重新計算', JSON.stringify(summary)]);
  await pool.query(`DELETE FROM plan_runs WHERE id < (SELECT COALESCE(MAX(id),0) - 200 FROM plan_runs)`);
  await bump();
}

/* ---------- free geocoding worker (OpenStreetMap Nominatim, ≤1 request/second) ---------- */
let geoBusy = false, geoTimer = null;
function geoKick(ms) { clearTimeout(geoTimer); geoTimer = setTimeout(geoTick, ms == null ? 1500 : ms); }
async function geoTick() {
  if (process.env.GEO_OFF === '1' || geoBusy) return;
  geoBusy = true;
  let next = 60000;
  try {
    // 1) a typed / accepted address that has no coordinates yet → locate it
    const { rows: a } = await pool.query(`SELECT name, address FROM customers WHERE address<>'' AND lat IS NULL AND geo_addr<>address
      ORDER BY (name IN (SELECT customer FROM tasks WHERE status='open')) DESC LIMIT 1`);
    if (a[0]) {
      const g = await GEO.geocodeAddress(a[0].address); // network errors fall through to the retry below
      await pool.query(`UPDATE customers SET geo_addr=address, lat=$2, lng=$3, geo_precision=$4 WHERE name=$1`, [a[0].name, g ? g.lat : null, g ? g.lng : null, g ? g.precision : '找不到']);
      await bump();
      next = 1500;
    } else {
      // 2) customer with open orders but no address → look the shop up by name
      const { rows: b } = await pool.query(`SELECT name FROM customers WHERE address='' AND address_suggest='' AND geo_tried_at IS NULL
        AND name IN (SELECT customer FROM tasks WHERE status='open') LIMIT 1`);
      if (b[0]) {
        const hit = await GEO.searchName(b[0].name);
        if (hit) await pool.query(`UPDATE customers SET address_suggest=$2, suggest_lat=$3, suggest_lng=$4, suggest_src=$5, suggest_conf=$6 WHERE name=$1`, [b[0].name, hit.address, hit.lat, hit.lng, hit.src, hit.conf]);
        await pool.query(`UPDATE customers SET geo_tried_at=now() WHERE name=$1`, [b[0].name]);
        if (hit) await bump();
        next = 1500;
      }
    }
  } catch (e) { console.error('geo', e.message); next = 120000; }
  geoBusy = false;
  geoKick(next);
}

/* orders */
const UNITS = ['桶', '箱', '瓶'];
/* free stock = ledger balance minus what other open "use stock" orders have already claimed */
async function stockFree(db, productId, unit, excludeId) {
  // stock is kept in the small unit (桶/瓶); an order in 箱 is converted with the product's pack size (一箱幾桶)
  const { rows: pr } = await db.query('SELECT pack_size, base_unit FROM products WHERE id=$1', [productId]);
  const p = pr[0] || {};
  unit = unit || '';
  let ku = unit, f = 1;
  if (unit === '箱') { if (!p.pack_size || !p.base_unit) return 0; ku = p.base_unit; f = p.pack_size; }
  const bal = Number((await db.query(`SELECT COALESCE(SUM(qty),0) AS n FROM stock_moves WHERE product_id=$1 AND unit=$2`, [productId, ku])).rows[0].n);
  const { rows: rs } = await db.query(`SELECT unit, SUM(qty)::int AS n FROM tasks WHERE status='open' AND use_stock AND product_id=$1 AND id<>$2 GROUP BY unit`, [productId, excludeId || 0]);
  let res = 0;
  for (const r of rs) { if ((r.unit || '') === ku) res += r.n; else if (r.unit === '箱' && p.pack_size && p.base_unit === ku) res += r.n * p.pack_size; }
  return Math.floor((bal - res) / f);
}
const SHIP_METHODS = ['門市自取', '公司配送', '物流配送'];
async function readOrderBody(b) {
  const customer = str(b.customer, 100);
  const productId = parseInt(b.productId, 10);
  const qty = parseInt(b.qty, 10);
  const shipDate = str(b.shipDate, 10);
  const note = str(b.note, 300);
  const unit = str(b.unit, 4);
  const shipMethod = str(b.shipMethod, 8);
  if (shipMethod && !SHIP_METHODS.includes(shipMethod)) throw new UserError('出貨方式只能是門市自取、公司配送或物流配送');
  if (unit && !UNITS.includes(unit)) throw new UserError('單位只能是桶、箱或瓶');
  if (!customer) throw new UserError('請輸入客戶名稱');
  if (!productId) throw new UserError('請選擇品項');
  if (!qty || qty < 1) throw new UserError('數量需大於 0');
  if (!isDate(shipDate)) throw new UserError('請選擇出貨日');
  const { rows } = await pool.query('SELECT * FROM products WHERE id = $1', [productId]);
  if (!rows[0]) throw new UserError('找不到這個品項');
  return { customer, product: rows[0], qty, shipDate, note, unit, shipMethod, useStock: b.useStock === true, makeFresh: b.makeFresh === true && b.useStock !== true, createdBy: str(b.createdBy, 20) };
}

async function rememberPurchase(customer, productId) {
  await pool.query(`INSERT INTO customers (name) VALUES ($1) ON CONFLICT (name) DO NOTHING`, [customer]);
  await pool.query(
    `INSERT INTO customer_products (customer, product_id) VALUES ($1,$2)
     ON CONFLICT (customer, product_id) DO UPDATE SET times = customer_products.times + 1, last_at = now()`,
    [customer, productId]);
}

app.post('/api/tasks', wrap(async (req, res) => {
  const o = await readOrderBody(req.body || {});
  const { rows } = await pool.query(
    `INSERT INTO tasks (customer, product_id, product_name, cat, variety, qty, ordered_qty, ship_date, note, unit, sort_order)
     VALUES ($1,$2,$3,$4,$5,$6,$6,$7,$8,$9,(SELECT COALESCE(MAX(sort_order),0)+10 FROM tasks WHERE status='open'))
     RETURNING *`,
    [o.customer, o.product.id, o.product.name, o.product.cat, o.product.variety, o.qty, o.shipDate, o.note, o.unit]
  );
  await rememberPurchase(o.customer, o.product.id);
  await bump();
  res.json(rowTask(rows[0]));
}));

async function createOrders(b) {
  const items = Array.isArray(b.items) ? b.items : [];
  if (!items.length) throw new UserError('請至少選一個品項');
  if (items.length > 50) throw new UserError('一次最多 50 個品項');
  const orders = [];
  for (let i = 0; i < items.length; i++) {
    try {
      orders.push(await readOrderBody({ customer: b.customer, shipDate: b.shipDate, note: b.note, shipMethod: b.shipMethod, createdBy: b.createdBy, ...items[i], useStock: items[i].useStock === true, makeFresh: items[i].makeFresh === true }));
    } catch (e) {
      if (e instanceof UserError) throw new UserError('第 ' + (i + 1) + ' 行：' + e.message);
      throw e;
    }
  }
  const client = await pool.connect();
  let auto = [];
  try {
    await client.query('BEGIN');
    const { rows: m } = await client.query(`SELECT COALESCE(MAX(sort_order),0) AS mx FROM tasks WHERE status='open'`);
    let order = Number(m[0].mx);
    const urgent = b.urgent === true;
    for (const o of orders) {
      order += 10;
      const { rows: ins } = await client.query(
        `INSERT INTO tasks (customer, product_id, product_name, cat, variety, qty, ordered_qty, ship_date, note, unit, sort_order, urgent, urgent_at, ship_method, use_stock, created_by, make_fresh)
         VALUES ($1,$2,$3,$4,$5,$6,$6,$7,$8,$9,$10,$11,CASE WHEN $11 THEN now() END,$12,$13,$14,$15) RETURNING id`,
        [o.customer, o.product.id, o.product.name, o.product.cat, o.product.variety, o.qty, o.shipDate, o.note, o.unit, order, urgent, o.shipMethod, o.useStock, o.createdBy, o.makeFresh]);
      o.id = ins[0].id;
    }
    for (const o of orders.filter((x) => x.useStock)) {
      if (await stockFree(client, o.product.id, o.unit) < 0) throw new UserError(o.product.name + ' 的庫存不夠（扣掉其他訂單已預留的）');
    }
    auto = await autoFromStock(client, orders.map((o) => o.product.id));
    await bump(client);
    await client.query('COMMIT');
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
  for (const o of orders) await rememberPurchase(o.customer, o.product.id);
  if (orders[0].shipMethod === '公司配送') await saveAddress(orders[0].customer, b.address);
  await autoPlan();
  geoKick();
  return { created: orders.length, ids: orders.map((o) => o.id), auto };
}
app.post('/api/tasks/batch', wrap(async (req, res) => {
  res.json(await createOrders(req.body || {}));
}));

app.put('/api/tasks/:id', wrap(async (req, res) => {
  const o = await readOrderBody(req.body || {});
  if (o.useStock && await stockFree(pool, o.product.id, o.unit, +req.params.id) < o.qty) throw new UserError('庫存不夠（扣掉其他訂單已預留的），這張單請改成現做');
  const { rowCount } = await pool.query(
    `UPDATE tasks SET customer=$1, product_id=$2, product_name=$3, cat=$4, variety=$5, qty=$6, ordered_qty=$6, ship_date=$7, note=$8, unit=$10, ship_method=$11, use_stock=$12, make_fresh=$13
     WHERE id=$9 AND status='open'`,
    [o.customer, o.product.id, o.product.name, o.product.cat, o.product.variety, o.qty, o.shipDate, o.note, req.params.id, o.unit, o.shipMethod, o.useStock, o.makeFresh]
  );
  if (!rowCount) throw new UserError('這筆訂單已完成或已取消，無法修改');
  if (o.shipMethod === '公司配送') await saveAddress(o.customer, (req.body || {}).address);
  const auto = await runAutoStock([o.product.id]);
  await bump();
  await autoPlan();
  res.json({ ok: true, auto });
}));

app.post('/api/tasks/:id/urgent', wrap(async (req, res) => {
  const on = !!(req.body && req.body.on);
  const { rowCount } = await pool.query(
    `UPDATE tasks SET urgent=$1, urgent_at=CASE WHEN $1 THEN now() ELSE NULL END WHERE (id=$2 OR parent_id=$2) AND status='open'`, [on, req.params.id]);
  if (!rowCount) throw new UserError('這筆訂單已完成或已取消');
  await bump();
  res.json({ ok: true });
}));

app.post('/api/tasks/:id/void', wrap(async (req, res) => {
  const { rowCount } = await pool.query(
    `UPDATE tasks SET status='void', void_at=now() WHERE id=$1 AND status='open'`, [req.params.id]);
  if (!rowCount) throw new UserError('這筆訂單已完成或已取消');
  await bump();
  res.json({ ok: true });
}));

app.post('/api/tasks/reorder', wrap(async (req, res) => {
  const ids = Array.isArray(req.body && req.body.ids) ? req.body.ids.map((x) => parseInt(x, 10)).filter(Boolean) : [];
  if (!ids.length) throw new UserError('排序資料不完整');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (let i = 0; i < ids.length; i++) {
      await client.query(`UPDATE tasks SET sort_order=$1 WHERE id=$2 AND status='open'`, [(i + 1) * 10, ids[i]]);
    }
    await bump(client);
    await client.query('COMMIT');
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
  res.json({ ok: true });
}));

/* lot preview / finish */
function lotPrefix(cfg, { cat, variety, matDate, matArr }) {
  const c = cfg.cats[cat];
  if (!c) throw new UserError(cat ? '沒有這個類別代碼：' + cat : '請先選擇產品類別');
  const t = taipeiParts();
  const y = yearCode(t.y);
  if (c.rule === 'material') {
    if (!/^\d{4}$/.test(matDate || '')) throw new UserError('原料有效日期需要 4 碼');
    const mm = +matDate.slice(0, 2), dd = +matDate.slice(2);
    if (mm < 1 || mm > 12 || dd < 1 || dd > 31) throw new UserError(matDate + ' 不是有效日期');
    if (matArr && !/^[A-Z]$/.test(matArr)) throw new UserError('到貨次序只能是英文字母');
    return y + cat + matDate + (matArr || '');
  }
  const vars = (cfg.varieties || {})[cat] || {};
  if (!variety || !vars[variety]) throw new UserError('請選擇品種');
  return y + (c.code || cat) + t.m + variety;
}
const LOT_RE = /^[A-Z0-9]{2,20}(-[A-Z0-9]{1,4})?$/;
const NO_LOT = '無批號';
// finished-goods stock: extra pieces made on top of an order go here, with the lot they were made under
const parseExtra = (v) => Math.max(0, Math.min(100000, parseInt(v, 10) || 0));
function addMonthsISO(iso, m) {
  const [y, mo, d] = iso.split('-').map(Number);
  const first = new Date(Date.UTC(y, mo - 1 + m, 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  first.setUTCDate(Math.min(d, last));
  return first.toISOString().slice(0, 10);
}
// expiry of extra goods: the date typed in, otherwise production day + the default shelf life from settings (24 months)
async function defaultExpiry(client, fromISO) {
  const cfg = await getConfig(client);
  const m = Math.max(1, Math.min(120, parseInt(cfg.shelfMonths, 10) || 24));
  return addMonthsISO(fromISO || taipeiDate(new Date()), m);
}
async function extraExpiry(b, client) {
  if (!parseExtra(b.extra)) return '';
  const e = str(b.extraExpiry, 10);
  if (e && !isDate(e)) throw new UserError('有效日期格式不對');
  return e || defaultExpiry(client);
}
function parsePack(b) {
  const p = b && b.pack;
  if (!p) return null;
  const size = parseInt(p.size, 10), base = str(p.base, 4);
  if (!(size >= 2 && size <= 1000) || !['桶', '瓶'].includes(base)) throw new UserError('一箱的入數要填 2 以上的數字，並選桶或瓶');
  return { size, base };
}
// order unit -> ledger unit and quantity. 箱 needs the pack size (saved on the product the first time it is given)
async function toLedger(client, productId, unit, qty, pack) {
  const { rows } = await client.query('SELECT pack_size, base_unit FROM products WHERE id=$1 FOR UPDATE', [productId]);
  const p = rows[0] || {};
  unit = unit || '';
  if (unit === '箱') {
    let ps = p.pack_size, bu = p.base_unit;
    if (pack) { ps = pack.size; bu = pack.base; await client.query('UPDATE products SET pack_size=$1, base_unit=$2 WHERE id=$3', [ps, bu, productId]); }
    if (!ps || !bu) throw new UserError('這個品項還沒設定「一箱幾桶（瓶）」，請先填一箱的入數');
    return { unit: bu, qty: qty * ps };
  }
  if (unit && !p.base_unit) await client.query('UPDATE products SET base_unit=$1 WHERE id=$2', [unit, productId]);
  return { unit, qty };
}
async function stockIn(client, t, lot, extra, operator, expiry, pack, note) {
  if (!extra) return;
  const L = await toLedger(client, t.product_id, t.unit, extra, pack);
  await client.query(
    `INSERT INTO stock_moves (product_id, product_name, unit, lot, expiry, qty, kind, task_id, customer, operator, note)
     VALUES ($1,$2,$3,$4,$5,$6,'make',$7,$8,$9,$10)`,
    [t.product_id, t.product_name, L.unit, lot, expiry || '', L.qty, t.id, t.customer, operator, note || '多做轉庫存']);
  const a = await autoFromStock(client, [t.product_id]);
  if (a.length) client.autoStock = { at: Date.now(), list: ((client.autoStock && Date.now() - client.autoStock.at < 30000) ? client.autoStock.list : []).concat(a) };
}
// 這次交易裡因為入庫而自動出貨的訂單（給畫面顯示），讀完就清掉
function takeAuto(client) {
  const a = client.autoStock;
  delete client.autoStock;
  return a && Date.now() - a.at < 30000 ? a.list : [];
}
/* 有庫存就直接庫存出貨：庫存夠整筆的訂單自動完成（先到期的批號先出），不用再到看板按「用庫存出貨」。
   不動的單：已開工、鎖定、暫緩、下單時指定「現做」、兩週後才出貨（避免遠期訂單先把庫存吃掉）。
   在呼叫端的交易裡執行，回傳自動出貨的明細。 */
const AUTO_OP = '庫存自動出貨';
async function autoFromStock(client, pids) {
  const cfg = await getConfig(client);
  if (cfg.autoStock === false) return [];
  const lim = new Date(taipeiDate(new Date()) + 'T00:00:00Z');
  lim.setUTCDate(lim.getUTCDate() + 14);
  const limISO = lim.toISOString().slice(0, 10);
  const out = [];
  for (const pid of [...new Set(pids.map(Number).filter(Boolean))].sort((a, b) => a - b)) {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['stock' + pid]);
    const { rows: bal } = await client.query(
      `SELECT unit, lot, expiry, SUM(qty)::int AS n FROM stock_moves WHERE product_id=$1 GROUP BY unit, lot, expiry HAVING SUM(qty) > 0 ORDER BY (expiry = ''), expiry, MIN(created_at)`, [pid]);
    if (!bal.length) continue;
    const { rows: ts } = await client.query(
      `SELECT * FROM tasks WHERE status='open' AND product_id=$1 AND NOT make_fresh AND started_at IS NULL AND NOT locked
         AND (hold_until IS NULL OR hold_until <= (now() AT TIME ZONE 'Asia/Taipei')::date) AND ship_date <= $2
       ORDER BY use_stock DESC, ship_date, urgent DESC, sort_order, id FOR UPDATE`, [pid, limISO]);
    if (!ts.length) continue;
    const { rows: pr } = await client.query('SELECT pack_size, base_unit FROM products WHERE id=$1', [pid]);
    const p = pr[0] || {};
    for (const t of ts) {
      let ku = t.unit || '', f = 1;
      if (ku === '箱') { if (!p.pack_size || !p.base_unit) continue; ku = p.base_unit; f = p.pack_size; }
      let left = t.qty; const take = [];
      for (const l of bal) {
        if (left <= 0) break;
        if (l.unit !== ku) continue;
        const q = Math.min(Math.floor(l.n / f), left);
        if (q > 0) { take.push([l, q]); left -= q; }
      }
      if (left > 0) continue; // 庫存不夠整筆：照常排生產
      const ship = take.map(([l, q]) => { l.n -= q * f; return { lot: l.lot, expiry: l.expiry || '', qty: q }; });
      await client.query(
        `UPDATE tasks SET status='done', lot=$1, completed_at=now(), operator=$2, ordered_qty=COALESCE(ordered_qty, qty), from_stock=TRUE, use_stock=FALSE, ship_lots=$3 WHERE id=$4`,
        [[...new Set(ship.map((x) => x.lot))].join('、'), AUTO_OP, JSON.stringify(ship), t.id]);
      for (const x of ship) {
        await client.query(
          `INSERT INTO stock_moves (product_id, product_name, unit, lot, expiry, qty, kind, task_id, customer, operator, note)
           VALUES ($1,$2,$3,$4,$5,$6,'use',$7,$8,$9,'有庫存，自動出貨')`,
          [t.product_id, t.product_name, ku, x.lot, x.expiry, -x.qty * f, t.id, t.customer, AUTO_OP]);
      }
      out.push({ id: t.id, customer: t.customer, product: t.product_name, qty: t.qty, unit: t.unit || '', lot: [...new Set(ship.map((x) => x.lot))].join('、') });
    }
  }
  return out;
}
// 交易外呼叫用（改單、定時巡檢）
async function runAutoStock(pids) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await autoFromStock(client, pids);
    if (out.length) await bump(client);
    await client.query('COMMIT');
    return out;
  } catch (e) { await client.query('ROLLBACK'); console.error('auto stock:', e.message); return []; } finally { client.release(); }
}
// 每 10 分鐘巡一次：出貨日進入兩週內、或暫緩到期的單，有庫存就自動出貨
setInterval(async () => {
  try {
    const { rows } = await pool.query(`SELECT DISTINCT t.product_id FROM tasks t WHERE t.status='open' AND NOT t.make_fresh
      AND EXISTS (SELECT 1 FROM stock_moves m WHERE m.product_id=t.product_id GROUP BY m.unit HAVING SUM(m.qty) > 0)`);
    if (rows.length) await runAutoStock(rows.map((r) => r.product_id));
  } catch (e) { console.error('auto stock sweep:', e.message); }
}, 10 * 60 * 1000).unref();
const LOT_FMT = '批號格式不對（英文與數字，例如 HP101-A 或 HS0913B-F）';
function isAuto(cfg, cat) { return !!(cfg.cats[cat] && cfg.cats[cat].auto); }
// manual lot: pull material date / arrival letter out of it when it follows the syrup pattern
function parseMat(lot) { const m = /^[A-Z][A-Z](\d{4})([A-Z]?)-/.exec(lot); return m ? { matDate: m[1], matArr: m[2] } : { matDate: null, matArr: null }; }
async function nextSeq(client, prefix) {
  const { rows } = await client.query(
    `SELECT lot FROM tasks WHERE status='done' AND lot LIKE $1 UNION SELECT lot FROM stock_moves WHERE kind='make' AND lot LIKE $1`, [prefix + '-%']);
  let max = -1;
  const re = new RegExp('^' + prefix + '-([A-Z])$');
  rows.forEach((r) => { const m = re.exec(r.lot || ''); if (m) max = Math.max(max, m[1].charCodeAt(0) - 65); });
  return max + 1;
}

app.post('/api/tasks/:id/lock', wrap(async (req, res) => {
  const on = !!(req.body && req.body.on);
  const { rowCount } = await pool.query(`UPDATE tasks SET locked=$1 WHERE id=$2 AND status='open'`, [on, req.params.id]);
  if (!rowCount) throw new UserError('這筆已完成或取消');
  await bump();
  res.json({ ok: true, on });
}));
app.post('/api/tasks/:id/hold', wrap(async (req, res) => {
  const b = req.body || {};
  const until = b.until ? str(b.until, 10) : null;
  if (until && !isDate(until)) throw new UserError('請選擇預計到料日');
  const { rowCount } = await pool.query(`UPDATE tasks SET hold_until=$1, hold_reason=$2 WHERE id=$3 AND status='open'`, [until, until ? str(b.reason, 60) : '', req.params.id]);
  if (!rowCount) throw new UserError('這筆已完成或取消');
  await bump();
  res.json({ ok: true });
}));
app.post('/api/tasks/:id/start', wrap(async (req, res) => {
  const on = !(req.body && req.body.on === false);
  const { rowCount } = await pool.query(`UPDATE tasks SET started_at=$1 WHERE id=$2 AND status='open'`, [on ? new Date() : null, req.params.id]);
  if (!rowCount) throw new UserError('這筆已完成或取消');
  await bump();
  res.json({ ok: true, on });
}));
app.put('/api/delivery', wrap(async (req, res) => {
  const cur = ((await getConfig()) || {}).delivery || {};
  const d = DEL.normCfg({ ...cur, ...(req.body || {}) });
  await pool.query(`UPDATE config SET data = jsonb_set(data, '{delivery}', $1::jsonb) WHERE id=1`, [JSON.stringify(d)]);
  await bump();
  res.json({ ok: true, delivery: d });
}));
app.post('/api/customers/window', wrap(async (req, res) => {
  const b = req.body || {}, name = str(b.name, 100);
  const f = (v) => { v = str(v, 5); if (v === '') return ''; const m = DEL.tm(v); if (m == null) throw new UserError('時間請填 24 小時制，例如 09:00'); return DEL.hm(m); };
  const o = f(b.open), c = f(b.close), lf = f(b.lunchFrom), lt = f(b.lunchTo);
  if (o && c && DEL.tm(c) <= DEL.tm(o)) throw new UserError('下班時間要晚於開門時間');
  if ((lf && !lt) || (!lf && lt)) throw new UserError('午休請同時填開始與結束，或兩個都留空');
  if (lf && DEL.tm(lt) <= DEL.tm(lf)) throw new UserError('午休結束要晚於開始');
  const { rowCount } = await pool.query(`UPDATE customers SET recv_open=$2, recv_close=$3, recv_lunch_from=$4, recv_lunch_to=$5 WHERE name=$1`, [name, o, c, lf, lt]);
  if (!rowCount) throw new UserError('找不到這個客戶');
  await bump();
  res.json({ ok: true });
}));
app.put('/api/aps', wrap(async (req, res) => {
  const a = APS.normAps(req.body || {});
  a.rates = {}; Object.entries((req.body || {}).rates || {}).forEach(([c, u]) => { if (!/^[A-Z]$/.test(c)) return; APS.UNITS.forEach((k) => { const v = +((u || {})[k]); if (v > 0) (a.rates[c] = a.rates[c] || {})[k] = Math.round(v * 10) / 10; }); });
  a.holidays = a.holidays.filter(isDate);
  a.down = a.down.filter((d) => d && isDate(d.date) && a.lines.some((l) => l.id === d.line)).map((d) => ({ line: d.line, date: d.date, minutes: Math.max(0, +d.minutes || 0), reason: str(d.reason, 40) }));
  Object.keys(a.lead).forEach((k) => { a.lead[k] = Math.max(0, Math.min(10, parseInt(a.lead[k], 10) || 0)); });
  a.horizon = Math.max(7, Math.min(30, parseInt(a.horizon, 10) || 14));
  a.autoLearn = !!a.autoLearn;
  await pool.query(`UPDATE config SET data = jsonb_set(data, '{aps}', $1::jsonb) WHERE id=1`, [JSON.stringify(a)]);
  await bump();
  res.json({ ok: true });
}));
app.post('/api/plan/undo/:id', wrap(async (req, res) => {
  const { rows } = await pool.query('SELECT summary FROM plan_runs WHERE id=$1', [req.params.id]);
  const undo = rows[0] && rows[0].summary.undo;
  if (!undo) throw new UserError('這次重排沒有可以還原的順序');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const [id, so] of undo) await client.query(`UPDATE tasks SET sort_order=$1 WHERE id=$2 AND status='open'`, [so, id]);
    await client.query(`UPDATE config SET data = jsonb_set(data, '{autoPlan}', 'false'::jsonb) WHERE id=1`);
    await bump(client);
    await client.query('COMMIT');
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
  res.json({ ok: true });
}));
app.post('/api/plan/apply', wrap(async (req, res) => {
  const client = await pool.connect();
  let p;
  try {
    await client.query('BEGIN');
    p = await applyPlan(client);
    await bump(client);
    await client.query('COMMIT');
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
  res.json({ ok: true, moved: p.moved });
}));
app.post('/api/plan/auto', wrap(async (req, res) => {
  const on = !!(req.body && req.body.on);
  await pool.query(`UPDATE config SET data = jsonb_set(data, '{autoPlan}', $1::jsonb) WHERE id=1`, [JSON.stringify(on)]);
  if (on) await applyPlan();
  await bump();
  res.json({ ok: true, on });
}));
app.post('/api/customers/address', wrap(async (req, res) => {
  const b = req.body || {};
  const name = str(b.name, 100), address = str(b.address, 200);
  if (!name) throw new UserError('缺少客戶名稱');
  await pool.query(`INSERT INTO customers (name, address) VALUES ($1,$2) ON CONFLICT (name) DO UPDATE SET address=EXCLUDED.address,
    lat=CASE WHEN customers.address=EXCLUDED.address THEN customers.lat END, lng=CASE WHEN customers.address=EXCLUDED.address THEN customers.lng END`, [name, address]);
  await bump();
  geoKick();
  res.json({ ok: true, region: regionOf(address) });
}));
// address candidates found online (Google 地圖) — stored as suggestions only, a person must accept them
app.post('/api/customers/suggest', wrap(async (req, res) => {
  const list = Array.isArray(req.body && req.body.items) ? req.body.items : [];
  let n = 0;
  for (const it of list.slice(0, 200)) {
    const name = str(it.name, 100), address = str(it.address, 200);
    if (!name || !address) continue;
    const lat = Number.isFinite(+it.lat) ? +it.lat : null, lng = Number.isFinite(+it.lng) ? +it.lng : null;
    await pool.query(`INSERT INTO customers (name, address_suggest, suggest_lat, suggest_lng, suggest_src, suggest_conf) VALUES ($1,$2,$3,$4,$5,$6)
      ON CONFLICT (name) DO UPDATE SET address_suggest=EXCLUDED.address_suggest, suggest_lat=EXCLUDED.suggest_lat, suggest_lng=EXCLUDED.suggest_lng, suggest_src=EXCLUDED.suggest_src, suggest_conf=EXCLUDED.suggest_conf`,
      [name, address, lat, lng, str(it.src, 120), str(it.conf, 10)]);
    n++;
  }
  await bump();
  res.json({ ok: true, n });
}));
app.post('/api/customers/accept', wrap(async (req, res) => {
  const name = str(req.body && req.body.name, 100);
  const { rowCount } = await pool.query(`UPDATE customers SET address=address_suggest, lat=suggest_lat, lng=suggest_lng, address_suggest='', suggest_src='', suggest_conf='' WHERE name=$1 AND address_suggest<>''`, [name]);
  if (!rowCount) throw new UserError('找不到這個客戶的建議地址');
  await bump();
  res.json({ ok: true });
}));
app.post('/api/customers/geo-retry', wrap(async (req, res) => {
  const name = str(req.body && req.body.name, 100);
  await pool.query(`UPDATE customers SET geo_tried_at=NULL, geo_addr='' WHERE name=$1`, [name]);
  geoKick();
  res.json({ ok: true });
}));
app.post('/api/customers/reject', wrap(async (req, res) => {
  const name = str(req.body && req.body.name, 100);
  await pool.query(`UPDATE customers SET address_suggest='', suggest_src='', suggest_conf='' WHERE name=$1`, [name]);
  await bump();
  res.json({ ok: true });
}));

app.post('/api/lot-preview', wrap(async (req, res) => {
  const cfg = await getConfig();
  const b = req.body || {};
  const prefix = lotPrefix(cfg, { cat: str(b.cat, 2), variety: str(b.variety, 2), matDate: str(b.matDate, 4), matArr: str(b.matArr, 1) });
  const n = await nextSeq(pool, prefix);
  const { rows } = await pool.query(
    `SELECT lot, product_name, customer, qty, unit, completed_at FROM tasks
     WHERE status='done' AND lot LIKE $1 ORDER BY completed_at DESC LIMIT 60`, [prefix + '-%']);
  const re = new RegExp('^' + prefix + '-([A-Z])$');
  const batches = {};
  rows.forEach((r) => {
    const m = re.exec(r.lot || ''); if (!m) return;
    const b = batches[m[1]] = batches[m[1]] || { seq: m[1], lot: r.lot, last: r.completed_at, items: [] };
    if (b.items.length < 4) b.items.push(r.customer + ' ' + r.product_name + ' ×' + r.qty + (r.unit ? ' ' + r.unit : ''));
  });
  res.json({
    prefix,
    suggest: n < 26 ? String.fromCharCode(65 + n) : null,
    lot: n < 26 ? prefix + '-' + String.fromCharCode(65 + n) : null,
    batches: Object.values(batches).sort((a, b) => b.seq.localeCompare(a.seq)).slice(0, 6),
  });
}));

app.post('/api/tasks/:id/finish', wrap(async (req, res) => {
  const b = req.body || {};
  const operator = str(b.operator, 50);
  if (!operator) throw new UserError('請先點選操作人');
  // one or more lots; each {cat, variety, matDate, matArr, seq, qty}
  const raw = Array.isArray(b.lots) && b.lots.length ? b.lots : [b];
  if (raw.length > 10) throw new UserError('一筆最多 10 個批號');
  const parts = raw.map((l) => ({
    cat: str(l.cat, 2), variety: str(l.variety, 2), matDate: str(l.matDate, 4), matArr: str(l.matArr, 1),
    seq: str(l.seq, 1).toUpperCase(), qty: parseInt(l.qty, 10), lot: str(l.lot, 30).toUpperCase().replace(/\s/g, ''),
  }));
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(`SELECT * FROM tasks WHERE id=$1 FOR UPDATE`, [req.params.id]);
    const t = rows[0];
    if (!t || t.status !== 'open') throw new UserError('這筆已經完成或取消了，請重新整理');
    const { rows: pr } = await client.query('SELECT * FROM products WHERE id=$1', [t.product_id]);
    const comps = (pr[0] && pr[0].components) || [];
    if (comps.length) {
      // gift box: no lot of its own, record each content's lot and date
      const qty = parseInt(b.qty, 10);
      if (!qty || qty < 1 || qty > t.qty) throw new UserError('數量需介於 1 到 ' + t.qty);
      const given = Array.isArray(b.contents) ? b.contents : [];
      const { rows: cp } = await client.query('SELECT id, name, code FROM products WHERE id = ANY($1::int[])', [comps]);
      const contents = comps.map((cid) => {
        const p = cp.find((x) => x.id === cid) || { id: cid, name: '品項 ' + cid };
        const g = given.find((x) => +x.productId === cid) || {};
        const lot = str(g.lot, 30).toUpperCase();
        const date = str(g.date, 10);
        if (!LOT_RE.test(lot)) throw new UserError('請選擇「' + p.name + '」的批號');
        if (!isDate(date)) throw new UserError('請選擇「' + p.name + '」的生產日期');
        return { productId: cid, code: p.code || '', name: p.name, lot, date };
      });
      const lotText = contents.map((c) => c.lot).join('／');
      await client.query(
        `UPDATE tasks SET status='done', lot=$1, contents=$2, completed_at=now(), operator=$3,
           qty=$4, ordered_qty=COALESCE(ordered_qty, qty) WHERE id=$5`,
        [lotText, JSON.stringify(contents), operator, qty, t.id]);
      const rest = t.qty - qty;
      if (rest > 0) {
        await client.query(
          `INSERT INTO tasks (customer, product_id, product_name, cat, variety, qty, ordered_qty, ship_date, note, sort_order, parent_id, unit)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
          [t.customer, t.product_id, t.product_name, t.cat, t.variety, rest, t.ordered_qty || t.qty, t.ship_date, t.note, t.sort_order, t.id, t.unit || '']);
      }
      await stockIn(client, t, lotText, parseExtra(b.extra), operator, await extraExpiry(b, client), parsePack(b));
      await bump(client);
      await client.query('COMMIT');
      return res.json({ lot: lotText, lots: contents.map((c) => c.name + ' ' + c.lot), rest, box: true, extra: parseExtra(b.extra), auto: takeAuto(client) });
    }
    if (b.noLot === true) {
      // packaging and other items that carry no lot number: finish without one
      const qty = parseInt(b.qty, 10);
      if (!qty || qty < 1 || qty > t.qty) throw new UserError('數量需介於 1 到 ' + t.qty);
      await client.query(
        `UPDATE tasks SET status='done', lot=$1, completed_at=now(), operator=$2,
           qty=$3, ordered_qty=COALESCE(ordered_qty, qty) WHERE id=$4`, [NO_LOT, operator, qty, t.id]);
      const rest = t.qty - qty;
      if (rest > 0) {
        await client.query(
          `INSERT INTO tasks (customer, product_id, product_name, cat, variety, qty, ordered_qty, ship_date, note, sort_order, parent_id, unit)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
          [t.customer, t.product_id, t.product_name, t.cat, t.variety, rest, t.ordered_qty || t.qty, t.ship_date, t.note, t.sort_order, t.id, t.unit || '']);
      }
      await client.query('UPDATE products SET no_lot=TRUE WHERE id=$1', [t.product_id]);
      await stockIn(client, t, NO_LOT, parseExtra(b.extra), operator, await extraExpiry(b, client), parsePack(b));
      await bump(client);
      await client.query('COMMIT');
      return res.json({ lot: NO_LOT, lots: [NO_LOT + ' ×' + qty], rest, noLot: true, extra: parseExtra(b.extra), auto: takeAuto(client) });
    }
    const total = parts.reduce((a, p) => a + (p.qty || 0), 0);
    if (parts.some((p) => !p.qty || p.qty < 1)) throw new UserError('每個批號的數量都要大於 0');
    if (total > t.qty) throw new UserError('各批號數量合計 ' + total + '，超過訂單的 ' + t.qty);
    const cfg = await getConfig(client);
    const done = [];
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i], tag = parts.length > 1 ? '第 ' + (i + 1) + ' 個批號：' : '';
      if (!cfg.cats[p.cat]) throw new UserError(tag + (p.cat ? '沒有這個類別代碼：' + p.cat : '請先選擇產品類別'));
      if (!isAuto(cfg, p.cat)) {
        // operator keys in the lot by hand
        if (!LOT_RE.test(p.lot)) throw new UserError(tag + LOT_FMT);
        const isMatM = cfg.cats[p.cat].rule === 'material', mm = parseMat(p.lot);
        const valsM = [p.lot, operator, p.cat, isMatM ? t.variety : (p.variety || t.variety), p.qty, isMatM ? mm.matDate : null, isMatM ? mm.matArr : null];
        if (i === 0) {
          await client.query(
            `UPDATE tasks SET status='done', lot=$1, completed_at=now(), operator=$2, cat=$3, variety=$4,
               qty=$5, ordered_qty=COALESCE(ordered_qty, qty), mat_date=$6, mat_arr=$7 WHERE id=$8`, [...valsM, t.id]);
        } else {
          await client.query(
            `INSERT INTO tasks (customer, product_id, product_name, ship_date, note, unit, sort_order, parent_id, ordered_qty, status,
               lot, completed_at, operator, cat, variety, qty, mat_date, mat_arr)
             VALUES ($8,$9,$10,$11,$12,$13,$14,$15,$16,'done',$1,now(),$2,$3,$4,$5,$6,$7)`,
            [...valsM, t.customer, t.product_id, t.product_name, t.ship_date, t.note, t.unit || '', t.sort_order, t.id, t.ordered_qty || t.qty]);
        }
        done.push(p.lot + ' ×' + p.qty);
        continue;
      }
      p.seq = ''; // locked category: the system always issues the next serial
      let prefix;
      try { prefix = lotPrefix(cfg, p); } catch (e) { if (e instanceof UserError) throw new UserError(tag + e.message); throw e; }
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [prefix]);
      let seq = p.seq;
      if (seq && !/^[A-Z]$/.test(seq)) throw new UserError(tag + '批次序號只能是 A 到 Z');
      if (!seq) {
        const n = await nextSeq(client, prefix);
        if (n > 25) throw new UserError(tag + '這個批號的序號已用到 Z，請手動選擇序號');
        seq = String.fromCharCode(65 + n);
      }
      const isMat = cfg.cats[p.cat].rule === 'material';
      const lot = prefix + '-' + seq;
      const vals = [lot, operator, p.cat, isMat ? t.variety : p.variety, p.qty, isMat ? p.matDate : null, isMat ? (p.matArr || '') : null];
      if (i === 0) {
        await client.query(
          `UPDATE tasks SET status='done', lot=$1, completed_at=now(), operator=$2, cat=$3, variety=$4,
             qty=$5, ordered_qty=COALESCE(ordered_qty, qty), mat_date=$6, mat_arr=$7 WHERE id=$8`, [...vals, t.id]);
      } else {
        await client.query(
          `INSERT INTO tasks (customer, product_id, product_name, ship_date, note, unit, sort_order, parent_id, ordered_qty, status,
             lot, completed_at, operator, cat, variety, qty, mat_date, mat_arr)
           VALUES ($8,$9,$10,$11,$12,$13,$14,$15,$16,'done',$1,now(),$2,$3,$4,$5,$6,$7)`,
          [...vals, t.customer, t.product_id, t.product_name, t.ship_date, t.note, t.unit || '', t.sort_order, t.id, t.ordered_qty || t.qty]);
      }
      done.push(lot + ' ×' + p.qty);
    }
    const rest = t.qty - total;
    if (rest > 0) {
      await client.query(
        `INSERT INTO tasks (customer, product_id, product_name, cat, variety, qty, ordered_qty, ship_date, note, sort_order, parent_id, unit)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [t.customer, t.product_id, t.product_name, t.cat, t.variety, rest, t.ordered_qty || t.qty, t.ship_date, t.note, t.sort_order, t.id, t.unit || '']
      );
    }
    await stockIn(client, t, done.length ? done[done.length - 1].split(' ×')[0] : '', parseExtra(b.extra), operator, await extraExpiry(b, client), parsePack(b));
    await bump(client);
    await client.query('COMMIT');
    res.json({ lot: done.map((d) => d.split(' ×')[0]).join('、'), lots: done, rest, extra: parseExtra(b.extra), auto: takeAuto(client) });
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}));

// ship an order from finished-goods stock instead of producing it; one or several batches (lot + expiry), each deducted separately
app.post('/api/stock/use', wrap(async (req, res) => {
  const b = req.body || {};
  const operator = str(b.operator, 50);
  if (!operator) throw new UserError('請先點選操作人');
  let want = (Array.isArray(b.allocations) ? b.allocations : []).map((a) => ({ lot: str(a.lot, 60), expiry: a.expiry == null ? null : str(a.expiry, 10), qty: parseInt(a.qty, 10) }));
  if (!want.length && b.lot) want = [{ lot: str(b.lot, 60), expiry: b.expiry == null ? null : str(b.expiry, 10), qty: parseInt(b.qty, 10) }]; // older page: one lot
  if (!want.length || want.length > 20) throw new UserError('請選擇要出貨的批次');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(`SELECT * FROM tasks WHERE id=$1 FOR UPDATE`, [parseInt(b.taskId, 10)]);
    const t = rows[0];
    if (!t || t.status !== 'open') throw new UserError('這筆已經完成或取消了，請重新整理');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['stock' + t.product_id]);
    // ledger is in the small unit; a 箱 order draws whole boxes (pack size) from each batch
    const { rows: pr } = await client.query('SELECT pack_size, base_unit FROM products WHERE id=$1', [t.product_id]);
    let ku = t.unit || '', f = 1;
    if (ku === '箱') { if (!pr[0] || !pr[0].pack_size || !pr[0].base_unit) throw new UserError('這個品項還沒設定「一箱幾桶（瓶）」'); ku = pr[0].base_unit; f = pr[0].pack_size; }
    const { rows: rawBals } = await client.query(
      `SELECT lot, expiry, SUM(qty)::int AS n FROM stock_moves WHERE product_id=$1 AND unit=$2 GROUP BY lot, expiry HAVING SUM(qty) > 0 ORDER BY (expiry = ''), expiry, MIN(created_at)`, [t.product_id, ku]);
    const bals = rawBals.map((r) => ({ lot: r.lot, expiry: r.expiry, n: Math.floor(r.n / f) })).filter((r) => r.n > 0);
    const take = new Map(); // "lot|expiry" -> qty
    const addTake = (lot, expiry, q) => { const k = lot + '|' + expiry; take.set(k, (take.get(k) || 0) + q); };
    for (const w of want) {
      if (!w.qty || w.qty < 1) throw new UserError('每個批次的數量要大於 0');
      if (w.expiry != null) { addTake(w.lot, w.expiry, w.qty); continue; }
      let left = w.qty; // no expiry given: draw from that lot, earliest expiry first
      for (const r of bals.filter((x) => x.lot === w.lot)) { const q = Math.min(left, r.n - (take.get(r.lot + '|' + r.expiry) || 0)); if (q > 0) { addTake(r.lot, r.expiry, q); left -= q; } }
      if (left > 0) throw new UserError('批號 ' + w.lot + ' 的庫存不夠');
    }
    let total = 0; const ship = [];
    for (const [k, q] of take) {
      const [lot, expiry] = [k.slice(0, k.lastIndexOf('|')), k.slice(k.lastIndexOf('|') + 1)];
      const have = (bals.find((x) => x.lot === lot && x.expiry === expiry) || { n: 0 }).n;
      if (q > have) throw new UserError('批號 ' + lot + (expiry ? '（效期 ' + expiry + '）' : '') + ' 的庫存只有 ' + have);
      total += q; ship.push({ lot, expiry, qty: q });
    }
    if (total > t.qty) throw new UserError('合計 ' + total + ' 超過訂單數量 ' + t.qty);
    await client.query(
      `UPDATE tasks SET status='done', lot=$1, completed_at=now(), operator=$2, qty=$3, ordered_qty=COALESCE(ordered_qty, qty), from_stock=TRUE, ship_lots=$4 WHERE id=$5`,
      [[...new Set(ship.map((x) => x.lot))].join('、'), operator, total, JSON.stringify(ship), t.id]);
    for (const x of ship) {
      await client.query(
        `INSERT INTO stock_moves (product_id, product_name, unit, lot, expiry, qty, kind, task_id, customer, operator, note)
         VALUES ($1,$2,$3,$4,$5,$6,'use',$7,$8,$9,$10)`,
        [t.product_id, t.product_name, ku, x.lot, x.expiry, -x.qty * f, t.id, t.customer, operator, '庫存出貨']);
    }
    const rest = t.qty - total;
    if (rest > 0) {
      await client.query(
        `INSERT INTO tasks (customer, product_id, product_name, cat, variety, qty, ordered_qty, ship_date, note, sort_order, parent_id, unit, use_stock)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [t.customer, t.product_id, t.product_name, t.cat, t.variety, rest, t.ordered_qty || t.qty, t.ship_date, t.note, t.sort_order, t.id, t.unit || '', !!t.use_stock]);
    }
    await bump(client);
    await client.query('COMMIT');
    res.json({ lot: [...new Set(ship.map((x) => x.lot))].join('、'), lots: ship, rest });
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}));

// put finished goods into stock directly: product, lot, expiry date and the quantity actually received
app.post('/api/stock/in', wrap(async (req, res) => {
  const b = req.body || {};
  const operator = str(b.operator, 50), unit = str(b.unit, 10), lot = str(b.lot, 60).toUpperCase().replace(/\s/g, ''), expiry = str(b.expiry, 10);
  const qty = parseInt(b.qty, 10), pid = parseInt(b.productId, 10);
  if (!operator) throw new UserError('請先點選操作人');
  if (!UNITS.includes(unit)) throw new UserError('請選擇單位（桶、箱、瓶）');
  if (!(lot === NO_LOT || LOT_RE.test(lot))) throw new UserError('請填批號：英文與數字，例如 HP101-A（沒有批號請填「無批號」）');
  if (expiry && !isDate(expiry)) throw new UserError('有效日期格式不對');
  if (!qty || qty < 1 || qty > 100000) throw new UserError('入庫數量要大於 0');
  const pack = parsePack(b);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['stock' + pid]);
    const pr = await client.query('SELECT name FROM products WHERE id=$1', [pid]);
    if (!pr.rows[0]) throw new UserError('找不到這個品項');
    const L = await toLedger(client, pid, unit, qty, pack);
    await client.query(
      `INSERT INTO stock_moves (product_id, product_name, unit, lot, expiry, qty, kind, operator, note) VALUES ($1,$2,$3,$4,$5,$6,'make',$7,$8)`,
      [pid, pr.rows[0].name, L.unit, lot, expiry || await defaultExpiry(client), L.qty, operator, str(b.note, 100) || '直接入庫']);
    const auto = await autoFromStock(client, [pid]);
    await bump(client);
    await client.query('COMMIT');
    res.json({ ok: true, auto });
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}));

// set how many 桶/瓶 are in one 箱 for a product (asked once, remembered)
app.post('/api/products/:id/pack', wrap(async (req, res) => {
  const pack = parsePack(req.body || {});
  if (!pack) throw new UserError('請填一箱的入數');
  const { rowCount } = await pool.query('UPDATE products SET pack_size=$1, base_unit=$2 WHERE id=$3', [pack.size, pack.base, req.params.id]);
  if (!rowCount) throw new UserError('找不到這個品項');
  await bump();
  res.json({ ok: true });
}));

// a finished order that is not going out (customer cancelled / took less): move the goods into stock, keep the lot
app.post('/api/tasks/:id/to-stock', wrap(async (req, res) => {
  const b = req.body || {};
  const operator = str(b.operator, 50);
  if (!operator) throw new UserError('請先點選操作人');
  const expiryIn = str(b.expiry, 10);
  if (expiryIn && !isDate(expiryIn)) throw new UserError('有效日期格式不對');
  const pack = parsePack(b);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query('SELECT * FROM tasks WHERE id=$1 FOR UPDATE', [req.params.id]);
    const t = rows[0];
    if (!t || t.status !== 'done') throw new UserError('只有已完成的訂單可以轉成庫存');
    if (t.from_stock) throw new UserError('這張單本來就是用庫存出貨的');
    if (t.delivery_status === 'delivered' || t.delivery_status === 'failed') throw new UserError('這張單已經配送過了，不能轉庫存');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['stock' + t.product_id]);
    const dup = await client.query(`SELECT 1 FROM stock_moves WHERE task_id=$1 AND kind='make' AND note LIKE '訂單轉庫存%'`, [t.id]);
    if (dup.rowCount) throw new UserError('這張單已經轉過庫存了');
    const expiry = expiryIn || await defaultExpiry(client, t.completed_at ? taipeiDate(new Date(t.completed_at)) : null);
    await stockIn(client, t, t.lot || NO_LOT, t.qty, operator, expiry, pack, '訂單轉庫存（' + t.customer + '）');
    await client.query(`UPDATE tasks SET delivery_status='legacy', note=TRIM(COALESCE(note,'') || ' 【已轉庫存】') WHERE id=$1`, [t.id]);
    await bump(client);
    await client.query('COMMIT');
    res.json({ ok: true, qty: t.qty, unit: t.unit || '', auto: takeAuto(client) });
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}));

// 補登多做的數量：完成時忘了填「多做的」，事後從生產紀錄補進成品庫存（用這張單的批號）
app.post('/api/tasks/:id/extra', wrap(async (req, res) => {
  const b = req.body || {};
  const operator = str(b.operator, 50), qty = parseExtra(b.qty);
  if (!operator) throw new UserError('請先點選操作人');
  if (!qty) throw new UserError('請填多做的數量');
  const expiryIn = str(b.expiry, 10);
  if (expiryIn && !isDate(expiryIn)) throw new UserError('有效日期格式不對');
  const pack = parsePack(b);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query('SELECT * FROM tasks WHERE id=$1 FOR UPDATE', [req.params.id]);
    const t = rows[0];
    if (!t || t.status !== 'done') throw new UserError('只有已完成的生產可以補登');
    if (t.from_stock) throw new UserError('這張單是用庫存出貨的，沒有生產可以補登');
    if (t.completed_at && Date.now() - new Date(t.completed_at).getTime() > 60 * 86400000) throw new UserError('超過 60 天的生產不能補登，請用「＋ 新增入庫」');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['stock' + t.product_id]);
    const lots = String(t.lot || '').split('、').map((x) => x.trim()).filter(Boolean);
    const lot = lots.length ? lots[lots.length - 1] : NO_LOT;
    const expiry = expiryIn || await defaultExpiry(client, t.completed_at ? taipeiDate(new Date(t.completed_at)) : null);
    await stockIn(client, t, lot, qty, operator, expiry, pack, '補登多做（' + t.customer + '）');
    await bump(client);
    await client.query('COMMIT');
    res.json({ ok: true, lot, qty, unit: t.unit || '', auto: takeAuto(client) });
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}));

// fill in / correct the expiry date of an existing batch
app.post('/api/stock/expiry', wrap(async (req, res) => {
  const b = req.body || {};
  const operator = str(b.operator, 50), lot = str(b.lot, 60), unit = str(b.unit, 10), from = str(b.from, 10), expiry = str(b.expiry, 10), pid = parseInt(b.productId, 10);
  if (!operator) throw new UserError('請先點選操作人');
  if (!isDate(expiry)) throw new UserError('請選擇有效日期');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['stock' + pid]);
    const { rowCount } = await client.query(`UPDATE stock_moves SET expiry=$1 WHERE product_id=$2 AND unit=$3 AND lot=$4 AND expiry=$5`, [expiry, pid, unit, lot, from]);
    if (!rowCount) throw new UserError('找不到這個批次，請重新整理');
    await bump(client);
    await client.query('COMMIT');
    res.json({ ok: true });
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}));

// stock count / scrap: signed adjustment with a reason
app.post('/api/stock/adjust', wrap(async (req, res) => {
  const b = req.body || {};
  const operator = str(b.operator, 50), note = str(b.note, 100), lot = str(b.lot, 60), unit = str(b.unit, 10), expiry = str(b.expiry, 10);
  const delta = parseInt(b.delta, 10), pid = parseInt(b.productId, 10);
  if (!operator) throw new UserError('請先點選操作人');
  if (!delta || Math.abs(delta) > 100000) throw new UserError('請輸入要增減的數量（負數＝減少）');
  if (!note) throw new UserError('請寫原因（例如：報廢、盤點差異）');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['stock' + pid]);
    const pr = await client.query('SELECT name FROM products WHERE id=$1', [pid]);
    if (!pr.rows[0]) throw new UserError('找不到這個品項');
    const have = (await client.query(`SELECT COALESCE(SUM(qty),0)::int AS n FROM stock_moves WHERE product_id=$1 AND lot=$2 AND unit=$3 AND expiry=$4`, [pid, lot, unit, expiry])).rows[0].n;
    if (have + delta < 0) throw new UserError('庫存只有 ' + have + '，不能減到負數');
    await client.query(
      `INSERT INTO stock_moves (product_id, product_name, unit, lot, expiry, qty, kind, operator, note) VALUES ($1,$2,$3,$4,$5,$6,'adjust',$7,$8)`,
      [pid, pr.rows[0].name, unit, lot, expiry, delta, operator, note]);
    await bump(client);
    await client.query('COMMIT');
    res.json({ ok: true });
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}));

// one production batch shared by several orders: one lot for all
app.post('/api/tasks/finish-batch', wrap(async (req, res) => {
  const b = req.body || {};
  const operator = str(b.operator, 50);
  if (!operator) throw new UserError('請先點選操作人');
  const items = (Array.isArray(b.items) ? b.items : []).map((x) => ({ id: parseInt(x.id, 10), qty: parseInt(x.qty, 10) }));
  if (items.length < 1) throw new UserError('請至少選一筆訂單');
  if (items.length > 30) throw new UserError('一次最多 30 筆');
  if (items.some((x) => !x.id || !x.qty || x.qty < 1)) throw new UserError('每一筆的數量都要大於 0');
  const p = { cat: str(b.cat, 2), variety: str(b.variety, 2), matDate: str(b.matDate, 4), matArr: str(b.matArr, 1) };
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const cfg = await getConfig(client);
    const noLot = b.noLot === true;
    if (!noLot && !cfg.cats[p.cat]) throw new UserError(p.cat ? '沒有這個類別代碼：' + p.cat : '請先選擇產品類別');
    let lot;
    if (noLot) lot = NO_LOT;
    else if (isAuto(cfg, p.cat)) {
      const prefix = lotPrefix(cfg, p);
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [prefix]);
      const n = await nextSeq(client, prefix);
      if (n > 25) throw new UserError('這個批號的序號已用到 Z');
      lot = prefix + '-' + String.fromCharCode(65 + n);
    } else {
      lot = str(b.lot, 30).toUpperCase().replace(/\s/g, '');
      if (!LOT_RE.test(lot)) throw new UserError(LOT_FMT);
      const mm = parseMat(lot); p.matDate = mm.matDate; p.matArr = mm.matArr;
    }
    const isMat = !noLot && cfg.cats[p.cat].rule === 'material';
    const { rows } = await client.query(`SELECT * FROM tasks WHERE id = ANY($1::int[]) FOR UPDATE`, [items.map((x) => x.id)]);
    let rest = 0;
    for (const it of items) {
      const t = rows.find((r) => r.id === it.id);
      if (!t || t.status !== 'open') throw new UserError('有訂單已經完成或取消了，請重新整理');
      if (it.qty > t.qty) throw new UserError(t.customer + '：數量需介於 1 到 ' + t.qty);
      const { rows: pr } = await client.query('SELECT components FROM products WHERE id=$1', [t.product_id]);
      if (pr[0] && (pr[0].components || []).length) throw new UserError('禮盒不能和其他訂單一起完成，請個別完成');
      await client.query(
        `UPDATE tasks SET status='done', lot=$1, completed_at=now(), operator=$2, cat=$3, variety=$4,
           qty=$5, ordered_qty=COALESCE(ordered_qty, qty), mat_date=$6, mat_arr=$7 WHERE id=$8`,
        [lot, operator, noLot ? t.cat : p.cat, noLot || isMat ? t.variety : (p.variety || t.variety), it.qty, isMat ? p.matDate : null, isMat ? (p.matArr == null ? null : p.matArr) : null, t.id]);
      if (t.qty - it.qty > 0) {
        rest++;
        await client.query(
          `INSERT INTO tasks (customer, product_id, product_name, cat, variety, qty, ordered_qty, ship_date, note, sort_order, parent_id, unit)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
          [t.customer, t.product_id, t.product_name, t.cat, t.variety, t.qty - it.qty, t.ordered_qty || t.qty, t.ship_date, t.note, t.sort_order, t.id, t.unit || '']);
      }
    }
    if (noLot) await client.query('UPDATE products SET no_lot=TRUE WHERE id IN (SELECT product_id FROM tasks WHERE id = ANY($1::int[]))', [items.map((x) => x.id)]);
    await bump(client);
    await client.query('COMMIT');
    res.json({ lot, count: items.length, rest });
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}));

app.post('/api/tasks/:id/lot', wrap(async (req, res) => {
  const lot = str(req.body && req.body.lot, 30).toUpperCase();
  if (!LOT_RE.test(lot)) throw new UserError(LOT_FMT);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(`SELECT * FROM tasks WHERE id=$1 AND status='done' FOR UPDATE`, [req.params.id]);
    const t = rows[0];
    if (!t) throw new UserError('找不到這筆紀錄');
    if (t.lot !== lot) {
      const hist = (t.lot_history || []).concat([{ at: new Date().toISOString(), from: t.lot, to: lot }]);
      await client.query(`UPDATE tasks SET lot=$1, lot_history=$2 WHERE id=$3`, [lot, JSON.stringify(hist), t.id]);
      await bump(client);
    }
    await client.query('COMMIT');
    res.json({ ok: true });
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}));

/* 生產紀錄回頭修改：客戶、品項、數量、批號、多做轉庫存、出貨日、操作人、完成時間、備註。
   每次修改都留紀錄（誰、何時、改了什麼）。批號改了，庫存和用這批出貨的單一起改，出貨單才不會印錯。 */
const EDIT_LABEL = { customer: '客戶', product: '品項', qty: '數量', unit: '單位', lot: '批號', shipDate: '出貨日', operator: '操作人', completedAt: '完成時間', note: '備註', extra: '多做轉庫存' };
function parseTaipeiDT(v) { // 'YYYY-MM-DDTHH:MM'（台灣時間）
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(String(v || ''));
  if (!m) return null;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4] - 8, +m[5]));
  return isNaN(d) ? null : d;
}
app.post('/api/tasks/:id/edit-done', wrap(async (req, res) => {
  const b = req.body || {};
  const editor = str(b.editor, 20);
  if (!editor) throw new UserError('請先點選是誰在修改');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(`SELECT * FROM tasks WHERE id=$1 FOR UPDATE`, [req.params.id]);
    const t = rows[0];
    if (!t || t.status !== 'done') throw new UserError('只有已完成的紀錄能在這裡修改；還沒完成的請到訂單修改');
    const ch = {}, set = {};
    const { rows: ex } = await client.query(
      `SELECT unit, lot, expiry, SUM(qty)::int AS n FROM stock_moves WHERE task_id=$1 AND kind='make' AND note NOT LIKE '訂單轉庫存%' GROUP BY unit, lot, expiry`, [t.id]);
    const hasExtra = ex.some((e) => e.n !== 0);
    // 客戶
    if (b.customer !== undefined) {
      const c = str(b.customer, 60);
      if (!c) throw new UserError('客戶不能空白');
      if (c !== t.customer) { ch.customer = [t.customer, c]; set.customer = c; }
    }
    // 品項
    if (b.productId !== undefined && +b.productId !== t.product_id) {
      if (t.from_stock) throw new UserError('庫存出貨的單不能改品項：請按視窗裡的「退回庫存」，訂單回到待生產後再改');
      if (t.contents) throw new UserError('禮盒紀錄不能改品項');
      if (hasExtra) throw new UserError('這筆有多做轉進庫存，不能直接改品項：請先把「多做轉庫存」改成 0');
      const { rows: pr } = await client.query('SELECT * FROM products WHERE id=$1', [parseInt(b.productId, 10) || 0]);
      if (!pr[0]) throw new UserError('找不到這個品項');
      ch.product = [t.product_name, pr[0].name];
      Object.assign(set, { product_id: pr[0].id, product_name: pr[0].name, cat: pr[0].cat, variety: pr[0].variety });
    }
    // 數量、單位
    if (b.qty !== undefined || b.unit !== undefined) {
      const q = b.qty === undefined ? t.qty : parseInt(b.qty, 10), u = b.unit === undefined ? (t.unit || '') : str(b.unit, 4);
      if (!(q >= 1 && q <= 100000)) throw new UserError('數量要是 1 以上的整數');
      if (u && !UNITS.includes(u)) throw new UserError('單位只能是桶、箱或瓶');
      if ((q !== t.qty || u !== (t.unit || '')) && t.from_stock) throw new UserError('庫存出貨的單不能改數量或單位：請按視窗裡的「退回庫存」，訂單回到待生產後再改');
      if (q !== t.qty) { ch.qty = [t.qty, q]; set.qty = q; }
      if (u !== (t.unit || '')) { ch.unit = [t.unit || '', u]; set.unit = u; }
    }
    // 出貨日、操作人、備註、完成時間
    if (b.shipDate !== undefined) {
      const d = str(b.shipDate, 10);
      if (!isDate(d)) throw new UserError('出貨日格式不對');
      const cur = typeof t.ship_date === 'string' ? t.ship_date.slice(0, 10) : taipeiDate(t.ship_date);
      if (d !== cur) {
        if (t.trip_id && !['delivered', 'failed'].includes(t.delivery_status)) throw new UserError('司機已經把這張排進路線了，要改出貨日請先從路線拿掉');
        ch.shipDate = [cur, d]; set.ship_date = d;
      }
    }
    if (b.operator !== undefined) {
      const o = str(b.operator, 20);
      if (!o) throw new UserError('操作人不能空白');
      if (o !== (t.operator || '')) { ch.operator = [t.operator || '', o]; set.operator = o; }
    }
    if (b.note !== undefined) {
      const n = str(b.note, 200);
      if (n !== (t.note || '')) { ch.note = [t.note || '', n]; set.note = n; }
    }
    if (b.completedAt) {
      const d = parseTaipeiDT(b.completedAt);
      if (!d) throw new UserError('完成時間格式不對');
      if (d.getTime() > Date.now() + 5 * 60000) throw new UserError('完成時間不能是未來');
      if (d.getTime() < Date.now() - 400 * 86400000) throw new UserError('完成時間太早了');
      if (!t.completed_at || Math.abs(d - new Date(t.completed_at)) >= 60000) { ch.completedAt = [t.completed_at, d.toISOString()]; set.completed_at = d.toISOString(); }
    }
    // 批號（可以一次改好幾個批號）
    const lotNote = [];
    if (Array.isArray(b.lots)) {
      const oldLots = String(t.lot || '').split('、').map((x) => x.trim());
      if (b.lots.length !== oldLots.length) throw new UserError('批號數量對不上，請重新整理');
      const newLots = b.lots.map((x) => str(x, 30).toUpperCase().replace(/\s/g, ''));
      if (newLots.join('、') !== String(t.lot || '')) {
        if (t.from_stock) throw new UserError('庫存出貨的批號由庫存決定，不能在這裡改；要改請到「庫存」改那一批的批號');
        if (t.contents) throw new UserError('禮盒的內容物批號不能在這裡改');
        newLots.forEach((l) => { if (!(LOT_RE.test(l) || l === NO_LOT)) throw new UserError(LOT_FMT); });
        const pid = set.product_id || t.product_id;
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['stock' + pid]);
        for (let i = 0; i < oldLots.length; i++) {
          const from = oldLots[i], to = newLots[i];
          if (from === to) continue;
          // 這張單多做進庫存的那一批也要改名；如果同一批號也有別的生產入庫，就只改這張單自己的那部分
          const { rows: others } = await client.query(
            `SELECT 1 FROM stock_moves WHERE product_id=$1 AND lot=$2 AND kind IN ('make','in','adjust') AND (task_id IS DISTINCT FROM $3) LIMIT 1`, [pid, from, t.id]);
          const { rows: mine } = await client.query(`SELECT 1 FROM stock_moves WHERE task_id=$1 AND lot=$2 AND kind='make' LIMIT 1`, [t.id, from]);
          if (mine.length && !others.length) {
            await client.query(`UPDATE stock_moves SET lot=$3 WHERE product_id=$1 AND lot=$2`, [pid, from, to]);
            const { rows: used } = await client.query(
              `SELECT id, lot, ship_lots FROM tasks WHERE product_id=$1 AND from_stock AND ship_lots @> $2::jsonb FOR UPDATE`, [pid, JSON.stringify([{ lot: from }])]);
            for (const u of used) {
              const sl = (u.ship_lots || []).map((x) => (x.lot === from ? { ...x, lot: to } : x));
              const lt = String(u.lot || '').split('、').map((x) => (x === from ? to : x)).join('、');
              await client.query(`UPDATE tasks SET ship_lots=$1, lot=$2 WHERE id=$3`, [JSON.stringify(sl), lt, u.id]);
            }
            if (used.length) lotNote.push('用這批出貨的 ' + used.length + ' 張單也一起改了');
          } else if (mine.length) {
            const { rows: bal } = await client.query(`SELECT COALESCE(SUM(qty),0)::int AS n FROM stock_moves WHERE product_id=$1 AND lot=$2`, [pid, from]);
            const myN = ex.filter((e) => e.lot === from).reduce((a, e) => a + e.n, 0);
            if (bal[0].n < myN) throw new UserError('批號 ' + from + ' 多做的庫存已經出貨了一部分，又和別的生產同批號，不能自動改；請先到「庫存」調整');
            await client.query(`UPDATE stock_moves SET lot=$3 WHERE task_id=$1 AND lot=$2 AND kind='make'`, [t.id, from, to]);
          }
        }
        const lot = newLots.join('、');
        ch.lot = [t.lot, lot];
        set.lot = lot;
        set.lot_history = JSON.stringify((t.lot_history || []).concat([{ at: new Date().toISOString(), from: t.lot, to: lot }]));
      }
    }
    // 多做轉庫存的數量（打錯了改正）
    let autoOut = [];
    if (Array.isArray(b.extras)) {
      if (t.from_stock) throw new UserError('庫存出貨的單沒有多做');
      const pid = set.product_id || t.product_id;
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['stock' + pid]);
      for (const e of b.extras) {
        const unit = str(e.unit, 4), want = parseInt(e.n, 10);
        if (!(want >= 0 && want <= 100000)) throw new UserError('多做的數量要是 0 以上的整數');
        const rowsU = ex.filter((x) => x.unit === unit);
        const cur = rowsU.reduce((a, x) => a + x.n, 0);
        if (want === cur) continue;
        if (!rowsU.length) throw new UserError('這筆沒有多做紀錄；要新增請用「＋補登多做」');
        const lot = set.lot ? String(set.lot).split('、').slice(-1)[0] : rowsU[rowsU.length - 1].lot;
        const exp = rowsU[rowsU.length - 1].expiry || '';
        const delta = want - cur;
        if (delta < 0) {
          const { rows: bal } = await client.query(`SELECT COALESCE(SUM(qty),0)::int AS n FROM stock_moves WHERE product_id=$1 AND unit=$2 AND lot=$3`, [pid, unit, lot]);
          if (bal[0].n < -delta) throw new UserError('多做的庫存已經出貨了 ' + (cur - bal[0].n) + ' ' + unit + '，最少只能改成 ' + (cur - bal[0].n));
        }
        await client.query(
          `INSERT INTO stock_moves (product_id, product_name, unit, lot, expiry, qty, kind, task_id, customer, operator, note) VALUES ($1,$2,$3,$4,$5,$6,'make',$7,$8,$9,'修正多做數量')`,
          [pid, set.product_name || t.product_name, unit, lot, exp, delta, t.id, set.customer || t.customer, editor]);
        ch.extra = [cur + ' ' + unit, want + ' ' + unit];
        if (delta > 0) autoOut = autoOut.concat(await autoFromStock(client, [pid]));
      }
    }
    const keys = Object.keys(ch);
    if (!keys.length) { await client.query('ROLLBACK'); return res.json({ ok: true, changed: [] }); }
    const cols = Object.keys(set);
    if (cols.length) {
      const log = (t.edit_log || []).concat([{ at: new Date().toISOString(), by: editor, ch }]).slice(-50);
      cols.push('edit_log'); set.edit_log = JSON.stringify(log);
      await client.query(`UPDATE tasks SET ${cols.map((c, i) => c + '=$' + (i + 2)).join(', ')} WHERE id=$1`, [t.id, ...cols.map((c) => set[c])]);
    } else {
      const log = (t.edit_log || []).concat([{ at: new Date().toISOString(), by: editor, ch }]).slice(-50);
      await client.query(`UPDATE tasks SET edit_log=$2 WHERE id=$1`, [t.id, JSON.stringify(log)]);
    }
    await bump(client);
    await client.query('COMMIT');
    res.json({ ok: true, changed: keys.map((k) => EDIT_LABEL[k] || k), note: lotNote.join('；'), auto: autoOut });
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}));

/* products */
async function checkCat(cat, variety) {
  const cfg = await getConfig();
  if (!cat) return { cat: '', variety: '' };
  if (!cfg.cats[cat]) throw new UserError('沒有這個類別');
  if (cfg.cats[cat].rule === 'material') return { cat, variety: '' };
  if (!((cfg.varieties || {})[cat] || {})[variety]) throw new UserError('請選擇品種');
  return { cat, variety };
}
app.post('/api/products', wrap(async (req, res) => {
  const b = req.body || {};
  const name = str(b.name, 100), code = str(b.code, 40).toUpperCase() || null;
  if (!name) throw new UserError('請輸入品名／規格');
  const cv = await checkCat(str(b.cat, 2), str(b.variety, 2));
  if (!cv.cat) throw new UserError('請選擇類別');
  if (code) {
    const dup = await pool.query('SELECT name FROM products WHERE code=$1', [code]);
    if (dup.rowCount) throw new UserError('品號 ' + code + ' 已經是「' + dup.rows[0].name + '」');
  }
  const { rows } = await pool.query(
    `INSERT INTO products (name, cat, variety, code) VALUES ($1,$2,$3,$4) RETURNING *`,
    [name, cv.cat, cv.variety, code]);
  await bump();
  res.json(rows[0]);
}));
app.put('/api/products/:id', wrap(async (req, res) => {
  const b = req.body || {};
  const cv = await checkCat(str(b.cat, 2), str(b.variety, 2));
  const { rowCount } = await pool.query(`UPDATE products SET cat=$1, variety=$2 WHERE id=$3`, [cv.cat, cv.variety, req.params.id]);
  if (!rowCount) throw new UserError('找不到這個品項');
  // open orders of this product follow the new category
  await pool.query(`UPDATE tasks SET cat=$1, variety=$2 WHERE product_id=$3 AND status='open'`, [cv.cat, cv.variety, req.params.id]);
  await bump();
  res.json({ ok: true });
}));
app.put('/api/products/:id/components', wrap(async (req, res) => {
  const ids = (Array.isArray(req.body && req.body.ids) ? req.body.ids : []).map((x) => parseInt(x, 10)).filter(Boolean);
  const id = parseInt(req.params.id, 10);
  if (ids.includes(id)) throw new UserError('禮盒不能把自己當內容物');
  if (ids.length > 12) throw new UserError('內容物最多 12 項');
  if (ids.length) {
    const { rows } = await pool.query('SELECT id, components FROM products WHERE id = ANY($1::int[])', [ids]);
    if (rows.length !== new Set(ids).size) throw new UserError('找不到部分內容物品項');
    if (rows.some((r) => (r.components || []).length)) throw new UserError('內容物不能是另一個禮盒');
  }
  await pool.query('UPDATE products SET components=$1 WHERE id=$2', [JSON.stringify(ids), id]);
  await bump();
  res.json({ ok: true });
}));
app.post('/api/products/:id/toggle', wrap(async (req, res) => {
  await pool.query(`UPDATE products SET active = NOT active WHERE id=$1`, [req.params.id]);
  await bump();
  res.json({ ok: true });
}));

/* customers */
app.put('/api/customers/:id', wrap(async (req, res) => {
  const code = str(req.body && req.body.code, 40);
  await pool.query(`UPDATE customers SET code=$1 WHERE id=$2`, [code, req.params.id]);
  await bump();
  res.json({ ok: true });
}));

/* best-guess category for a product name; corrected by hand in 設定 when wrong */
const NOT_PRODUCED = /空桶|塑膠桶|運費|油瓶|花粉|蜂王|蜂蠟/;
function classify(name) {
  if (NOT_PRODUCED.test(name)) return { cat: '', variety: '', inactive: true };
  if (/禮盒/.test(name)) return { cat: '', variety: '' };
  if (/玫瑰|花露|蜜露/.test(name)) return { cat: 'R', variety: 'X1' };
  if (/糖漿/.test(name)) return { cat: 'S', variety: '' };
  if (/果樂茶/.test(name)) {
    const v = /檸檬/.test(name) ? '1' : /百香果|葡萄柚/.test(name) ? '2' : /芒果|柳橙|草莓/.test(name) ? '3' : /蜜桃|荔枝/.test(name) ? '4' : '';
    return { cat: v ? 'J' : '', variety: v };
  }
  if (/芥花/.test(name)) return { cat: 'O', variety: '2' };
  if (/苦茶油/.test(name)) return { cat: 'O', variety: '1' };
  if (/調和蜂蜜/.test(name)) return { cat: 'M', variety: '1' };
  if (/泰國/.test(name)) return { cat: 'P', variety: '2' };
  if (/琥珀/.test(name) && /龍眼/.test(name)) return { cat: 'P', variety: '2' };
  if (/嚴選龍眼/.test(name)) {
    const kg = (name.match(/([\d.]+)\s*公斤/) || [])[1];
    if (kg && parseFloat(kg) >= 1.2) return { cat: 'P', variety: '2' };
  }
  if (/黃金/.test(name) && /蜜/.test(name)) return { cat: 'P', variety: '3' };
  if (/龍眼|琥珀/.test(name)) return { cat: 'P', variety: '1' };
  if (/荔枝/.test(name)) return { cat: 'P', variety: '3' };
  if (/百花/.test(name)) return { cat: 'P', variety: '4' };
  if (/蜜/.test(name)) return { cat: 'P', variety: '4' };
  return { cat: '', variety: '' };
}

/* import sales history exported from 新高手: rows of {customerCode?, customer, code, name} */
app.post('/api/import-history', wrap(async (req, res) => {
  const list = Array.isArray(req.body && req.body.rows) ? req.body.rows : [];
  const rows = list.map((r) => ({
    customerCode: str(r.customerCode, 40), customer: str(r.customer, 100),
    code: str(r.code, 40).toUpperCase(), name: str(r.name, 120),
  })).filter((r) => r.customer && r.code && r.name);
  if (!rows.length) throw new UserError('檔案裡找不到可用的資料（需要客戶、品號、品名）');
  // most common name per product code
  const names = {};
  rows.forEach((r) => { names[r.code] = names[r.code] || {}; names[r.code][r.name] = (names[r.code][r.name] || 0) + 1; });
  const pairs = {};
  rows.forEach((r) => { const k = r.customer + '\u0000' + r.code; pairs[k] = (pairs[k] || 0) + 1; });
  const custCodes = {};
  rows.forEach((r) => { if (r.customerCode) custCodes[r.customer] = r.customerCode; });
  const client = await pool.connect();
  let newProducts = 0, guessed = 0, hidden = 0;
  try {
    await client.query('BEGIN');
    // make sure the 調和蜂蜜 category exists for the classifier
    const cfg = await getConfig(client);
    if (!cfg.cats.M) {
      cfg.cats.M = { name: '調和蜂蜜', rule: 'month' };
      cfg.varieties = cfg.varieties || {};
      cfg.varieties.M = Object.assign({ 1: '特A級調和蜂蜜' }, cfg.varieties.M || {});
      await client.query(`UPDATE config SET data=$1 WHERE id=1`, [JSON.stringify(cfg)]);
    }
    const idByCode = {};
    for (const [code, m] of Object.entries(names)) {
      const name = Object.entries(m).sort((a, b) => b[1] - a[1])[0][0];
      const g = classify(name);
      const r = await client.query(
        `INSERT INTO products (code, name, cat, variety, active) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (code) DO UPDATE SET name = EXCLUDED.name,
           cat = CASE WHEN products.cat = '' THEN EXCLUDED.cat ELSE products.cat END,
           variety = CASE WHEN products.cat = '' THEN EXCLUDED.variety ELSE products.variety END
         RETURNING id, (xmax = 0) AS inserted`, [code, name, g.cat, g.variety, !g.inactive]);
      idByCode[code] = r.rows[0].id;
      if (r.rows[0].inserted) { newProducts++; if (g.inactive) hidden++; else if (g.cat) guessed++; }
    }
    const customers = [...new Set(rows.map((r) => r.customer))];
    for (const c of customers) {
      await client.query(
        `INSERT INTO customers (name, code) VALUES ($1,$2)
         ON CONFLICT (name) DO UPDATE SET code = CASE WHEN EXCLUDED.code <> '' THEN EXCLUDED.code ELSE customers.code END`,
        [c, custCodes[c] || '']);
    }
    for (const [k, times] of Object.entries(pairs)) {
      const [c, code] = k.split('\u0000');
      await client.query(
        `INSERT INTO customer_products (customer, product_id, times) VALUES ($1,$2,$3)
         ON CONFLICT (customer, product_id) DO UPDATE SET times = GREATEST(customer_products.times, EXCLUDED.times)`,
        [c, idByCode[code], times]);
    }
    await bump(client);
    await client.query('COMMIT');
    res.json({ customers: customers.length, products: Object.keys(names).length, newProducts, guessed, hidden, pairs: Object.keys(pairs).length });
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}));

/* config */
app.put('/api/config', wrap(async (req, res) => {
  const c = req.body || {};
  if (!c.cats || typeof c.cats !== 'object' || !Array.isArray(c.people)) throw new UserError('設定資料不完整');
  for (const [k, v] of Object.entries(c.cats)) {
    if (!/^[A-Z]$/.test(k) || !v || !v.name || !['month', 'material'].includes(v.rule)) throw new UserError('類別設定格式不對：' + k);
  }
  const cur = await getConfig();
  delete c.driverPinSet;
  if (cur.driverPin) c.driverPin = cur.driverPin; else delete c.driverPin;
  if (cur.aliases) c.aliases = cur.aliases; else delete c.aliases;
  if (cur.lineGroups) c.lineGroups = cur.lineGroups; else delete c.lineGroups; // changed only through /api/line/groups
  if ('lineAuto' in cur) c.lineAuto = cur.lineAuto; else delete c.lineAuto; // changed only through /api/v2/line-auto
  delete c.lineReady; // learned LINE wording is only changed through /api/aliases
  await pool.query(`UPDATE config SET data=$1 WHERE id=1`, [JSON.stringify(c)]);
  await bump();
  res.json({ ok: true });
}));

/* LINE inbox: mark a message as turned into orders / not an order */
app.post('/api/line/inbox/:id', wrap(async (req, res) => {
  const b = req.body || {};
  const st = str(b.status, 10);
  if (!['done', 'dismissed', 'new'].includes(st)) throw new UserError('狀態不對');
  const ids = (Array.isArray(b.taskIds) ? b.taskIds : []).map((x) => parseInt(x, 10)).filter((x) => x > 0).slice(0, 30);
  const { rowCount } = await pool.query(`UPDATE line_msgs SET status=$1, task_ids=$2::jsonb, handled_at=now(), handled_by=$3 WHERE id=$4`, [st, JSON.stringify(ids), str(b.operator, 50), req.params.id]);
  if (!rowCount) throw new UserError('找不到這則 LINE 訊息');
  await bump();
  res.json({ ok: true });
}));
/* LINE groups the bot may read: approve a group that the bot was invited to, or stop reading one */
app.post('/api/line/groups', wrap(async (req, res) => {
  const b = req.body || {};
  const action = str(b.action, 10), id = str(b.id, 64), name = str(b.name, 30) || 'LINE 叫貨群';
  if (!['allow', 'remove'].includes(action) || !id) throw new UserError('參數不對');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(`SELECT data->'lineGroups' AS g FROM config WHERE id=1 FOR UPDATE`);
    const lg = (rows[0] && rows[0].g) || {};
    lg.allowed = Array.isArray(lg.allowed) ? lg.allowed : []; lg.pending = Array.isArray(lg.pending) ? lg.pending : [];
    lg.pending = lg.pending.filter((g) => g.id !== id);
    lg.allowed = lg.allowed.filter((g) => g.id !== id);
    if (action === 'allow') lg.allowed.push({ id, name, at: new Date().toISOString() });
    await client.query(`UPDATE config SET data = jsonb_set(data, '{lineGroups}', $1::jsonb) WHERE id=1`, [JSON.stringify(lg)]);
    await bump(client);
    await client.query('COMMIT');
    res.json({ ok: true });
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}));

/* remember how LINE messages name products / customers (learned when an order pasted from LINE is saved) */
app.post('/api/aliases', wrap(async (req, res) => {
  const b = req.body || {};
  const P = (Array.isArray(b.products) ? b.products : []).slice(0, 50), C = (Array.isArray(b.customers) ? b.customers : []).slice(0, 10);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(`SELECT data->'aliases' AS a FROM config WHERE id=1 FOR UPDATE`);
    const al = (rows[0] && rows[0].a) || {};
    al.p = al.p || {}; al.c = al.c || {};
    const ids = new Set((await client.query('SELECT id FROM products')).rows.map((r) => r.id));
    for (const x of P) {
      const k = str(x.key, 60), pid = parseInt(x.productId, 10), cu = str(x.customer, 100);
      if (!k || !ids.has(pid)) continue;
      delete al.p[k]; al.p[k] = pid;
      if (cu) { delete al.p[cu + '|' + k]; al.p[cu + '|' + k] = pid; }
    }
    for (const x of C) { const k = str(x.key, 60), n = str(x.name, 100); if (k.length >= 2 && n) { delete al.c[k]; al.c[k] = n; } }
    for (const m of [al.p, al.c]) { const ks = Object.keys(m); for (let i = 0; i < ks.length - 3000; i++) delete m[ks[i]]; }
    await client.query(`UPDATE config SET data = jsonb_set(data, '{aliases}', $1::jsonb) WHERE id=1`, [JSON.stringify(al)]);
    await bump(client);
    await client.query('COMMIT');
    res.json({ ok: true });
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}));

/* export */
app.get('/api/export.csv', wrap(async (req, res) => {
  const cfg = await getConfig();
  const { rows } = await pool.query(`SELECT * FROM tasks WHERE status='done' ORDER BY completed_at DESC`);
  const head = ['完成時間', '批號', '類別', '品項', '完成數量', '訂單數量', '單位', '客戶', '出貨日', '出貨方式', '操作人', '原料有效日', '到貨次序', '禮盒內容物批號', '庫存出貨批次（批號×數量，效期）', '備註'];
  const fmt = (d) => d ? new Date(d).toLocaleString('zh-TW', { timeZone: TZ, hour12: false }) : '';
  const lines = [head].concat(rows.map((t) => [fmt(t.completed_at), t.lot, t.contents ? '禮盒' : ((cfg.cats[t.cat] || {}).name || t.cat),
    t.product_name, t.qty, t.ordered_qty || t.qty, t.unit || '', t.customer, t.ship_date, t.ship_method || '', t.operator, t.mat_date || '', t.mat_arr || '', (t.contents || []).map((c) => c.name + ' ' + c.lot + '（' + c.date + '）').join('；'), (t.ship_lots || []).map((x) => x.lot + ' ×' + x.qty + '，效期 ' + (x.expiry || '未填')).join('；'), t.note || '']));
  const csv = '﻿' + lines.map((r) => r.map((c) => '"' + String(c == null ? '' : c).replace(/"/g, '""') + '"').join(',')).join('\r\n');
  const name = '生產紀錄_' + Object.values(taipeiParts()).join('') + '.csv';
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(name)}`);
  res.send(csv);
}));

/* static */
app.get('/vendor/Sortable.min.js', (req, res) =>
  res.sendFile(require.resolve('sortablejs/Sortable.min.js')));
/* ---------- delivery: driver page + delivery tracking (company truck) ---------- */
const DRIVERS_DEFAULT = ['陳宏安', '陳宏仲'];
const FAIL_REASONS = ['客戶不在', '拒收', '地址找不到', '其他'];
const driverFails = new Map();
const driversOf = (cfg) => (Array.isArray(cfg && cfg.drivers) && cfg.drivers.length ? cfg.drivers : DRIVERS_DEFAULT);
function sameStr(a, b) { a = String(a || ''); b = String(b || ''); let d = a.length ^ b.length; for (let i = 0; i < Math.max(a.length, b.length); i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0); return d === 0; }
const dAuth = (req, res, next) => (async () => {
  const ip = req.ip || 'x', f = driverFails.get(ip);
  if (f && f.n >= 8 && Date.now() - f.t < 10 * 60 * 1000) return res.status(429).json({ error: '輸入錯誤太多次，請 10 分鐘後再試' });
  const cfg = await getConfig();
  if (!cfg.driverPin) return res.status(403).json({ error: 'nopin' });
  if (!sameStr(req.get('x-driver-pin'), cfg.driverPin)) {
    driverFails.set(ip, { n: (f && Date.now() - f.t < 10 * 60 * 1000 ? f.n : 0) + 1, t: Date.now() });
    return res.status(401).json({ error: 'pin' });
  }
  driverFails.delete(ip); req.cfg = cfg; next();
})().catch((e) => { console.error(e); res.status(500).json({ error: '伺服器錯誤，請稍後再試' }); });
const dRoute = (m, p, fn) => app[m]('/driver-api' + p, (req, res, next) => dAuth(req, res, () => wrap(fn)(req, res)));
const isoOr = (v, max) => { const t = new Date(v); const now = Date.now(); return !v || isNaN(t) || t.getTime() > now + 120000 || t.getTime() < now - (max || 48) * 3600000 ? new Date() : t; };

async function driverToday(cfg) {
  const td = taipeiDate(new Date());
  const { rows } = await pool.query(
    `SELECT * FROM tasks WHERE ship_method='公司配送' AND (
        (status='open' AND ship_date <= $1)
     OR (status='done' AND delivery_status='')
     OR (status='done' AND delivery_status IN ('delivered','failed') AND delivery_at >= $2::timestamptz))
     ORDER BY id`, [td, td + 'T00:00:00+08:00']);
  const { rows: cu } = await pool.query(`SELECT name, address, lat, lng, recv_open, recv_close, recv_lunch_from, recv_lunch_to FROM customers`);
  const crow = {}; cu.forEach((c) => { crow[c.name] = c; });
  // planned order: best route over everything going out today (open or already produced)
  const live = rows.filter((t) => t.delivery_status === '' || t.delivery_status == null);
  const planned = {};
  try {
    const sp = smartPlan(live.map((t) => ({ ...t, status: 'open' })), cu, cfg, { aps: null, legs: legsGet, nowMin: nowMinTW(), need: [] });
    const r = (sp.routes || []).find((x) => x.date === td);
    if (r) { (r.points || []).forEach((p, i) => { planned[p.name] = { i, eta: DEL.hm(p.arrive) }; }); }
  } catch (e) { console.error('driver plan', e.message); }
  const by = {};
  rows.forEach((t) => { (by[t.customer] = by[t.customer] || []).push(t); });
  const stops = Object.keys(by).map((name) => {
    const ts = by[name], c = crow[name] || {};
    const st = ts.every((t) => t.delivery_status === 'delivered') ? 'delivered' : ts.some((t) => t.delivery_status === 'failed') && ts.every((t) => t.delivery_status !== '' && t.delivery_status != null) ? 'failed' : 'pending';
    const seq = ts.map((t) => t.stop_seq).filter((x) => x != null);
    const frozen = seq.length ? Math.min(...seq) : null;
    return {
      customer: name, address: c.address || '', lat: c.lat, lng: c.lng,
      win: c.recv_open ? { open: c.recv_open, close: c.recv_close, lunchFrom: c.recv_lunch_from, lunchTo: c.recv_lunch_to } : null,
      status: st, ready: ts.every((t) => t.status === 'done'),
      claimedBy: st === 'pending' ? ((ts.find((t) => t.trip_driver && (t.delivery_status === '' || t.delivery_status == null)) || {}).trip_driver || '') : '',
      items: ts.map((t) => ({ id: t.id, name: t.product_name, qty: t.qty, unit: t.unit || '', lot: t.status === 'done' ? t.lot : '', ready: t.status === 'done', note: t.note || '', status: t.delivery_status || '', issue: t.delivery_issue || '',
        shipDate: t.ship_date, claimedBy: t.delivery_status ? '' : (t.trip_driver || ''), seq: t.stop_seq, doneAt: t.delivery_at, by: t.delivered_by || '' })),
      doneAt: ts.map((t) => t.delivery_at).filter(Boolean).sort().pop() || null,
      by: (ts.find((t) => t.delivered_by) || {}).delivered_by || '',
      issue: (ts.find((t) => t.delivery_issue) || {}).delivery_issue || '',
      seq: frozen != null ? frozen : (planned[name] ? 1000 + planned[name].i : 5000),
      eta: planned[name] ? planned[name].eta : '', frozen: frozen != null,
    };
  });
  stops.sort((a, b) => (a.status === 'pending' ? 0 : 1) - (b.status === 'pending' ? 0 : 1) || a.seq - b.seq || a.customer.localeCompare(b.customer, 'zh-Hant'));
  return { date: td, drivers: driversOf(cfg), reasons: FAIL_REASONS, stops, now: new Date().toISOString() };
}
app.get('/driver', (req, res) => res.sendFile(path.join(__dirname, 'driver.html')));
const idList = (b) => (Array.isArray(b && b.taskIds) ? b.taskIds : []).map((x) => parseInt(x, 10)).filter(Boolean).slice(0, 50);
dRoute('get', '/today', async (req, res) => res.json(await driverToday(req.cfg)));
dRoute('post', '/depart', async (req, res) => {
  const b = req.body || {}, driver = str(b.driver, 20);
  if (!driversOf(req.cfg).includes(driver)) throw new UserError('請先選擇司機');
  const d = await driverToday(req.cfg);
  let ids = idList(b);
  if (!ids.length && Array.isArray(b.customers)) { // older page: whole customers
    const want = new Set(b.customers.map((x) => str(x, 80)));
    d.stops.filter((s) => want.has(s.customer)).forEach((s) => s.items.forEach((i) => { if (i.ready && !i.status && !i.claimedBy) ids.push(i.id); }));
  }
  ids = [...new Set(ids)];
  if (!ids.length) throw new UserError('請先勾選這趟要送的貨');
  const custSeq = {};
  d.stops.forEach((s) => s.items.forEach((i) => { if (i.claimedBy === driver && !i.status && i.seq != null) custSeq[s.customer] = Math.min(custSeq[s.customer] == null ? 1e9 : custSeq[s.customer], i.seq); }));
  let seq = Math.max(0, ...Object.values(custSeq)) + 1;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: lock } = await client.query(`SELECT id, customer, status, delivery_status, trip_driver FROM tasks WHERE id = ANY($1::int[]) AND ship_method='公司配送' ORDER BY id FOR UPDATE`, [ids]);
    if (lock.length !== ids.length) throw new UserError('有訂單已經不在配送清單裡，請重新整理');
    const byId = {}; lock.forEach((t) => { byId[t.id] = t; });
    for (const t of lock) {
      if (t.status !== 'done') throw new UserError('「' + t.customer + '」有一筆還沒做完，不能帶走');
      if (t.delivery_status) throw new UserError('「' + t.customer + '」有一筆已經處理過了，請重新整理');
      if (t.trip_driver && t.trip_driver !== driver) throw new UserError('「' + t.customer + '」的貨已經被 ' + t.trip_driver + ' 帶走了');
    }
    const { rows: tr } = await client.query(`INSERT INTO trips (driver, ship_date) VALUES ($1,$2) RETURNING id`, [driver, d.date]);
    for (const id of ids) {
      const c = byId[id].customer;
      if (custSeq[c] == null) custSeq[c] = seq++;
      await client.query(`UPDATE tasks SET trip_id=$1, trip_driver=$2, stop_seq=$3 WHERE id=$4 AND delivery_status=''`, [tr[0].id, driver, custSeq[c], id]);
    }
    await bump(client);
    await client.query('COMMIT');
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
  res.json({ ok: true });
});
dRoute('post', '/release', async (req, res) => {
  const b = req.body || {}, driver = str(b.driver, 20), ids = (Array.isArray(b.taskIds) ? b.taskIds : []).map((x) => parseInt(x, 10)).filter(Boolean).slice(0, 50);
  if (!driversOf(req.cfg).includes(driver)) throw new UserError('請先選擇司機');
  if (!ids.length) throw new UserError('沒有要放回去的貨');
  await pool.query(`UPDATE tasks SET trip_id=NULL, trip_driver='', stop_seq=NULL WHERE id = ANY($1::int[]) AND delivery_status='' AND trip_driver=$2`, [ids, driver]);
  await bump();
  res.json({ ok: true });
});
dRoute('post', '/done', async (req, res) => {
  const b = req.body || {}, driver = str(b.driver, 20), ids = idList(b);
  if (!driversOf(req.cfg).includes(driver)) throw new UserError('請先選擇司機');
  if (!ids.length) throw new UserError('沒有要完成的貨');
  const { rows } = await pool.query(`SELECT id, status, delivery_status, trip_driver FROM tasks WHERE id = ANY($1::int[]) AND ship_method='公司配送'`, [ids]);
  if (rows.some((t) => t.status !== 'done')) throw new UserError('有貨還沒完成生產，不能標已送達');
  const tk = rows.find((t) => !t.delivery_status && t.trip_driver && t.trip_driver !== driver);
  if (tk) throw new UserError('這批貨是 ' + tk.trip_driver + ' 帶走的');
  await pool.query(
    `UPDATE tasks SET delivery_status='delivered', delivery_at=$3, delivered_by=$2, delivery_issue=''
     WHERE id = ANY($1::int[]) AND status='done' AND delivery_status <> 'delivered'`, [ids, driver, isoOr(b.at)]);
  await bump();
  res.json({ ok: true });
});
// driver's phone position at 配送完成 → fills in a customer's map location when the customer has none yet
dRoute('post', '/geo', async (req, res) => {
  const b = req.body || {}, ids = idList(b);
  const lat = Number(b.lat), lng = Number(b.lng), acc = Number(b.acc);
  if (!ids.length || !(lat > 21.5 && lat < 26.5 && lng > 118 && lng < 123)) return res.json({ ok: true, saved: 0 });
  if (!(acc > 0 && acc <= 150)) return res.json({ ok: true, saved: 0 });
  const { rows } = await pool.query(`SELECT DISTINCT customer FROM tasks WHERE id = ANY($1::int[]) AND ship_method='公司配送' AND delivery_status='delivered'`, [ids]);
  let saved = 0;
  for (const r of rows) {
    const u = await pool.query(`INSERT INTO customers (name, lat, lng, geo_precision, geo_tried_at) VALUES ($1,$2,$3,'driver',now())
      ON CONFLICT (name) DO UPDATE SET lat=EXCLUDED.lat, lng=EXCLUDED.lng, geo_precision='driver', geo_tried_at=now() WHERE customers.lat IS NULL`, [r.customer, lat, lng]);
    saved += u.rowCount;
  }
  if (saved) await bump();
  res.json({ ok: true, saved });
});
dRoute('post', '/fail', async (req, res) => {
  const b = req.body || {}, driver = str(b.driver, 20), ids = idList(b), issue = str(b.issue, 40);
  if (!driversOf(req.cfg).includes(driver)) throw new UserError('請先選擇司機');
  if (!ids.length) throw new UserError('沒有要回報的貨');
  if (!FAIL_REASONS.includes(issue)) throw new UserError('請選擇異常原因');
  const { rows: fr } = await pool.query(`SELECT delivery_status, trip_driver FROM tasks WHERE id = ANY($1::int[])`, [ids]);
  const fk = fr.find((t) => !t.delivery_status && t.trip_driver && t.trip_driver !== driver);
  if (fk) throw new UserError('這批貨是 ' + fk.trip_driver + ' 帶走的');
  await pool.query(
    `UPDATE tasks SET delivery_status='failed', delivery_at=$3, delivered_by=$2, delivery_issue=$4
     WHERE id = ANY($1::int[]) AND status='done' AND ship_method='公司配送' AND delivery_status <> 'delivered'`, [ids, driver, isoOr(b.at), issue + (b.note ? '：' + str(b.note, 80) : '')]);
  await bump();
  res.json({ ok: true });
});
dRoute('post', '/undo', async (req, res) => {
  const b = req.body || {}, ids = idList(b);
  if (!ids.length) throw new UserError('沒有要撤銷的貨');
  const { rowCount } = await pool.query(
    `UPDATE tasks SET delivery_status='', delivery_at=NULL, delivered_by='', delivery_issue=''
     WHERE id = ANY($1::int[]) AND ship_method='公司配送' AND delivery_status IN ('delivered','failed') AND delivery_at > now() - interval '15 minutes'`, [ids]);
  if (!rowCount) throw new UserError('超過 15 分鐘，無法撤銷，請聯絡辦公室');
  await bump();
  res.json({ ok: true });
});

// office side
app.put('/api/driver-settings', wrap(async (req, res) => {
  const b = req.body || {}, cur = await getConfig();
  const pin = str(b.pin, 20), drivers = Array.isArray(b.drivers) ? b.drivers.map((x) => str(x, 20)).filter(Boolean).slice(0, 10) : null;
  if (b.pin !== undefined && pin && pin.length < 4) throw new UserError('司機密碼至少 4 碼');
  const next = { ...cur, ...(pin ? { driverPin: pin } : {}), ...(drivers && drivers.length ? { drivers } : {}) };
  await pool.query(`UPDATE config SET data=$1 WHERE id=1`, [JSON.stringify(next)]);
  await bump();
  res.json({ ok: true });
}));
// pickup / logistics hand-off and re-dispatch
// change the delivery method of an order that is already finished (e.g. 自取 -> 公司配送), so it can enter / leave the driver list
app.post('/api/tasks/:id/method', wrap(async (req, res) => {
  const b = req.body || {}, m = str(b.method, 8), id = parseInt(req.params.id, 10);
  if (!SHIP_METHODS.includes(m)) throw new UserError('出貨方式只能是門市自取、公司配送或物流配送');
  const { rows } = await pool.query(`SELECT customer, ship_date, status, delivery_status FROM tasks WHERE id=$1`, [id]);
  const t = rows[0];
  if (!t || t.status !== 'done') throw new UserError('只有已完成的訂單能用這個改；還沒完成的請用編輯');
  if (['delivered', 'failed'].includes(t.delivery_status)) throw new UserError('這筆已經有配送結果了，不能再改');
  const sib = b.siblings === false ? `AND id=$2` : `AND (id=$2 OR (customer=$3 AND ship_date=$4))`;
  const { rowCount } = await pool.query(
    `UPDATE tasks SET ship_method=$1, delivery_status='', trip_id=NULL, trip_driver='', stop_seq=NULL,
       ship_date = CASE WHEN $1='公司配送' THEN GREATEST(ship_date, $5) ELSE ship_date END
     WHERE status='done' AND delivery_status IN ('', 'legacy') ${sib}`,
    [m, id, t.customer, t.ship_date, taipeiDate(new Date())]);
  if (m === '公司配送') await saveAddress(t.customer, b.address);
  await bump();
  res.json({ ok: true, changed: rowCount });
}));
app.post('/api/deliveries/handoff', wrap(async (req, res) => {
  const b = req.body || {}, ids = idList(b), operator = str(b.operator, 20), note = str(b.note, 60);
  if (!ids.length) throw new UserError('沒有選到訂單');
  await pool.query(
    `UPDATE tasks SET delivery_status='delivered', delivery_at=now(), delivered_by=$2, delivery_issue=$3
     WHERE id = ANY($1::int[]) AND status='done' AND ship_method <> '公司配送' AND delivery_status=''`, [ids, operator, note]);
  await bump();
  res.json({ ok: true });
}));
app.post('/api/deliveries/reopen', wrap(async (req, res) => {
  const ids = idList(req.body);
  if (!ids.length) throw new UserError('沒有選到訂單');
  await pool.query(
    `UPDATE tasks SET delivery_status='', delivery_at=NULL, delivered_by='', delivery_issue='', trip_id=NULL, trip_driver='', stop_seq=NULL, ship_date = GREATEST(ship_date, $2)
     WHERE id = ANY($1::int[]) AND status='done' AND delivery_status IN ('failed','delivered','legacy')`, [ids, taipeiDate(new Date())]);
  await bump();
  res.json({ ok: true });
}));

// 第二代：一個角色一個畫面（/v2），與舊看板共用同一個資料庫
require('./v2')(app, { pool, wrap, UserError, str, isDate, bump, getConfig, taipeiDate, lotPrefix, isAuto, LOT_RE, NO_LOT, UNITS,
  toLedger, defaultExpiry, dRoute, driversOf, rowTask, nextSeq, createOrders, autoFromStock });

app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));
app.get('/app.js', (req, res) => res.sendFile(path.join(__dirname, 'app.js')));

migrate()
  .then(() => legsLoad().catch((e) => console.error('legsLoad', e.message)))
  .then(() => app.listen(PORT, () => { console.log('生產看板已啟動，port ' + PORT); geoKick(5000); }))
  .catch((e) => { console.error('資料庫初始化失敗：', e.message); process.exit(1); });
