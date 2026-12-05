// =====================================================================
//  Sổ Nhà — Cloudflare Worker
//  • Đồng bộ dữ liệu giữa các máy (lưu trong Cloudflare D1)
//  • Gửi thông báo đẩy (Web Push) tới iPhone / Android / máy tính
//  • Chạy theo lịch (Cron) mỗi giờ để nhắc việc đến hạn
//
//  Cần cấu hình trên Cloudflare (xem README):
//    - Binding D1 tên  DB
//    - (Không bắt buộc) Secret HOUSE_KEY — nếu đặt thì app phải nhập đúng mã nhà
//    - Cron Trigger    0 * * * *
//  Không cần tạo khóa VAPID: Worker tự tạo lần đầu và lưu vào D1.
// =====================================================================

const VAPID_SUBJECT = 'mailto:sonha@fiddle.vn'; // email liên hệ cho dịch vụ push, đổi nếu muốn
const TZ_OFFSET_HOURS = 7; // giờ Việt Nam
const KINDS = new Set(['task', 'log', 'expense', 'config']);

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { headers: cors() });
    try {
      await ensureSchema(env);
      const url = new URL(request.url);
      if (url.pathname === '/' && request.method === 'GET') {
        return json({ app: 'Sổ Nhà API', ok: true, configured: !!env.DB, houseKey: !!env.HOUSE_KEY });
      }
      // Mã nhà là tùy chọn: chỉ kiểm tra khi đã đặt secret HOUSE_KEY
      if (env.HOUSE_KEY && !safeEqual(request.headers.get('X-House-Key') || '', env.HOUSE_KEY)) {
        return json({ error: 'Sai mã nhà' }, 401);
      }

      const body = request.method === 'POST' ? await request.json().catch(() => ({})) : {};
      switch (`${request.method} ${url.pathname}`) {
        case 'GET /ping':
          return json({ ok: true, time: Date.now() });
        case 'POST /sync':
          return json(await handleSync(env, body));
        case 'GET /vapid':
          return json({ publicKey: (await getVapid(env)).pub });
        case 'POST /subscribe':
          return json(await handleSubscribe(env, body));
        case 'POST /unsubscribe':
          await env.DB.prepare('DELETE FROM subs WHERE endpoint = ?').bind(String(body.endpoint || '')).run();
          return json({ ok: true });
        case 'POST /test-push':
          return json(await testPush(env, body));
        case 'GET /tide':
          return json(await getLiveTide(env, { force: url.searchParams.get('refresh') === '1' }));
        case 'POST /remind-now':
          return json(await runReminders(env, { force: true }));
        default:
          return json({ error: 'Không tìm thấy' }, 404);
      }
    } catch (e) {
      return json({ error: e.message || String(e) }, 500);
    }
  },

  async scheduled(event, env, ctx) {
    await ensureSchema(env);
    ctx.waitUntil(runReminders(env));
  },
};

// ---------------------------------------------------------------------
//  Tiện ích
// ---------------------------------------------------------------------
function cors() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-House-Key',
    'Access-Control-Max-Age': '86400',
  };
}
function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...cors() },
  });
}
function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

let schemaReady = false;
async function ensureSchema(env) {
  if (schemaReady) return;
  if (!env.DB) throw new Error('Chưa gắn D1 database với tên biến DB');
  await env.DB.batch([
    env.DB.prepare(
      'CREATE TABLE IF NOT EXISTS items (kind TEXT NOT NULL, id TEXT NOT NULL, data TEXT, updated_at INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, server_ts INTEGER NOT NULL, PRIMARY KEY (kind, id))'
    ),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_items_ts ON items (server_ts)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS subs (endpoint TEXT PRIMARY KEY, user TEXT, data TEXT NOT NULL, label TEXT, created INTEGER)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS notified (task_id TEXT NOT NULL, day TEXT NOT NULL, PRIMARY KEY (task_id, day))'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)'),
  ]);
  schemaReady = true;
}

// ---------------------------------------------------------------------
//  Đồng bộ: bản ghi nào có updated_at mới hơn thì thắng
// ---------------------------------------------------------------------
async function handleSync(env, { since = 0, changes = [] }) {
  const now = Date.now();
  const valid = (Array.isArray(changes) ? changes : []).filter(
    (c) => c && KINDS.has(c.kind) && typeof c.id === 'string' && c.id.length <= 64 && Number.isFinite(c.updated_at)
  );
  if (valid.length) {
    const stmt = env.DB.prepare(
      `INSERT INTO items (kind, id, data, updated_at, deleted, server_ts) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
       ON CONFLICT (kind, id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at,
         deleted = excluded.deleted, server_ts = excluded.server_ts
       WHERE excluded.updated_at >= items.updated_at`
    );
    const stmts = valid.map((c) =>
      stmt.bind(c.kind, c.id, c.deleted ? null : JSON.stringify(c.data ?? null), Math.floor(c.updated_at), c.deleted ? 1 : 0, now)
    );
    for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));
  }
  await seedPresets(env, now);
  // lùi 10 giây để không sót bản ghi ghi cùng lúc
  const from = Math.max(0, Number(since) - 10000);
  const { results } = await env.DB.prepare('SELECT kind, id, data, updated_at, deleted FROM items WHERE server_ts > ?').bind(from).all();
  return {
    now,
    items: results.map((r) => ({ kind: r.kind, id: r.id, data: r.data ? JSON.parse(r.data) : null, updated_at: r.updated_at, deleted: r.deleted })),
  };
}

async function handleSubscribe(env, { subscription, user, label }) {
  if (!subscription?.endpoint || !subscription?.keys?.p256dh || !subscription?.keys?.auth) throw new Error('Đăng ký thông báo không hợp lệ');
  const u = user === null || user === undefined ? null : String(user);
  await env.DB.prepare(
    `INSERT INTO subs (endpoint, user, data, label, created) VALUES (?1, ?2, ?3, ?4, ?5)
     ON CONFLICT (endpoint) DO UPDATE SET user = excluded.user, data = excluded.data, label = COALESCE(excluded.label, subs.label)`
  )
    .bind(subscription.endpoint, u, JSON.stringify(subscription), label || null, Date.now())
    .run();
  return { ok: true };
}

// ---------------------------------------------------------------------
//  Nhắc việc
// ---------------------------------------------------------------------
const pad = (n) => String(n).padStart(2, '0');
function vnNow() {
  const d = new Date(Date.now() + TZ_OFFSET_HOURS * 3600000);
  return { day: `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`, hour: d.getUTCHours() };
}
const toUTC = (s) => {
  const [y, m, d] = s.split('-').map(Number);
  return Date.UTC(y, m - 1, d);
};
const addDays = (s, n) => {
  const d = new Date(toUTC(s) + n * 86400000);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
};
const diffDays = (a, b) => Math.round((toUTC(b) - toUTC(a)) / 86400000);

function dueText(task, today) {
  const n = diffDays(today, task.nextDue);
  if (n < 0) return `quá hạn ${-n} ngày`;
  if (n === 0) return 'hôm nay';
  if (n === 1) return 'ngày mai';
  const [, m, d] = task.nextDue.split('-');
  return `còn ${n} ngày (${d}/${m})`;
}

async function loadTasks(env) {
  const { results } = await env.DB.prepare("SELECT data FROM items WHERE kind = 'task' AND deleted = 0").all();
  return results.map((r) => JSON.parse(r.data)).filter(Boolean);
}
async function loadSubs(env) {
  const { results } = await env.DB.prepare('SELECT endpoint, user, data FROM subs').all();
  return results.map((r) => ({ endpoint: r.endpoint, user: r.user, sub: JSON.parse(r.data) }));
}

const isDue = (t, today) => !t.finished && t.nextDue && addDays(t.nextDue, -(Number(t.remindBefore) || 0)) <= today;
// Nhắc đặt hàng sớm: từ (hạn - orderBefore) tới trước hạn, cho tới khi bấm "Đã đặt"
const needsOrder = (t, today) =>
  !t.finished && t.nextDue && Number(t.orderBefore) > 0 && t.orderedFor !== t.nextDue &&
  addDays(t.nextDue, -Number(t.orderBefore)) <= today && today < t.nextDue;
const SHOP_NAMES = { shopee: 'Shopee', lazada: 'Lazada', tiktok: 'TikTok Shop', store: 'Cửa hàng', zalo: 'Zalo', other: '' };
const shopText = (b) => (b ? b.name || SHOP_NAMES[b.kind] || '' : '');
const forUser = (t, user) => t.assignee === 'all' || t.assignee === undefined || t.assignee === null || String(t.assignee) === String(user) || user === null;

async function runReminders(env, { force = false } = {}) {
  const { day, hour } = vnNow();
  await seedPresets(env, Date.now());
  const tasks = await loadTasks(env);
  const { live } = await getLiveTide(env).catch(() => ({ live: null }));
  const tide = tideAlert(day, await loadTideConfig(env), live);
  // Nhắc từ giờ đã chọn trở đi: nếu Cron lỡ một lượt thì lượt sau vẫn nhắc.
  // Bảng `notified` đảm bảo mỗi việc chỉ nhắc một lần mỗi ngày.
  const timeOk = (t) => force || hour >= Number(t.remindHour ?? 8);
  // mỗi mục nhắc có key riêng: việc đến hạn = id, đặt hàng = id:order
  let due = [
    ...tasks.filter((t) => isDue(t, day) && timeOk(t)).map((t) => ({ t, key: t.id, order: false })),
    ...tasks.filter((t) => needsOrder(t, day) && timeOk(t)).map((t) => ({ t, key: `${t.id}:order`, order: true })),
  ];

  // cảnh báo triều cường: gửi mọi máy, một lần mỗi ngày từ giờ đã chọn
  let tideItem = tide && (force || hour >= tide.hour) ? { key: 'tide', tide } : null;

  if (!force && (due.length || tideItem)) {
    const { results } = await env.DB.prepare('SELECT task_id FROM notified WHERE day = ?').bind(day).all();
    const done = new Set(results.map((r) => r.task_id));
    due = due.filter((x) => !done.has(x.key));
    if (tideItem && done.has(tideItem.key)) tideItem = null;
  }
  if (!due.length && !tideItem) return { tasks: 0, sent: 0 };

  const line = ({ t, order }) =>
    order
      ? `🛒 Đặt ${t.buyItem || t.title} — cần ${dueText(t, day)}${shopText(t.buy) ? ' · ' + shopText(t.buy) : ''}`
      : `${t.icon || '•'} ${t.title} — ${dueText(t, day)}`;

  const allDueToday = tasks.filter((t) => !t.finished && t.nextDue && t.nextDue <= day);
  const subs = await loadSubs(env);
  let sent = 0;
  for (const s of subs) {
    const mine = due.filter((x) => forUser(x.t, s.user)).sort((a, b) => a.t.nextDue.localeCompare(b.t.nextDue));
    if (!mine.length && !tideItem) continue;
    const badge = allDueToday.filter((t) => forUser(t, s.user)).length;
    const one = mine[0];
    let payload;
    if (!mine.length) payload = { title: tideItem.tide.title, body: tideItem.tide.body };
    else if (mine.length === 1 && !tideItem)
      payload = one.order
        ? { title: `🛒 Đặt hàng: ${one.t.buyItem || one.t.title}`, body: `Cần cho “${one.t.title}” ${dueText(one.t, day)}${shopText(one.t.buy) ? ' · ' + shopText(one.t.buy) : ''}. Mở app để mua lại.` }
        : { title: `${one.t.icon || '🔔'} ${one.t.title}`, body: `Đến hạn ${dueText(one.t, day)}${one.t.note ? ' · ' + one.t.note : ''}` };
    else
      payload = {
        title: tideItem ? `Home · ${tideItem.tide.short} & ${mine.length} việc` : `Home · ${mine.length} việc cần làm`,
        body: [...(tideItem ? [tideItem.tide.line] : []), ...mine.map(line)].join('\n'),
      };
    if (await deliver(env, s, { ...payload, tag: `sonha-${day}-${hour}`, url: './', badge })) sent++;
  }

  if (!force) {
    const stmt = env.DB.prepare('INSERT OR IGNORE INTO notified (task_id, day) VALUES (?, ?)');
    await env.DB.batch([...[...due, ...(tideItem ? [tideItem] : [])].map((x) => stmt.bind(x.key, day)), env.DB.prepare('DELETE FROM notified WHERE day < ?').bind(addDays(day, -30))]);
  }
  return { tasks: due.length, tide: !!tideItem, sent };
}

async function testPush(env, { user }) {
  const subs = await loadSubs(env);
  const targets = user === null || user === undefined ? subs : subs.filter((s) => String(s.user) === String(user));
  let sent = 0;
  for (const s of targets) {
    if (await deliver(env, s, { title: '🔔 Home', body: 'Thông báo thử — máy này đã sẵn sàng nhận nhắc việc.', tag: 'sonha-test', url: './' })) sent++;
  }
  return { sent, devices: targets.length };
}

async function deliver(env, s, payload) {
  try {
    const res = await sendWebPush(env, s.sub, JSON.stringify(payload));
    if (res.status === 404 || res.status === 410) {
      await env.DB.prepare('DELETE FROM subs WHERE endpoint = ?').bind(s.endpoint).run();
      return false;
    }
    return res.ok;
  } catch (e) {
    console.log('push error', e.message);
    return false;
  }
}

// ---------------------------------------------------------------------
//  Triều cường trực tiếp: bản tin dự báo thủy văn hạn ngắn TP.HCM của Đài KTTV Nam Bộ
//  (PDF xuất từ Excel, ra khoảng 8h45 mỗi sáng). Đọc PDF ngay trong Worker, lấy mực nước
//  thực đo hôm qua + dự báo 5 ngày (2 đỉnh triều/ngày, có giờ) của Phú An, Nhà Bè, Thủ Dầu Một.
// ---------------------------------------------------------------------
async function pdfLines(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
  const objs = new Map();
  const re = /(\d+)\s+0\s+obj\b/g;
  let m;
  while ((m = re.exec(s))) {
    const start = m.index + m[0].length;
    const end = s.indexOf('endobj', start);
    if (end < 0) break;
    const body = s.slice(start, end);
    const si = body.search(/\bstream\r?\n/);
    let dict = body;
    let data = null;
    if (si >= 0) {
      dict = body.slice(0, si);
      const ds = start + si + body.slice(si).match(/^stream\r?\n/)[0].length;
      const lenM = dict.match(/\/Length\s+(\d+)(?!\s+0\s+R)/);
      const de = lenM ? ds + Number(lenM[1]) : s.indexOf('endstream', ds);
      data = bytes.subarray(ds, de);
    }
    objs.set(m[1], { dict, data });
    re.lastIndex = end;
  }
  const inflate = async (o) => {
    if (!o?.data) return '';
    let b = o.data;
    if (/\/FlateDecode/.test(o.dict)) {
      const ds = new DecompressionStream('deflate');
      const w = ds.writable.getWriter();
      w.write(b).catch(() => {});
      w.close().catch(() => {});
      b = new Uint8Array(await new Response(ds.readable).arrayBuffer());
    }
    let t = '';
    for (let i = 0; i < b.length; i += 8192) t += String.fromCharCode.apply(null, b.subarray(i, i + 8192));
    return t;
  };
  const ref = (dict, key) => (dict.match(new RegExp('/' + key + '\\s+(\\d+)\\s+0\\s+R')) || [])[1];
  const hexStr = (h) => {
    let out = '';
    for (let i = 0; i + 3 < h.length; i += 4) out += String.fromCharCode(parseInt(h.slice(i, i + 4), 16));
    return out;
  };
  async function cmap(id) {
    const map = new Map();
    const t = await inflate(objs.get(id));
    for (const blk of t.matchAll(/beginbfchar([\s\S]*?)endbfchar/g))
      for (const x of blk[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g)) map.set(parseInt(x[1], 16), hexStr(x[2]));
    for (const blk of t.matchAll(/beginbfrange([\s\S]*?)endbfrange/g))
      for (const x of blk[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(<[0-9a-fA-F]+>|\[[^\]]*\])/g)) {
        const a = parseInt(x[1], 16), b = parseInt(x[2], 16);
        if (x[3][0] === '[') {
          const arr = [...x[3].matchAll(/<([0-9a-fA-F]+)>/g)].map((y) => hexStr(y[1]));
          for (let c = a; c <= b; c++) map.set(c, arr[c - a] || '');
        } else {
          const base = parseInt(x[3].slice(1, -1), 16);
          for (let c = a; c <= b; c++) map.set(c, String.fromCharCode(base + c - a));
        }
      }
    return map;
  }
  const items = [];
  for (const [, page] of objs) {
    if (!/\/Type\s*\/Page\b/.test(page.dict)) continue;
    let res = page.dict;
    const resRef = ref(page.dict, 'Resources');
    if (resRef) res = objs.get(resRef).dict;
    const fontBlock = (res.match(/\/Font\s*<<([^>]*)>>/) || [])[1] || '';
    const fonts = {};
    for (const f of fontBlock.matchAll(/\/([\w.+-]+)\s+(\d+)\s+0\s+R/g)) {
      const fd = objs.get(f[2])?.dict || '';
      const tu = ref(fd, 'ToUnicode');
      fonts[f[1]] = { two: /Identity-H/.test(fd), map: tu ? await cmap(tu) : new Map() };
    }
    const cm = page.dict.match(/\/Contents\s*(\[[^\]]*\]|\d+\s+0\s+R)/);
    const ids = cm ? [...cm[1].matchAll(/(\d+)\s+0\s+R/g)].map((x) => x[1]) : [];
    let content = '';
    for (const id of ids) content += (await inflate(objs.get(id))) + '\n';
    // Toán tử chữ: Tf, Tm, Td, TD, T*, Tj, TJ, BT
    let font = null, x = 0, y = 0, lx = 0, ly = 0, lead = 0;
    const decode = (raw, isHex) => {
      let codes = [];
      if (isHex) {
        const h = raw.replace(/\s+/g, '');
        const step = font?.two ? 4 : 2;
        for (let i = 0; i + step <= h.length; i += step) codes.push(parseInt(h.slice(i, i + step), 16));
      } else {
        const str = raw.replace(/\\([nrtbf()\\]|[0-7]{1,3})/g, (_, e) => (/^[0-7]/.test(e) ? String.fromCharCode(parseInt(e, 8)) : { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' }[e] || e));
        if (font?.two) for (let i = 0; i + 1 < str.length; i += 2) codes.push((str.charCodeAt(i) << 8) | str.charCodeAt(i + 1));
        else codes = [...str].map((c) => c.charCodeAt(0));
      }
      return codes.map((c) => (font?.map.has(c) ? font.map.get(c) : font?.two ? '' : String.fromCharCode(c))).join('');
    };
    const tok = /\[((?:<[^>]*>|\((?:\\.|[^\\)])*\)|[^\]])*)\]\s*TJ|<([0-9a-fA-F\s]*)>\s*Tj|\(((?:\\.|[^\\)])*)\)\s*Tj|\/([\w.+-]+)\s+[-\d.]+\s+Tf|([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+Tm|([-\d.]+)\s+([-\d.]+)\s+T[dD]|T\*|\bBT\b|([-\d.]+)\s+TL/g;
    let t;
    while ((t = tok.exec(content))) {
      const w = t[0];
      if (w === 'BT') { x = y = lx = ly = 0; continue; }
      if (t[4]) { font = fonts[t[4]] || null; continue; }
      if (t[5] !== undefined) { x = lx = +t[9]; y = ly = +t[10]; continue; }
      if (t[11] !== undefined) { lx += +t[11]; ly += +t[12]; if (/TD$/.test(w)) lead = -t[12]; x = lx; y = ly; continue; }
      if (w === 'T*') { ly -= lead; x = lx; y = ly; continue; }
      if (t[13] !== undefined) { lead = +t[13]; continue; }
      let txt = '';
      if (t[1] !== undefined) for (const p of t[1].matchAll(/<([0-9a-fA-F\s]*)>|\(((?:\\.|[^\\)])*)\)/g)) txt += p[1] !== undefined ? decode(p[1], true) : decode(p[2], false);
      else if (t[2] !== undefined) txt = decode(t[2], true);
      else txt = decode(t[3], false);
      if (txt.trim()) items.push({ x, y, t: txt });
    }
  }
  // gom theo hàng (y gần nhau), mỗi hàng xếp theo x
  items.sort((a, b) => b.y - a.y || a.x - b.x);
  const rows = [];
  for (const it of items) {
    const r = rows.find((q) => Math.abs(q.y - it.y) < 3);
    if (r) r.cells.push(it);
    else rows.push({ y: it.y, cells: [it] });
  }
  return rows.map((r) => r.cells.sort((a, b) => a.x - b.x).map((c) => ({ x: Math.round(c.x), t: c.t.trim() })));
}

const KTTV = 'https://kttvnb.vn';
const KTTV_LIST = KTTV + '/index.php/thong-tin-kttv/thuy-van';

const num = (s) => (/^-?\d+(\.\d+)?$/.test(s) ? Number(s) : null);
/** "14.30" → "14:30", "1.00" → "01:00", "05.15" → "05:15". */
function hhmm(s) {
  const m = String(s || '').match(/^(\d{1,2})[.:](\d{2})$/);
  return m ? `${m[1].padStart(2, '0')}:${m[2]}` : null;
}
/** 8 ô: đỉnh 1, giờ, đỉnh 2, giờ, chân 1, giờ, chân 2, giờ ("ct" = không có). */
function readCells(cells) {
  const pair = (i) => {
    const h = num(cells[i]);
    const t = hhmm(cells[i + 1]);
    return h == null || !t ? null : { h, t };
  };
  return { peaks: [pair(0), pair(2)].filter(Boolean), lows: [pair(4), pair(6)].filter(Boolean) };
}

/** Các dòng chữ của bản tin → số liệu. */
function parseBulletin(rows) {
  const texts = rows.map((r) => r.map((c) => c.t));
  const flat = texts.map((r) => r.join(' '));
  const out = { stations: {}, thresholds: [], warning: '', no: '', issued: null };
  const iss = flat.map((l) => l.match(/Tin phát lúc:?\s*(\d{1,2}):(\d{2}) giờ ngày (\d{1,2}) tháng (\d{1,2}) năm (\d{4})/)).find(Boolean);
  if (!iss) throw new Error('Không thấy giờ phát bản tin');
  const year = Number(iss[5]);
  const issMonth = Number(iss[4]);
  out.issued = `${iss[5]}-${iss[4].padStart(2, '0')}-${iss[3].padStart(2, '0')} ${iss[1].padStart(2, '0')}:${iss[2]}`;
  out.no = (flat.map((l) => l.match(/Bản tin số\s*:?\s*([\w/]+)/)).find(Boolean) || [])[1] || '';
  const dayOf = (ddmm) => {
    const [d, m] = ddmm.split('/').map(Number);
    const y = m < issMonth - 6 ? year + 1 : m > issMonth + 6 ? year - 1 : year;
    return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  };
  for (const r of texts)
    r.forEach((c, i) => {
      const m = c.match(/^BĐ\s*(I{1,3})\s*:?$/);
      if (m && num(String(r[i + 1] || '').replace(/\s*m$/, '')) != null) out.thresholds[m[1].length - 1] = num(r[i + 1].replace(/\s*m$/, ''));
    });

  const iObs = flat.findIndex((l) => /MỰC NƯỚC THỰC ĐO NGÀY/.test(l));
  const iFc = flat.findIndex((l) => /MỰC NƯỚC DỰ BÁO/.test(l));
  const iWarn = flat.findIndex((l) => /^Cảnh báo/.test(l));
  if (iObs < 0 || iFc < 0) throw new Error('Không thấy bảng mực nước');
  const obsDay = (flat[iObs].match(/(\d{2})\/(\d{2})\/(\d{4})/) || []).slice(1);
  const station = (name) => (out.stations[name] ||= { observed: null, forecast: [] });

  for (let i = iObs + 1; i < iFc; i++) {
    const r = rows[i];
    if (r.length < 6 || r[0].x > 60 || !/[A-Za-zÀ-ỹ]/.test(r[0].t) || r.length < 4) continue;
    const vals = r.slice(2).map((c) => c.t);
    if (num(vals[0]) == null && vals[0] !== 'ct') continue;
    station(r[0].t).observed = { day: obsDay.length ? `${obsDay[2]}-${obsDay[1]}-${obsDay[0]}` : null, ...readCells(vals) };
  }

  // bảng dự báo: mỗi trạm 5 dòng liền nhau, tên trạm nằm ở một dòng trong khối
  let block = [];
  const flush = () => {
    const name = block.find((b) => b.name)?.name;
    if (name) station(name).forecast = block.map((b) => b.row);
    block = [];
  };
  for (let i = iFc + 1; i < (iWarn < 0 ? rows.length : iWarn); i++) {
    const r = rows[i];
    const di = r.findIndex((c) => /^\d{2}\/\d{2}$/.test(c.t));
    if (di < 0) continue;
    const day = dayOf(r[di].t);
    if (block.length && day <= block[block.length - 1].row.day) flush();
    const name = r.slice(0, di).map((c) => c.t).join(' ').trim() || null;
    block.push({ name, row: { day, ...readCells(r.slice(di + 1).map((c) => c.t)) } });
  }
  flush();
  if (iWarn >= 0) out.warning = [flat[iWarn], flat[iWarn + 1] || ''].join(' ').replace(/^Cảnh báo\s*:\s*/, '').replace(/\s+/g, ' ').trim();
  if (!Object.values(out.stations).some((s) => s.forecast.length)) throw new Error('Không đọc được bảng dự báo');
  return out;
}

async function fetchText(url) {
  const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (SoNha household app)' }, cf: { cacheTtl: 300 } });
  if (!r.ok) throw new Error(`${url} → ${r.status}`);
  return r.text();
}

/** Tải bản tin mới nhất từ kttvnb.vn. */
async function fetchTideBulletin() {
  const list = await fetchText(KTTV_LIST);
  const links = [...list.matchAll(/href="([^"]*\/(\d+)-ba-n-tin-da-ba-o-tha-y-v-n-ha-n-nga-n-khu-va-c-tp-ha-cha-minh[^"]*)"/g)].sort((a, b) => b[2] - a[2]);
  if (!links.length) throw new Error('Không thấy bản tin thủy văn hạn ngắn TP.HCM');
  const article = new URL(links[0][1].replace(/&amp;/g, '&'), KTTV).href;
  const html = await fetchText(article);
  const pdfPath = (html.match(/["']([^"']*attachments\/article\/\d+\/[^"']+\.pdf)["']/i) || [])[1];
  if (!pdfPath) throw new Error('Không thấy file PDF bản tin');
  const pdfUrl = new URL(pdfPath, article).href;
  const res = await fetch(pdfUrl, { headers: { 'User-Agent': 'Mozilla/5.0 (SoNha household app)' } });
  if (!res.ok) throw new Error(`PDF → ${res.status}`);
  const data = parseBulletin(await pdfLines(new Uint8Array(await res.arrayBuffer())));
  return { ...data, url: pdfUrl, article, fetchedAt: Date.now() };
}

// ---------------------------------------------------------------------
//  Âm lịch & triều cường — chép từ js/lunar.js và js/tide.js (Worker là một file).
//  Sửa bên đó thì sửa cả ở đây.
// ---------------------------------------------------------------------
const LUNAR = (() => {
  const TZ = 7;
  const PI = Math.PI;
  const INT = Math.floor;

  function jdFromDate(dd, mm, yy) {
    const a = INT((14 - mm) / 12);
    const y = yy + 4800 - a;
    const m = mm + 12 * a - 3;
    let jd = dd + INT((153 * m + 2) / 5) + 365 * y + INT(y / 4) - INT(y / 100) + INT(y / 400) - 32045;
    if (jd < 2299161) jd = dd + INT((153 * m + 2) / 5) + 365 * y + INT(y / 4) - 32083;
    return jd;
  }

  function newMoon(k) {
    const T = k / 1236.85;
    const T2 = T * T;
    const T3 = T2 * T;
    const dr = PI / 180;
    let jd1 = 2415020.75933 + 29.53058868 * k + 0.0001178 * T2 - 0.000000155 * T3;
    jd1 += 0.00033 * Math.sin((166.56 + 132.87 * T - 0.009173 * T2) * dr);
    const M = 359.2242 + 29.10535608 * k - 0.0000333 * T2 - 0.00000347 * T3;
    const Mpr = 306.0253 + 385.81691806 * k + 0.0107306 * T2 + 0.00001236 * T3;
    const F = 21.2964 + 390.67050646 * k - 0.0016528 * T2 - 0.00000239 * T3;
    let C1 = (0.1734 - 0.000393 * T) * Math.sin(M * dr) + 0.0021 * Math.sin(2 * dr * M);
    C1 = C1 - 0.4068 * Math.sin(Mpr * dr) + 0.0161 * Math.sin(dr * 2 * Mpr);
    C1 = C1 - 0.0004 * Math.sin(dr * 3 * Mpr);
    C1 = C1 + 0.0104 * Math.sin(dr * 2 * F) - 0.0051 * Math.sin(dr * (M + Mpr));
    C1 = C1 - 0.0074 * Math.sin(dr * (M - Mpr)) + 0.0004 * Math.sin(dr * (2 * F + M));
    C1 = C1 - 0.0004 * Math.sin(dr * (2 * F - M)) - 0.0006 * Math.sin(dr * (2 * F + Mpr));
    C1 = C1 + 0.001 * Math.sin(dr * (2 * F - Mpr)) + 0.0005 * Math.sin(dr * (2 * Mpr + M));
    const deltat =
      T < -11
        ? 0.001 + 0.000839 * T + 0.0002261 * T2 - 0.00000845 * T3 - 0.000000081 * T * T3
        : -0.000278 + 0.000265 * T + 0.000262 * T2;
    return jd1 + C1 - deltat;
  }

  const newMoonDay = (k) => INT(newMoon(k) + 0.5 + TZ / 24);

  function sunLongitude(jdn) {
    const T = (jdn - 2451545.0) / 36525;
    const T2 = T * T;
    const dr = PI / 180;
    const M = 357.5291 + 35999.0503 * T - 0.0001559 * T2 - 0.00000048 * T * T2;
    const L0 = 280.46645 + 36000.76983 * T + 0.0003032 * T2;
    let DL = (1.9146 - 0.004817 * T - 0.000014 * T2) * Math.sin(dr * M);
    DL += (0.019993 - 0.000101 * T) * Math.sin(dr * 2 * M) + 0.00029 * Math.sin(dr * 3 * M);
    let L = (L0 + DL) * dr;
    L -= PI * 2 * INT(L / (PI * 2));
    return L;
  }
  const sunLongitudeSector = (dayNumber) => INT((sunLongitude(dayNumber - 0.5 - TZ / 24) / PI) * 6);

  function lunarMonth11(yy) {
    const off = jdFromDate(31, 12, yy) - 2415021;
    const k = INT(off / 29.530588853);
    let nm = newMoonDay(k);
    if (sunLongitudeSector(nm) >= 9) nm = newMoonDay(k - 1);
    return nm;
  }

  function leapMonthOffset(a11) {
    const k = INT((a11 - 2415021.076998695) / 29.530588853 + 0.5);
    let last;
    let i = 1;
    let arc = sunLongitudeSector(newMoonDay(k + i));
    do {
      last = arc;
      i++;
      arc = sunLongitudeSector(newMoonDay(k + i));
    } while (arc !== last && i < 14);
    return i - 1;
  }

  const cache = new Map();

  /** 'YYYY-MM-DD' (dương) → { day, month, year, leap, monthDays } (âm). */
  function toLunar(s) {
    if (cache.has(s)) return cache.get(s);
    const [yy, mm, dd] = s.split('-').map(Number);
    const dayNumber = jdFromDate(dd, mm, yy);
    const k = INT((dayNumber - 2415021.076998695) / 29.530588853);
    let monthStart = newMoonDay(k + 1);
    let nextStart = newMoonDay(k + 2);
    if (monthStart > dayNumber) {
      nextStart = monthStart;
      monthStart = newMoonDay(k);
    }
    let a11 = lunarMonth11(yy);
    let b11 = a11;
    let year;
    if (a11 >= monthStart) {
      year = yy;
      a11 = lunarMonth11(yy - 1);
    } else {
      year = yy + 1;
      b11 = lunarMonth11(yy + 1);
    }
    const day = dayNumber - monthStart + 1;
    const diff = INT((monthStart - a11) / 29);
    let leap = false;
    let month = diff + 11;
    if (b11 - a11 > 365) {
      const leapDiff = leapMonthOffset(a11);
      if (diff >= leapDiff) {
        month = diff + 10;
        if (diff === leapDiff) leap = true;
      }
    }
    if (month > 12) month -= 12;
    if (month >= 11 && diff < 4) year -= 1;
    const r = { day, month, year, leap, monthDays: nextStart - monthStart };
    if (cache.size > 2000) cache.clear();
    cache.set(s, r);
    return r;
  }

  const pad2 = (n) => String(n).padStart(2, '0');
  function addDay(s, n) {
    const [y, m, d] = s.split('-').map(Number);
    const t = new Date(Date.UTC(y, m - 1, d) + n * 86400000);
    return `${t.getUTCFullYear()}-${pad2(t.getUTCMonth() + 1)}-${pad2(t.getUTCDate())}`;
  }

  /** Ngày âm có khớp không. Tháng thiếu (29 ngày) thì "ngày 30" tính là ngày 29. */
  function matchDay(l, want) {
    return l.day === want || (want === 30 && l.monthDays === 29 && l.day === 29);
  }

  /**
   * Ngày dương gần nhất (>= from) rơi vào ngày âm cần tìm.
   *   mode 'monthly': days = [1, 15]… mỗi tháng âm (kể cả tháng nhuận)
   *   mode 'yearly' : day + month, mỗi năm âm (bỏ qua tháng nhuận, như lệ cúng giỗ)
   */
  function nextLunar({ mode, days, day, month }, from) {
    let s = from;
    for (let i = 0; i < 420; i++, s = addDay(s, 1)) {
      const l = toLunar(s);
      if (mode === 'yearly') {
        if (!l.leap && l.month === month && matchDay(l, day)) return s;
      } else if ((days || []).some((d) => matchDay(l, d))) {
        return s;
      }
    }
    return null;
  }


  const TIDE_DEFAULT = { on: true, kys: ['ram'], season: 'all', hour: 8, station: 'Phú An', alarm: 0 };
  const TIDE_HOURS = 'khoảng 16h – 20h';
  const TIDE_SEARCH = 'https://www.google.com/search?q=' + encodeURIComponent('dự báo triều cường TPHCM hôm nay');

  const KYS = [
    { id: 'ram', name: 'Kỳ rằm', range: '14 – 18 âm' },
    { id: 'dau', name: 'Kỳ mùng 1', range: '30 – mùng 3 âm' },
  ];

  /** Cấu hình đã lưu (config id 'tide') ghép với mặc định. */
  function tideConfig(saved) {
    const c = { ...TIDE_DEFAULT, ...(saved || {}) };
    if (!Array.isArray(c.kys)) c.kys = TIDE_DEFAULT.kys;
    return c;
  }

  /** Tháng âm của đợt triều (ngày cuối tháng tính sang tháng sau). */
  function tideMonth(l) {
    return l.day >= 25 ? (l.month % 12) + 1 : l.month;
  }

  /** Mức triều theo tháng âm. */
  function tideLevel(month) {
    if (month >= 9 && month <= 11) return { id: 'high', label: 'Mùa triều cường — dễ ngập', short: 'triều rất cao' };
    if (month === 12 || month === 1) return { id: 'mid', label: 'Triều còn cao', short: 'triều cao' };
    return { id: 'low', label: 'Triều thường thấp hơn mùa cao điểm', short: 'triều lên' };
  }

  /** Ngày 'YYYY-MM-DD' có nằm trong đợt triều cường không. null nếu không. */
  function tideDay(s, cfg = TIDE_DEFAULT) {
    if (!cfg.on) return null;
    const l = toLunar(s);
    let ky = null;
    if (cfg.kys.includes('ram') && l.day >= 14 && l.day <= 18) ky = 'ram';
    else if (cfg.kys.includes('dau') && (l.day <= 3 || l.day === l.monthDays)) ky = 'dau';
    if (!ky) return null;
    const month = tideMonth(l);
    if (cfg.season === 'season' && !(month >= 9 || month === 1)) return null;
    return { day: s, ky, lunar: l, month, level: tideLevel(month), peak: ky === 'ram' ? l.day >= 15 && l.day <= 17 : l.day >= 1 && l.day <= 3 };
  }

  /** Đợt triều gần nhất có ngày cuối >= from (đang diễn ra hoặc sắp tới), dò tối đa `within` ngày. */
  function nextTide(from, cfg = TIDE_DEFAULT, within = 40) {
    if (!cfg.on) return null;
    let s = from;
    // đang giữa đợt thì lùi về ngày đầu
    if (tideDay(s, cfg)) while (tideDay(addDay(s, -1), cfg)) s = addDay(s, -1);
    for (let i = 0; i < within; i++, s = addDay(s, 1)) {
      const first = tideDay(s, cfg);
      if (!first) continue;
      const days = [first];
      let e = s;
      while (days.length < 8) {
        const nx = tideDay(addDay(e, 1), cfg);
        if (!nx) break;
        days.push(nx);
        e = addDay(e, 1);
      }
      return { start: s, end: e, days, ky: first.ky, level: tideLevel(days[days.length >> 1].month) };
    }
    return null;
  }

  // ---------- Số liệu trực tiếp (bản tin Đài KTTV Nam Bộ, Worker tải mỗi sáng) ----------
  const STATIONS = [
    { id: 'Phú An', note: 'gần Gò Vấp' },
    { id: 'Nhà Bè', note: 'phía nam' },
    { id: 'Thủ Dầu Một', note: 'phía bắc' },
  ];
  const ALARMS = ['BĐ I', 'BĐ II', 'BĐ III'];
  const DEFAULT_TH = [1.4, 1.5, 1.6];

  /** "1,57 m" */
  const meters = (h) => `${h.toFixed(2).replace('.', ',')} m`;

  /** Cấp báo động của một mực nước: 0 = dưới BĐ I, 1..3 = BĐ I..III. */
  function alarmOf(h, th) {
    const t = th && th.length === 3 ? th : DEFAULT_TH;
    return h >= t[2] ? 3 : h >= t[1] ? 2 : h >= t[0] ? 1 : 0;
  }

  /** Số liệu của trạm đã chọn trong bản tin, kèm ngưỡng nhắc. null nếu không có. */
  function liveStation(live, cfg) {
    const st = live?.stations?.[cfg.station || 'Phú An'];
    if (!st?.forecast?.length) return null;
    const th = live.thresholds?.length === 3 ? live.thresholds : DEFAULT_TH;
    const alarm = Math.min(2, Math.max(0, Number(cfg.alarm) || 0));
    return { name: cfg.station || 'Phú An', ...st, th, limit: th[alarm], alarm, issued: live.issued, no: live.no, url: live.url, warning: live.warning };
  }

  /** Đỉnh triều trong ngày xếp theo giờ. */
  const peaksByTime = (row) => [...(row?.peaks || [])].sort((a, b) => a.t.localeCompare(b.t));
  /** Chiều tối = đỉnh từ 15:00 đến 22:59. */
  const isEvening = (p) => p.t >= '15:00' && p.t < '23:00';

  return { toLunar, nextLunar, tideConfig, tideDay, nextTide, TIDE_HOURS, liveStation, alarmOf, meters, peaksByTime, ALARMS };
})();

async function loadTideConfig(env) {
  const row = await env.DB.prepare("SELECT data FROM items WHERE kind = 'config' AND id = 'tide' AND deleted = 0").first();
  return LUNAR.tideConfig(row?.data ? JSON.parse(row.data) : null);
}

const dm = (s) => {
  const [, m, d] = s.split('-');
  return `${Number(d)}/${Number(m)}`;
};

// ---------- Bản tin trực tiếp: lưu trong bảng meta ----------
// Tải lại khi bản tin đang lưu chưa phải của hôm nay, từ 9h sáng (bản tin ra ~8h45),
// thử lại cách nhau ít nhất 30 phút nếu lỗi / chưa có bản mới.
async function getLiveTide(env, { force = false } = {}) {
  const row = await env.DB.prepare("SELECT v FROM meta WHERE k = 'tide:live'").first();
  let live = row ? JSON.parse(row.v) : null;
  const tryRow = await env.DB.prepare("SELECT v FROM meta WHERE k = 'tide:try'").first();
  const tried = tryRow ? JSON.parse(tryRow.v) : { at: 0, error: null };
  const { day, hour } = vnNow();
  const stale = !live || (live.issued || '').slice(0, 10) < day;
  if ((force && Date.now() - tried.at > 60000) || (stale && hour >= 9 && Date.now() - tried.at > 30 * 60000)) {
    const at = Date.now();
    try {
      const fresh = await fetchTideBulletin();
      // chỉ giữ các trạm trên sông Sài Gòn / Nhà Bè cho gọn
      const keep = ['Phú An', 'Nhà Bè', 'Thủ Dầu Một'];
      fresh.stations = Object.fromEntries(Object.entries(fresh.stations).filter(([k]) => keep.includes(k)));
      if (!live || fresh.issued >= live.issued) {
        live = fresh;
        await env.DB.prepare("INSERT INTO meta (k, v) VALUES ('tide:live', ?1) ON CONFLICT (k) DO UPDATE SET v = excluded.v").bind(JSON.stringify(live)).run();
      }
      tried.error = null;
    } catch (e) {
      tried.error = e.message || String(e);
      console.log('tide fetch error', tried.error);
    }
    tried.at = at;
    await env.DB.prepare("INSERT INTO meta (k, v) VALUES ('tide:try', ?1) ON CONFLICT (k) DO UPDATE SET v = excluded.v").bind(JSON.stringify(tried)).run();
  }
  return { live, triedAt: tried.at, error: tried.error };
}

const m2 = (h) => LUNAR.meters(h);
const alarmName = (h, th) => {
  const a = LUNAR.alarmOf(h, th);
  return a ? `≥ ${LUNAR.ALARMS[a - 1]}` : '';
};
/** "16:00" → "16h chiều", "02:30" → "2h30 sáng". */
function clock(t) {
  const [h, m] = t.split(':').map(Number);
  return `${h}h${m ? String(m).padStart(2, '0') : ''} ${h < 11 ? 'sáng' : h < 13 ? 'trưa' : h < 18 ? 'chiều' : 'tối'}`;
}
const peakText = (p, th) => `${clock(p.t)} ${m2(p.h)}${alarmName(p.h, th) ? ` (${alarmName(p.h, th)})` : ''}`;

/** Nhắc theo bản tin thật: hôm nay có đỉnh vượt ngưỡng, hoặc mai bắt đầu vượt. undefined = không có số liệu cho hôm nay. */
function liveAlert(day, cfg, live) {
  const st = LUNAR.liveStation(live, cfg);
  const today = st?.forecast.find((r) => r.day === day);
  if (!today) return undefined;
  const hour = Number(cfg.hour ?? 8);
  const over = (r) => LUNAR.peaksByTime(r).filter((p) => p.h >= st.limit);
  const src = `Trạm ${st.name} · bản tin Đài KTTV Nam Bộ ${st.issued.slice(11)} ${dm(st.issued.slice(0, 10))}`;
  // đỉnh hôm nay đã qua (VD 2h sáng khi nhắc lúc 8h) thì không nhắc nữa
  const nowT = `${String(vnNow().hour).padStart(2, '0')}:00`;
  const hits = over(today).filter((p) => p.t >= nowT);
  if (hits.length) {
    const top = hits.reduce((a, b) => (b.h > a.h ? b : a));
    const evening = hits.filter((p) => p.t >= '15:00' && p.t < '23:00');
    const next = st.forecast.find((r) => r.day === addDays(day, 1));
    const tmr = next ? over(next) : [];
    return {
      hour,
      short: `triều ${m2(top.h)}`,
      title: evening.length ? `🌊 Triều cường chiều tối nay · ${m2(evening[0].h)} lúc ${clock(evening[0].t)}` : `🌊 Triều cường hôm nay · ${m2(top.h)} lúc ${clock(top.t)}`,
      body: `${hits.map((p) => peakText(p, st.th)).join(' · ')}. ${tmr.length ? `Mai: ${tmr.map((p) => peakText(p, st.th)).join(' · ')}. ` : ''}${src}.`,
      line: `🌊 Triều ${st.name}: ${hits.map((p) => peakText(p, st.th)).join(' · ')}`,
    };
  }
  const next = st.forecast.find((r) => r.day === addDays(day, 1));
  const tmr = next ? over(next) : [];
  if (tmr.length) {
    return {
      hour,
      short: 'triều cường từ mai',
      title: '🌊 Mai có triều cường',
      body: `${tmr.map((p) => peakText(p, st.th)).join(' · ')}. Cân đối lịch di chuyển. ${src}.`,
      line: `🌊 Mai triều ${st.name}: ${tmr.map((p) => peakText(p, st.th)).join(' · ')}`,
    };
  }
  return null;
}

/** Nội dung nhắc triều cường hôm nay. Có bản tin thì theo số liệu thật, không thì ước lượng theo âm lịch. */
function tideAlert(day, cfg, live = null) {
  if (!cfg.on) return null;
  const real = liveAlert(day, cfg, live);
  if (real !== undefined) return real;
  const w = LUNAR.nextTide(day, cfg, 2);
  if (!w) return null;
  const a = w.days[0].lunar;
  const b = w.days[w.days.length - 1].lunar;
  const range = `${a.day}/${a.month} → ${b.day}/${b.month} âm (${dm(w.start)} → ${dm(w.end)})`;
  const hour = Number(cfg.hour ?? 8);
  if (day < w.start) {
    if (addDays(day, 1) !== w.start) return null;
    return {
      hour,
      short: 'triều cường từ mai',
      title: '🌊 Từ mai có triều cường',
      body: `${range}. ${w.level.label}. Đỉnh triều thường chiều tối (${LUNAR.TIDE_HOURS}) — cân đối lịch di chuyển mấy ngày này.`,
      line: `🌊 Từ mai triều cường · ${range}`,
    };
  }
  const d = w.days.find((x) => x.day === day);
  const l = d.lunar;
  const nth = w.days.indexOf(d) + 1;
  const note = `${l.day}/${l.month} âm · ngày ${nth}/${w.days.length} của đợt${d.peak ? ' (cao điểm)' : ''}`;
  return {
    hour,
    short: 'triều cường',
    title: '🌊 Triều cường chiều tối nay',
    body: `${note}. ${w.level.label}. Đỉnh triều thường ${LUNAR.TIDE_HOURS} — tránh đường hay ngập, đi sớm hoặc về muộn hơn.`,
    line: `🌊 Triều cường chiều tối nay (${LUNAR.TIDE_HOURS}) · ${note}`,
  };
}

// ---------------------------------------------------------------------
//  Việc tạo sẵn (một lần cho cả nhà; xóa đi thì không tạo lại)
// ---------------------------------------------------------------------
const PRESETS = [
  {
    seed: 'seed:ram-than-tai',
    task: {
      id: 'preset-ram-than-tai',
      title: 'Mua hoa, trái cây cúng Thần Tài – Thổ Địa',
      icon: '💐',
      category: 'spirit',
      type: 'lunar',
      lunarMode: 'monthly',
      lunarDays: [15],
      remindBefore: 1,
      remindHour: 8,
      assignee: 'all',
      trackAmount: true,
      orderBefore: 0,
      note: 'Hoa tươi, trái cây, nhang đèn — mua từ 14 âm để kịp cúng rằm',
      subjects: [],
      finished: false,
    },
  },
];

let presetsSeeded = false;
async function seedPresets(env, now) {
  if (presetsSeeded) return;
  for (const p of PRESETS) {
    const done = await env.DB.prepare('SELECT v FROM meta WHERE k = ?').bind(p.seed).first();
    if (done) continue;
    const today = vnNow().day;
    const task = { ...p.task, nextDue: LUNAR.nextLunar({ mode: 'monthly', days: p.task.lunarDays }, today), updatedAt: now };
    await env.DB.batch([
      env.DB.prepare('INSERT OR IGNORE INTO items (kind, id, data, updated_at, deleted, server_ts) VALUES (?1, ?2, ?3, ?4, 0, ?5)').bind(
        'task', task.id, JSON.stringify(task), now, now
      ),
      env.DB.prepare('INSERT OR IGNORE INTO meta (k, v) VALUES (?, ?)').bind(p.seed, String(now)),
    ]);
  }
  presetsSeeded = true;
}

// ---------------------------------------------------------------------
//  Web Push (RFC 8291 mã hóa aes128gcm + RFC 8292 VAPID), chỉ dùng WebCrypto
// ---------------------------------------------------------------------
const te = new TextEncoder();
function b64u(buf) {
  const b = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function unb64u(str) {
  let s = str.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}
async function hmac(key, data) {
  const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, data));
}

async function getVapid(env) {
  const row = await env.DB.prepare("SELECT v FROM meta WHERE k = 'vapid'").first();
  if (row) return JSON.parse(row.v);
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
  const pub = b64u(await crypto.subtle.exportKey('raw', kp.publicKey));
  await env.DB.prepare("INSERT OR IGNORE INTO meta (k, v) VALUES ('vapid', ?)").bind(JSON.stringify({ jwk, pub })).run();
  const saved = await env.DB.prepare("SELECT v FROM meta WHERE k = 'vapid'").first();
  return JSON.parse(saved.v);
}

async function vapidHeader(endpoint, vapid) {
  const aud = new URL(endpoint).origin;
  const head = b64u(te.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64u(te.encode(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: VAPID_SUBJECT })));
  const { key_ops, ext, ...jwk } = vapid.jwk;
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, te.encode(`${head}.${claims}`));
  return `vapid t=${head}.${claims}.${b64u(sig)}, k=${vapid.pub}`;
}

async function encryptPayload(subscription, payload) {
  const uaPublic = unb64u(subscription.keys.p256dh);
  const authSecret = unb64u(subscription.keys.auth);
  const local = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', local.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, local.privateKey, 256));
  const salt = crypto.getRandomValues(new Uint8Array(16));

  const prkKey = await hmac(authSecret, ecdh);
  const ikm = await hmac(prkKey, concat(te.encode('WebPush: info\0'), uaPublic, asPublic, new Uint8Array([1])));
  const prk = await hmac(salt, ikm);
  const cek = (await hmac(prk, concat(te.encode('Content-Encoding: aes128gcm\0'), new Uint8Array([1])))).slice(0, 16);
  const nonce = (await hmac(prk, concat(te.encode('Content-Encoding: nonce\0'), new Uint8Array([1])))).slice(0, 12);

  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const cipher = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, concat(te.encode(payload), new Uint8Array([2])))
  );
  const header = new Uint8Array(86);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, 4096);
  header[20] = 65;
  header.set(asPublic, 21);
  return concat(header, cipher);
}

async function sendWebPush(env, subscription, payload) {
  const vapid = await getVapid(env);
  const body = await encryptPayload(subscription, payload);
  return fetch(subscription.endpoint, {
    method: 'POST',
    headers: {
      Authorization: await vapidHeader(subscription.endpoint, vapid),
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      TTL: '86400',
      Urgency: 'high',
    },
    body,
  });
}
