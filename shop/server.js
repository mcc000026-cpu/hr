'use strict';
// متجر بسيط: واجهة للعملاء + لوحة أدمن لإضافة الأصناف وإدارة الطلبات.
// بدون حزم خارجية. يتطلب Node.js 18 أو أحدث.
//
// التشغيل:
//   ADMIN_PASSWORD="كلمة-السر" node shop/server.js
//   ثم افتح http://localhost:3000 للمتجر و http://localhost:3000/admin للأدمن

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
// مجلد البيانات قابل للتغيير ليُربط بقرص دائم في الاستضافة
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const PUBLIC_DIR = path.join(__dirname, 'public');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const MAX_BODY = 6 * 1024 * 1024; // 6MB (تكفي لصورة مرفوعة بعد الترميز)
const CURRENCY = process.env.CURRENCY || 'ريال';
// بيانات الحساب البنكي للتحويل (تُعرض للعميل بعد الطلب)
const BANK = {
  name: process.env.BANK_NAME || '',
  accountName: process.env.BANK_ACCOUNT_NAME || '',
  iban: process.env.IBAN || '',
};
const PAYMENT_METHODS = ['bank_transfer', 'apple_pay', 'stc_pay'];

let ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
if (!ADMIN_PASSWORD) {
  ADMIN_PASSWORD = crypto.randomBytes(6).toString('hex');
  console.warn('[تنبيه] لم تضبط ADMIN_PASSWORD. كلمة مرور مؤقتة للأدمن:', ADMIN_PASSWORD);
}

const sessions = new Set();

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// ---------- قاعدة البيانات (ملف JSON) ----------
let db = { products: [], orders: [] };
if (fs.existsSync(DB_FILE)) {
  db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
}
function saveDb() {
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DB_FILE);
}
const newId = () => crypto.randomBytes(8).toString('hex');

// ---------- أدوات مساعدة ----------
class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function send(res, status, body, headers = {}) {
  const isBuf = Buffer.isBuffer(body);
  const payload = isBuf || typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': isBuf ? headers['Content-Type'] : headers['Content-Type'] || 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  });
  res.end(payload);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new HttpError(413, 'البيانات كبيرة جداً'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new HttpError(400, 'صيغة JSON غير صحيحة'));
      }
    });
    req.on('error', reject);
  });
}

function isAdmin(req) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : '';
  return token && sessions.has(token);
}
function requireAdmin(req) {
  if (!isAdmin(req)) throw new HttpError(401, 'يجب تسجيل دخول الأدمن');
}

function passwordOk(input) {
  const a = Buffer.from(String(input || ''));
  const b = Buffer.from(ADMIN_PASSWORD);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function toNumber(v, field, { min = 0, allowNull = false } = {}) {
  if (allowNull && (v === null || v === '' || v === undefined)) return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < min) throw new HttpError(400, `قيمة غير صحيحة: ${field}`);
  return n;
}

function cleanProduct(input, existing = {}) {
  const name = String(input.name ?? existing.name ?? '').trim();
  if (!name) throw new HttpError(400, 'اسم المنتج مطلوب');
  const price = toNumber(input.price ?? existing.price, 'السعر', { min: 0 });
  const stock = input.stock !== undefined
    ? toNumber(input.stock, 'المخزون', { min: 0, allowNull: true })
    : existing.stock ?? null;
  return {
    id: existing.id || newId(),
    name: name.slice(0, 200),
    price,
    stock, // null = غير محدود
    category: String(input.category ?? existing.category ?? '').trim().slice(0, 80),
    description: String(input.description ?? existing.description ?? '').slice(0, 5000),
    image: String(input.image ?? existing.image ?? ''),
    active: input.active !== undefined ? Boolean(input.active) : existing.active ?? true,
    createdAt: existing.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

// ---------- Moyasar (Apple Pay / STC Pay) ----------
const MOYASAR_KEY = process.env.MOYASAR_SECRET_KEY || '';
const PUBLIC_URL = (process.env.PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const ONLINE_METHODS = ['apple_pay', 'stc_pay'];

async function moyasar(method, apiPath, body) {
  const r = await fetch('https://api.moyasar.com/v1' + apiPath, {
    method,
    headers: {
      Authorization: 'Basic ' + Buffer.from(MOYASAR_KEY + ':').toString('base64'),
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Moyasar ${r.status}: ${data.message || ''}`);
  return data;
}

async function createMoyasarInvoice({ id, number, total }) {
  try {
    return await moyasar('POST', '/invoices', {
      amount: Math.round(total * 100), // بالهللة
      currency: 'SAR',
      description: `طلب ${number}`,
      callback_url: `${PUBLIC_URL}/api/payments/moyasar/return?order=${id}`,
      success_url: `${PUBLIC_URL}/api/payments/moyasar/return?order=${id}`,
      back_url: `${PUBLIC_URL}/?payment=cancelled`,
    });
  } catch (err) {
    console.error(err);
    throw new HttpError(502, 'تعذّر بدء الدفع الإلكتروني، حاول مرة أخرى أو اختر التحويل البنكي');
  }
}

// يُستدعى عند عودة العميل من Moyasar؛ نتحقق من الحالة مباشرة من Moyasar
async function confirmMoyasarPayment(order) {
  const inv = await moyasar('GET', '/invoices/' + order.paymentInvoiceId);
  if (inv.status === 'paid' && inv.amount === Math.round(order.total * 100)) {
    if (order.paymentStatus !== 'paid') {
      order.paymentStatus = 'paid';
      order.updatedAt = new Date().toISOString();
      saveDb();
    }
    return true;
  }
  return false;
}

function paymentInfo() {
  return {
    methods: [
      ...(BANK.iban ? [{ id: 'bank_transfer', label: 'تحويل بنكي' }] : []),
      { id: 'apple_pay', label: 'Apple Pay' },
      { id: 'stc_pay', label: 'STC Pay' },
    ],
  };
}

function publicProduct(p) {
  return {
    id: p.id,
    name: p.name,
    price: p.price,
    stock: p.stock,
    category: p.category,
    description: p.description,
    image: p.image,
    inStock: p.stock === null || p.stock > 0,
  };
}

// ---------- المسارات ----------
async function handleApi(req, res, url) {
  const p = url.pathname;
  const m = req.method;

  // --- عام ---
  if (m === 'GET' && p === '/api/products') {
    const q = (url.searchParams.get('q') || '').trim().toLowerCase();
    const cat = (url.searchParams.get('category') || '').trim();
    const list = db.products
      .filter((x) => x.active)
      .filter((x) => !cat || x.category === cat)
      .filter((x) => !q || x.name.toLowerCase().includes(q) || x.description.toLowerCase().includes(q))
      .map(publicProduct);
    const categories = [...new Set(db.products.filter((x) => x.active && x.category).map((x) => x.category))];
    return send(res, 200, { products: list, categories, currency: CURRENCY, payment: paymentInfo() });
  }

  if (m === 'GET' && p.startsWith('/api/products/')) {
    const prod = db.products.find((x) => x.id === p.split('/')[3] && x.active);
    if (!prod) throw new HttpError(404, 'المنتج غير موجود');
    return send(res, 200, { product: publicProduct(prod), currency: CURRENCY });
  }

  if (m === 'POST' && p === '/api/orders') {
    const body = await readJson(req);
    const c = body.customer || {};
    const customer = {
      name: String(c.name || '').trim().slice(0, 120),
      phone: String(c.phone || '').trim().slice(0, 40),
      address: String(c.address || '').trim().slice(0, 400),
      notes: String(c.notes || '').trim().slice(0, 500),
    };
    if (!customer.name || !customer.phone || !customer.address) {
      throw new HttpError(400, 'الاسم والجوال والعنوان مطلوبة');
    }
    if (!Array.isArray(body.items) || !body.items.length) {
      throw new HttpError(400, 'السلة فارغة');
    }
    const paymentMethod = body.paymentMethod;
    if (!PAYMENT_METHODS.includes(paymentMethod)) throw new HttpError(400, 'اختر طريقة الدفع');
    if (paymentMethod === 'bank_transfer' && !BANK.iban) throw new HttpError(400, 'التحويل البنكي غير مفعّل');

    // نحسب السعر من السيرفر دائماً ولا نثق بسعر من المتصفح
    const lines = [];
    let total = 0;
    for (const it of body.items) {
      const qty = Math.floor(Number(it.qty));
      const prod = db.products.find((x) => x.id === it.id && x.active);
      if (!prod) throw new HttpError(400, 'منتج غير متاح في السلة');
      if (!Number.isFinite(qty) || qty < 1 || qty > 999) throw new HttpError(400, 'كمية غير صحيحة');
      if (prod.stock !== null && prod.stock < qty) {
        throw new HttpError(400, `الكمية المطلوبة من "${prod.name}" غير متوفرة`);
      }
      lines.push({ id: prod.id, name: prod.name, price: prod.price, qty, subtotal: prod.price * qty });
      total += prod.price * qty;
    }

    const orderId = newId();
    const orderNumber = 'O' + String(db.orders.length + 1).padStart(5, '0');
    // ننشئ فاتورة الدفع قبل خصم المخزون، فإن فشلت لا يتغير شيء
    let invoice = null;
    if (ONLINE_METHODS.includes(paymentMethod) && MOYASAR_KEY) {
      invoice = await createMoyasarInvoice({ id: orderId, number: orderNumber, total });
    }

    // خصم المخزون بعد التحقق من كل السطور
    for (const l of lines) {
      const prod = db.products.find((x) => x.id === l.id);
      if (prod.stock !== null) prod.stock -= l.qty;
    }

    const order = {
      id: orderId,
      number: orderNumber,
      customer,
      paymentInvoiceId: invoice ? invoice.id : null,
      items: lines,
      total,
      paymentMethod,
      paymentStatus: 'unpaid', // unpaid | paid (يؤكدها الأدمن بعد استلام المبلغ)
      status: 'new', // new | preparing | shipped | done | cancelled
      createdAt: new Date().toISOString(),
    };
    db.orders.push(order);
    saveDb();
    return send(res, 201, {
      order: { number: order.number, total, currency: CURRENCY, paymentMethod },
      bank: paymentMethod === 'bank_transfer'
        ? { ...BANK, reference: order.number }
        : null,
      paymentUrl: invoice ? invoice.url : null,
    });
  }

  // --- عودة العميل من Moyasar ---
  if (p === '/api/payments/moyasar/return') {
    const order = db.orders.find((x) => x.id === url.searchParams.get('order'));
    if (!order || !order.paymentInvoiceId) throw new HttpError(404, 'الطلب غير موجود');
    let paid = false;
    try {
      paid = await confirmMoyasarPayment(order);
    } catch (err) {
      console.error(err);
    }
    res.writeHead(302, { Location: paid ? `/?paid=${order.number}` : `/?payment=failed` });
    return res.end();
  }

  // --- الأدمن ---
  if (m === 'POST' && p === '/api/admin/login') {
    const body = await readJson(req);
    if (!passwordOk(body.password)) throw new HttpError(401, 'كلمة المرور غير صحيحة');
    const token = crypto.randomBytes(32).toString('hex');
    sessions.add(token);
    return send(res, 200, { token });
  }

  if (m === 'POST' && p === '/api/admin/logout') {
    const h = req.headers.authorization || '';
    sessions.delete(h.slice(7));
    return send(res, 200, { ok: true });
  }

  if (p.startsWith('/api/admin/')) requireAdmin(req);

  if (m === 'GET' && p === '/api/admin/products') {
    return send(res, 200, { products: db.products, currency: CURRENCY });
  }

  if (m === 'POST' && p === '/api/admin/products') {
    const prod = cleanProduct(await readJson(req));
    db.products.push(prod);
    saveDb();
    return send(res, 201, { product: prod });
  }

  if (p.startsWith('/api/admin/products/')) {
    const id = p.split('/')[4];
    const idx = db.products.findIndex((x) => x.id === id);
    if (idx === -1) throw new HttpError(404, 'المنتج غير موجود');

    if (m === 'PUT') {
      const prod = cleanProduct(await readJson(req), db.products[idx]);
      db.products[idx] = prod;
      saveDb();
      return send(res, 200, { product: prod });
    }
    if (m === 'DELETE') {
      db.products.splice(idx, 1);
      saveDb();
      return send(res, 200, { ok: true });
    }
  }

  if (m === 'POST' && p === '/api/admin/upload') {
    const body = await readJson(req);
    const match = /^data:image\/(png|jpeg|webp|gif);base64,(.+)$/.exec(body.data || '');
    if (!match) throw new HttpError(400, 'ملف الصورة غير مدعوم (png, jpeg, webp, gif)');
    const ext = match[1] === 'jpeg' ? 'jpg' : match[1];
    const buf = Buffer.from(match[2], 'base64');
    if (buf.length > 4 * 1024 * 1024) throw new HttpError(413, 'حجم الصورة يتجاوز 4MB');
    const name = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}.${ext}`;
    fs.writeFileSync(path.join(UPLOAD_DIR, name), buf);
    return send(res, 201, { url: `/uploads/${name}` });
  }

  if (m === 'GET' && p === '/api/admin/orders') {
    const orders = [...db.orders].reverse();
    return send(res, 200, { orders });
  }

  if (m === 'PATCH' && p.startsWith('/api/admin/orders/')) {
    const id = p.split('/')[4];
    const order = db.orders.find((x) => x.id === id);
    if (!order) throw new HttpError(404, 'الطلب غير موجود');
    const body = await readJson(req);
    if (body.paymentStatus !== undefined) {
      if (!['unpaid', 'paid'].includes(body.paymentStatus)) throw new HttpError(400, 'حالة دفع غير صحيحة');
      order.paymentStatus = body.paymentStatus;
      order.updatedAt = new Date().toISOString();
      saveDb();
    }
    const allowed = ['new', 'preparing', 'shipped', 'done', 'cancelled'];
    if (body.status !== undefined) {
      if (!allowed.includes(body.status)) throw new HttpError(400, 'حالة غير صحيحة');
      // إلغاء الطلب يُعيد المخزون
      if (body.status === 'cancelled' && order.status !== 'cancelled') {
        for (const l of order.items) {
          const prod = db.products.find((x) => x.id === l.id);
          if (prod && prod.stock !== null) prod.stock += l.qty;
        }
      }
      order.status = body.status;
      order.updatedAt = new Date().toISOString();
      saveDb();
    }
    return send(res, 200, { order });
  }

  throw new HttpError(404, 'مسار غير موجود');
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
};

function serveFile(res, baseDir, relPath) {
  const full = path.normalize(path.join(baseDir, relPath));
  if (!full.startsWith(baseDir + path.sep)) throw new HttpError(403, 'ممنوع');
  if (!fs.existsSync(full) || fs.statSync(full).isDirectory()) throw new HttpError(404, 'غير موجود');
  const ext = path.extname(full).toLowerCase();
  send(res, 200, fs.readFileSync(full), { 'Content-Type': MIME[ext] || 'application/octet-stream' });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const p = decodeURIComponent(url.pathname);

    if (p.startsWith('/api/')) {
      return await handleApi(req, res, url);
    }
    if (p === '/' || p === '/index.html') return serveFile(res, PUBLIC_DIR, 'index.html');
    if (p === '/admin' || p === '/admin/' || p === '/admin.html') return serveFile(res, PUBLIC_DIR, 'admin.html');
    if (p.startsWith('/uploads/')) return serveFile(res, UPLOAD_DIR, p.slice('/uploads/'.length));
    return serveFile(res, PUBLIC_DIR, p.slice(1));
  } catch (err) {
    if (err instanceof HttpError) return send(res, err.status, { error: err.message });
    console.error(err);
    return send(res, 500, { error: 'خطأ داخلي في الخادم' });
  }
});

server.listen(PORT, () => {
  console.log(`المتجر يعمل على http://localhost:${PORT}`);
  console.log(`لوحة الأدمن على http://localhost:${PORT}/admin`);
});
