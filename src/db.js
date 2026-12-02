// قاعدة البيانات: PostgreSQL (Neon). كل المبالغ أعداد صحيحة بأصغر وحدة (قرش/هللة).
const path = require('node:path');
const crypto = require('node:crypto');
const { AsyncLocalStorage } = require('node:async_hooks');
const { Pool, types } = require('pg');

try { process.loadEnvFile(path.join(__dirname, '..', '.env')); } catch { /* مفيش ملف .env */ }
if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL غير موجود. انسخ backend/.env.example إلى backend/.env وحط فيه رابط قاعدة البيانات.');
  process.exit(1);
}

// BIGINT و NUMERIC بيرجعوا نصوص افتراضيًا؛ مبالغنا أعداد صحيحة آمنة فنحوّلها لأرقام
types.setTypeParser(20, Number);
types.setTypeParser(1700, Number);

// بنستخرج الرابط حتى لو اتلصق ومعاه علامات تنصيص أو كلمة psql، ونظبط إعدادات SSL
const found = process.env.DATABASE_URL.match(/postgres(?:ql)?:\/\/[^\s'"]+/);
if (!found) { console.error('DATABASE_URL في backend/.env مش رابط PostgreSQL صحيح (لازم يبدأ بـ postgresql://).'); process.exit(1); }
const url = new URL(found[0]);
url.searchParams.delete('channel_binding');
if (url.searchParams.get('sslmode') === 'require') url.searchParams.set('sslmode', 'verify-full');

// ===== تعدد الشركات: كل شركة ليها قاعدة بيانات لوحدها =====
// الشركة رقم 1 = قاعدة البيانات الأصلية (DATABASE_URL). أي شركة جديدة بتاخد قاعدة اسمها hola_t<رقمها> على نفس السيرفر.
// جدول الشركات وجدول "البريد ده تبع أنهي شركة" في schema اسمها platform جوه القاعدة الأصلية.
const BASE_DB = decodeURIComponent(url.pathname.slice(1)) || 'postgres';
const mkPool = (dbName, max) => {
  const u = new URL(url.toString()); u.pathname = '/' + encodeURIComponent(dbName);
  const p = new Pool({ connectionString: u.toString(), max, idleTimeoutMillis: 15000, keepAlive: true });
  p.on('error', e => console.error(`انقطع اتصال بقاعدة البيانات (${dbName}):`, e.message));
  return p;
};
const pool = mkPool(BASE_DB, 10);
const pools = new Map([[1, pool]]);
const dbNameOf = t => (t === 1 ? BASE_DB : `hola_t${Number(t)}`);
const poolFor = t => {
  t = Number(t);
  if (!pools.has(t)) pools.set(t, mkPool(dbNameOf(t), 4));
  return pools.get(t);
};

// السياق الحالي (الشركة + اتصال المعاملة لو موجود) بيتنقل تلقائيًا مع كل await
const als = new AsyncLocalStorage();
const toPg = sql => { let i = 0; return sql.replace(/\?/g, () => '$' + ++i); };
// أمان: أي استعلام لازم يكون عارف هو تبع أنهي شركة. لو السياق ضاع بنرفض بدل ما نكتب في شركة غلط
const ctx = () => {
  const c = als.getStore();
  if (!c?.tenant) throw new Error('خطأ داخلي: الاستعلام من غير شركة محددة');
  return c;
};
const tenant = () => ctx().tenant;
const run = async (sql, params = []) => { const c = ctx(); return (c.client || poolFor(c.tenant)).query(toPg(sql), params); };
const all = async (sql, params) => (await run(sql, params)).rows;
const get = async (sql, params) => (await run(sql, params)).rows[0];
// استعلام على القاعدة الأصلية (جداول المنصة) مهما كانت الشركة الحالية
const prun = (sql, params = []) => pool.query(toPg(sql), params);
const pget = async (sql, params) => (await prun(sql, params)).rows[0];
const pall = async (sql, params) => (await prun(sql, params)).rows;

// معاملة واحدة: يا كله يتحفظ يا ولا حاجة
async function tx(fn) {
  const c = ctx();
  if (c.client) return fn();
  const client = await poolFor(c.tenant).connect();
  try {
    await client.query('BEGIN');
    const r = await als.run({ ...c, client }, fn);
    await client.query('COMMIT');
    return r;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { client.release(); }
}

// تشغيل كود جوه شركة معينة (أول مرة: بيتأكد إن جداولها متجهزة)
const readyMap = new Map();
function ready(t) {
  t = Number(t);
  if (!readyMap.has(t)) readyMap.set(t, poolFor(t).query(SCHEMA).catch(e => { readyMap.delete(t); throw e; }));
  return readyMap.get(t);
}
async function withTenant(t, fn) { await ready(t); return als.run({ tenant: Number(t) }, fn); }
const enterTenant = (t, fn) => als.run({ tenant: Number(t) }, fn); // للـ middleware بعد ready()

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (id SERIAL PRIMARY KEY, name TEXT NOT NULL, email TEXT UNIQUE NOT NULL, salt TEXT, hash TEXT);
CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user_id INTEGER REFERENCES users(id), created_at TEXT);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS accounts (id SERIAL PRIMARY KEY, code TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('asset','liability','equity','revenue','expense')),
  is_cash INTEGER NOT NULL DEFAULT 0, cf TEXT NOT NULL DEFAULT 'operating');
CREATE TABLE IF NOT EXISTS entries (id SERIAL PRIMARY KEY, date TEXT NOT NULL, memo TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','posted')), reversed_by INTEGER,
  created_by INTEGER REFERENCES users(id), created_at TEXT);
CREATE TABLE IF NOT EXISTS lines (id SERIAL PRIMARY KEY, entry_id INTEGER NOT NULL REFERENCES entries(id),
  account_id INTEGER NOT NULL REFERENCES accounts(id), debit BIGINT NOT NULL DEFAULT 0, credit BIGINT NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS contacts (id SERIAL PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL CHECK (type IN ('customer','vendor')), phone TEXT);
CREATE TABLE IF NOT EXISTS reps (id SERIAL PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL CHECK (type IN ('sales','purchase')), phone TEXT,
  credit_limit BIGINT NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS products (id SERIAL PRIMARY KEY, sku TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
  cost BIGINT NOT NULL DEFAULT 0, price BIGINT NOT NULL DEFAULT 0, qty INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS invoices (id SERIAL PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('sale','purchase')),
  contact_id INTEGER NOT NULL REFERENCES contacts(id), rep_id INTEGER REFERENCES reps(id), date TEXT NOT NULL,
  total BIGINT NOT NULL, paid BIGINT NOT NULL DEFAULT 0, entry_id INTEGER REFERENCES entries(id), created_at TEXT);
CREATE TABLE IF NOT EXISTS invoice_lines (id SERIAL PRIMARY KEY, invoice_id INTEGER NOT NULL REFERENCES invoices(id),
  product_id INTEGER NOT NULL REFERENCES products(id), qty INTEGER NOT NULL, price BIGINT NOT NULL);
CREATE TABLE IF NOT EXISTS payments (id SERIAL PRIMARY KEY, invoice_id INTEGER NOT NULL REFERENCES invoices(id), amount BIGINT NOT NULL,
  date TEXT NOT NULL, entry_id INTEGER REFERENCES entries(id));
CREATE TABLE IF NOT EXISTS stock_moves (id SERIAL PRIMARY KEY, product_id INTEGER NOT NULL REFERENCES products(id), date TEXT NOT NULL, qty INTEGER NOT NULL, ref TEXT);
CREATE TABLE IF NOT EXISTS expenses (id SERIAL PRIMARY KEY, date TEXT NOT NULL, account_id INTEGER NOT NULL REFERENCES accounts(id),
  pay_account_id INTEGER NOT NULL REFERENCES accounts(id), amount BIGINT NOT NULL, memo TEXT, entry_id INTEGER REFERENCES entries(id));
CREATE INDEX IF NOT EXISTS lines_entry_idx ON lines(entry_id);
CREATE INDEX IF NOT EXISTS lines_account_idx ON lines(account_id);
CREATE INDEX IF NOT EXISTS entries_date_idx ON entries(date);
CREATE INDEX IF NOT EXISTS invoices_contact_idx ON invoices(contact_id);
CREATE INDEX IF NOT EXISTS invoices_rep_idx ON invoices(rep_id);
CREATE INDEX IF NOT EXISTS payments_invoice_idx ON payments(invoice_id);
-- الصلاحيات (ترقية القواعد القديمة: المستخدم الموجود بيفضل مدير)
ALTER TABLE users ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'admin';
ALTER TABLE users ALTER COLUMN role SET DEFAULT 'viewer';
ALTER TABLE users ADD COLUMN IF NOT EXISTS rep_id INTEGER REFERENCES reps(id);
ALTER TABLE users ADD COLUMN IF NOT EXISTS active INTEGER NOT NULL DEFAULT 1;
ALTER TABLE users ADD COLUMN IF NOT EXISTS must_change INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN IF NOT EXISTS created_at TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS phone TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS job_title TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS last_login TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS company_name TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS country TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS company_size TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS industry TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS signup INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN IF NOT EXISTS terms_at TEXT;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS ip TEXT;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS ua TEXT;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS created_by INTEGER REFERENCES users(id);
ALTER TABLE expenses ADD COLUMN IF NOT EXISTS created_by INTEGER REFERENCES users(id);
CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions(user_id);
-- شجرة حسابات بمستويات + مرجع القيد المستورد + فواتير الأرصدة الافتتاحية
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS parent_id INTEGER REFERENCES accounts(id);
ALTER TABLE entries ADD COLUMN IF NOT EXISTS ref TEXT;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS note TEXT;
CREATE INDEX IF NOT EXISTS accounts_parent_idx ON accounts(parent_id);
-- الخزينة: سندات قبض وصرف وتحويل
CREATE TABLE IF NOT EXISTS vouchers (id SERIAL PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('receipt','payment','transfer')),
  date TEXT NOT NULL, cash_account_id INTEGER NOT NULL REFERENCES accounts(id), other_account_id INTEGER NOT NULL REFERENCES accounts(id),
  contact_id INTEGER REFERENCES contacts(id), amount BIGINT NOT NULL, memo TEXT, entry_id INTEGER REFERENCES entries(id),
  created_by INTEGER REFERENCES users(id), created_at TEXT);
CREATE INDEX IF NOT EXISTS vouchers_cash_idx ON vouchers(cash_account_id);
-- المرتبات
CREATE TABLE IF NOT EXISTS employees (id SERIAL PRIMARY KEY, name TEXT NOT NULL, job TEXT, phone TEXT,
  salary BIGINT NOT NULL DEFAULT 0, allowances BIGINT NOT NULL DEFAULT 0, deductions BIGINT NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1, hired_at TEXT, created_at TEXT);
CREATE TABLE IF NOT EXISTS advances (id SERIAL PRIMARY KEY, employee_id INTEGER NOT NULL REFERENCES employees(id), date TEXT NOT NULL,
  amount BIGINT NOT NULL, pay_account_id INTEGER NOT NULL REFERENCES accounts(id), memo TEXT, entry_id INTEGER REFERENCES entries(id),
  created_by INTEGER REFERENCES users(id), created_at TEXT);
CREATE TABLE IF NOT EXISTS payroll_runs (id SERIAL PRIMARY KEY, month TEXT UNIQUE NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','posted','paid')),
  entry_id INTEGER REFERENCES entries(id), pay_entry_id INTEGER REFERENCES entries(id), pay_account_id INTEGER REFERENCES accounts(id),
  paid_at TEXT, created_by INTEGER REFERENCES users(id), created_at TEXT);
CREATE TABLE IF NOT EXISTS payroll_lines (id SERIAL PRIMARY KEY, run_id INTEGER NOT NULL REFERENCES payroll_runs(id),
  employee_id INTEGER NOT NULL REFERENCES employees(id), basic BIGINT NOT NULL DEFAULT 0, allowances BIGINT NOT NULL DEFAULT 0,
  bonus BIGINT NOT NULL DEFAULT 0, deductions BIGINT NOT NULL DEFAULT 0, advance BIGINT NOT NULL DEFAULT 0, net BIGINT NOT NULL DEFAULT 0,
  UNIQUE (run_id, employee_id));
-- سجل المراقبة: كل عملية تعديل مين عملها وإمتى
CREATE TABLE IF NOT EXISTS audit_log (id BIGSERIAL PRIMARY KEY, at TEXT NOT NULL, user_id INTEGER, user_name TEXT,
  method TEXT, path TEXT, status INTEGER, ip TEXT, detail TEXT);
CREATE INDEX IF NOT EXISTS audit_at_idx ON audit_log(at);
-- ضريبة القيمة المضافة + ترقيم متسلسل بدون فجوات + المرتجعات
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS number INTEGER;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS subtotal BIGINT;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS vat BIGINT NOT NULL DEFAULT 0;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS vat_rate NUMERIC NOT NULL DEFAULT 0;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS returned BIGINT NOT NULL DEFAULT 0;
ALTER TABLE invoice_lines ADD COLUMN IF NOT EXISTS cost BIGINT;
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS vat_no TEXT;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS note TEXT;
CREATE TABLE IF NOT EXISTS counters (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
UPDATE invoices SET subtotal=total WHERE subtotal IS NULL;
UPDATE invoices i SET number=x.n FROM (SELECT id, ROW_NUMBER() OVER (PARTITION BY kind ORDER BY id) AS n FROM invoices) x
  WHERE x.id=i.id AND NOT EXISTS (SELECT 1 FROM invoices WHERE number IS NOT NULL);
INSERT INTO counters (key,value) SELECT 'invoice_'||kind, MAX(number) FROM invoices WHERE number IS NOT NULL GROUP BY kind ON CONFLICT (key) DO NOTHING;
CREATE UNIQUE INDEX IF NOT EXISTS invoices_number_idx ON invoices(kind, number);
CREATE TABLE IF NOT EXISTS returns (id SERIAL PRIMARY KEY, invoice_id INTEGER NOT NULL REFERENCES invoices(id), number INTEGER NOT NULL,
  date TEXT NOT NULL, subtotal BIGINT NOT NULL, vat BIGINT NOT NULL DEFAULT 0, total BIGINT NOT NULL, refund BIGINT NOT NULL DEFAULT 0,
  refund_account_id INTEGER REFERENCES accounts(id), reason TEXT, entry_id INTEGER REFERENCES entries(id),
  created_by INTEGER REFERENCES users(id), created_at TEXT);
CREATE TABLE IF NOT EXISTS return_lines (id SERIAL PRIMARY KEY, return_id INTEGER NOT NULL REFERENCES returns(id),
  invoice_line_id INTEGER NOT NULL REFERENCES invoice_lines(id), product_id INTEGER NOT NULL REFERENCES products(id),
  qty INTEGER NOT NULL, price BIGINT NOT NULL, cost BIGINT NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS returns_invoice_idx ON returns(invoice_id);
-- تواريخ الاستحقاق وشروط الدفع وحد إعادة الطلب
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS due_date TEXT;
UPDATE invoices SET due_date=date WHERE due_date IS NULL;
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS payment_terms INTEGER NOT NULL DEFAULT 0;
ALTER TABLE products ADD COLUMN IF NOT EXISTS min_qty INTEGER NOT NULL DEFAULT 0;
-- طلبات الاعتماد: العملية بتتحفظ كما هي وتتنفذ لما المدير يوافق
CREATE TABLE IF NOT EXISTS approvals (id SERIAL PRIMARY KEY, kind TEXT NOT NULL, payload TEXT NOT NULL, summary TEXT, reasons TEXT,
  amount BIGINT, status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  requested_by INTEGER REFERENCES users(id), requested_at TEXT, decided_by INTEGER REFERENCES users(id), decided_at TEXT, note TEXT, result_id INTEGER);
-- عروض الأسعار
CREATE TABLE IF NOT EXISTS quotes (id SERIAL PRIMARY KEY, number INTEGER NOT NULL, contact_id INTEGER NOT NULL REFERENCES contacts(id),
  date TEXT NOT NULL, valid_until TEXT, subtotal BIGINT NOT NULL, vat BIGINT NOT NULL DEFAULT 0, vat_rate NUMERIC NOT NULL DEFAULT 0, total BIGINT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','accepted','rejected','converted')), invoice_id INTEGER REFERENCES invoices(id),
  note TEXT, created_by INTEGER REFERENCES users(id), created_at TEXT);
CREATE TABLE IF NOT EXISTS quote_lines (id SERIAL PRIMARY KEY, quote_id INTEGER NOT NULL REFERENCES quotes(id),
  product_id INTEGER NOT NULL REFERENCES products(id), qty INTEGER NOT NULL, price BIGINT NOT NULL);
-- القيود المتكررة (إيجار، اشتراكات، إهلاك...)
CREATE TABLE IF NOT EXISTS recurring (id SERIAL PRIMARY KEY, name TEXT NOT NULL, memo TEXT NOT NULL, lines TEXT NOT NULL,
  day INTEGER NOT NULL, next_date TEXT NOT NULL, end_date TEXT, active INTEGER NOT NULL DEFAULT 1, last_run TEXT, last_error TEXT,
  runs INTEGER NOT NULL DEFAULT 0, created_by INTEGER REFERENCES users(id), created_at TEXT);
-- المرفقات (صور وPDF) محفوظة في قاعدة البيانات
CREATE TABLE IF NOT EXISTS attachments (id SERIAL PRIMARY KEY, ref_type TEXT NOT NULL, ref_id INTEGER NOT NULL, name TEXT NOT NULL,
  mime TEXT NOT NULL, size INTEGER NOT NULL, data BYTEA NOT NULL, created_by INTEGER REFERENCES users(id), created_at TEXT);
CREATE INDEX IF NOT EXISTS attachments_ref_idx ON attachments(ref_type, ref_id);
-- الملفات الجديدة بتتحفظ على الجهاز في backend/uploads (عشان الملفات الكبيرة)، والقديمة فاضلة في القاعدة
ALTER TABLE attachments ADD COLUMN IF NOT EXISTS path TEXT;
ALTER TABLE attachments ALTER COLUMN data DROP NOT NULL;
-- قفل الخزنة اليومي
CREATE TABLE IF NOT EXISTS cash_closings (id SERIAL PRIMARY KEY, cash_account_id INTEGER NOT NULL REFERENCES accounts(id), date TEXT NOT NULL,
  system_balance BIGINT NOT NULL, counted BIGINT NOT NULL, difference BIGINT NOT NULL, responsible TEXT, note TEXT,
  entry_id INTEGER REFERENCES entries(id), created_by INTEGER REFERENCES users(id), created_at TEXT, UNIQUE (cash_account_id, date));
-- الجرد واعتماد الفروق
CREATE TABLE IF NOT EXISTS stock_counts (id SERIAL PRIMARY KEY, number INTEGER NOT NULL, date TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','submitted','approved','rejected')), note TEXT,
  entry_id INTEGER REFERENCES entries(id), created_by INTEGER REFERENCES users(id), created_at TEXT,
  decided_by INTEGER REFERENCES users(id), decided_at TEXT, decision_note TEXT);
CREATE TABLE IF NOT EXISTS stock_count_lines (id SERIAL PRIMARY KEY, count_id INTEGER NOT NULL REFERENCES stock_counts(id),
  product_id INTEGER NOT NULL REFERENCES products(id), system_qty INTEGER NOT NULL, counted_qty INTEGER, cost BIGINT NOT NULL DEFAULT 0,
  UNIQUE (count_id, product_id));
-- الأصول الثابتة: سجل الأصل + أقساط الإهلاك المرحّلة
CREATE TABLE IF NOT EXISTS fixed_assets (id SERIAL PRIMARY KEY, code TEXT NOT NULL, name TEXT NOT NULL, category TEXT NOT NULL DEFAULT 'other',
  location TEXT, serial_no TEXT, purchase_date TEXT NOT NULL, start_date TEXT NOT NULL, cost BIGINT NOT NULL, salvage BIGINT NOT NULL DEFAULT 0,
  method TEXT NOT NULL DEFAULT 'straight' CHECK (method IN ('straight','declining')), rate DOUBLE PRECISION NOT NULL, life_months INTEGER NOT NULL,
  opening_dep BIGINT NOT NULL DEFAULT 0, depreciated BIGINT NOT NULL DEFAULT 0, last_month TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','done','disposed')),
  asset_account_id INTEGER REFERENCES accounts(id), funding TEXT, pay_account_id INTEGER REFERENCES accounts(id),
  entry_id INTEGER REFERENCES entries(id), disposed_at TEXT, disposal_type TEXT, disposal_amount BIGINT, disposal_entry_id INTEGER REFERENCES entries(id),
  last_error TEXT, note TEXT, created_by INTEGER REFERENCES users(id), created_at TEXT);
CREATE TABLE IF NOT EXISTS asset_depreciations (id SERIAL PRIMARY KEY, asset_id INTEGER NOT NULL REFERENCES fixed_assets(id),
  month TEXT NOT NULL, amount BIGINT NOT NULL, entry_id INTEGER REFERENCES entries(id), created_at TEXT, UNIQUE (asset_id, month));
-- نسب (عمولات) المناديب والموظفين
ALTER TABLE reps ADD COLUMN IF NOT EXISTS commission_pct DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE reps ADD COLUMN IF NOT EXISTS commission_base TEXT NOT NULL DEFAULT 'sales';
ALTER TABLE employees ADD COLUMN IF NOT EXISTS commission_pct DOUBLE PRECISION NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS commissions (id SERIAL PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('rep','employee')), person_id INTEGER NOT NULL,
  person_name TEXT NOT NULL, month TEXT NOT NULL, base BIGINT NOT NULL DEFAULT 0, pct DOUBLE PRECISION NOT NULL DEFAULT 0, amount BIGINT NOT NULL,
  note TEXT, entry_id INTEGER REFERENCES entries(id), paid INTEGER NOT NULL DEFAULT 0, pay_entry_id INTEGER REFERENCES entries(id),
  pay_account_id INTEGER REFERENCES accounts(id), paid_at TEXT, created_by INTEGER REFERENCES users(id), created_at TEXT);
CREATE INDEX IF NOT EXISTS commissions_month_idx ON commissions(month);
-- التأمينات الاجتماعية في المرتبات
ALTER TABLE employees ADD COLUMN IF NOT EXISTS insured INTEGER NOT NULL DEFAULT 1;
ALTER TABLE employees ADD COLUMN IF NOT EXISTS insurance_salary BIGINT;
ALTER TABLE payroll_lines ADD COLUMN IF NOT EXISTS insurance BIGINT NOT NULL DEFAULT 0;
ALTER TABLE payroll_lines ADD COLUMN IF NOT EXISTS company_insurance BIGINT NOT NULL DEFAULT 0;
ALTER TABLE payroll_runs ADD COLUMN IF NOT EXISTS auto INTEGER NOT NULL DEFAULT 0;
`;
const init = () => ready(1);

const PLATFORM = `
CREATE SCHEMA IF NOT EXISTS platform;
CREATE TABLE IF NOT EXISTS platform.tenants (id SERIAL PRIMARY KEY, name TEXT NOT NULL, db_name TEXT,
  status TEXT NOT NULL DEFAULT 'active', plan TEXT NOT NULL DEFAULT 'trial', expires_at TEXT,
  country TEXT, phone TEXT, owner_email TEXT, industry TEXT, company_size TEXT, note TEXT, created_at TEXT);
CREATE TABLE IF NOT EXISTS platform.logins (email TEXT PRIMARY KEY, tenant_id INTEGER NOT NULL REFERENCES platform.tenants(id));
CREATE INDEX IF NOT EXISTS logins_tenant_idx ON platform.logins(tenant_id);
`;
// بيجهز جداول المنصة، ويسجل القاعدة الأصلية كشركة رقم 1، ويربط مستخدميها الحاليين بيها
async function initPlatform() {
  await pool.query(PLATFORM);
  await init();
  const company = (await withTenant(1, () => get("SELECT value FROM settings WHERE key='company'")))?.value || 'الشركة الأساسية';
  await prun(`INSERT INTO platform.tenants (id,name,db_name,status,plan,created_at) VALUES (1,?,?,'active','owner',?) ON CONFLICT (id) DO NOTHING`, [company, BASE_DB, new Date().toISOString()]);
  await prun("SELECT setval(pg_get_serial_sequence('platform.tenants','id'), GREATEST((SELECT MAX(id) FROM platform.tenants), 1))");
  await syncLogins(1);
}
// بيخلّي جدول الدخول مطابق لمستخدمي شركة معينة (بعد استرجاع نسخة احتياطية مثلًا)
async function syncLogins(t) {
  const users = await withTenant(t, () => all('SELECT email FROM users'));
  for (const u of users) await prun('INSERT INTO platform.logins (email, tenant_id) VALUES (?,?) ON CONFLICT (email) DO NOTHING', [u.email.toLowerCase(), t]);
  await prun('DELETE FROM platform.logins WHERE tenant_id=? AND NOT (email = ANY(?))', [t, users.map(u => u.email.toLowerCase())]);
}
// إنشاء قاعدة بيانات فاضية لشركة جديدة
async function createTenantDb(t) {
  const name = dbNameOf(t);
  if (!/^hola_t\d+$/.test(name)) throw new Error('اسم قاعدة غير صالح');
  const exists = await pget('SELECT 1 AS x FROM pg_database WHERE datname=?', [name]);
  if (!exists) await pool.query(`CREATE DATABASE "${name}"`);
  await ready(t);
  return name;
}

// حذف قاعدة شركة نهائيًا (بعد قفل اتصالاتنا بيها)
async function dropTenantDb(t) {
  t = Number(t);
  if (t === 1) throw new Error('مينفعش تتحذف شركة المالك');
  const name = dbNameOf(t);
  if (!/^hola_t\d+$/.test(name)) throw new Error('اسم قاعدة غير صالح');
  const p = pools.get(t);
  pools.delete(t); readyMap.delete(t);
  if (p) await p.end().catch(() => {});
  await pool.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
}

const hashPw = (pw, salt) => crypto.scryptSync(pw, salt, 32).toString('hex');
const now = () => new Date().toISOString();
const bad = (msg, status = 400) => { const e = new Error(msg); e.status = status; throw e; };

module.exports = { pool, poolFor, init, initPlatform, syncLogins, createTenantDb, dropTenantDb, run, all, get, tx, prun, pget, pall, tenant, withTenant, enterTenant, ready, dbNameOf, hashPw, now, bad };
