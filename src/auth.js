// المستخدمون والصلاحيات: أدوار ثابتة، كل دور ليه مجموعة صلاحيات، والمندوب بيشوف شغله بس
const crypto = require('node:crypto');
const { get, run, hashPw, now, bad, withTenant, enterTenant, ready } = require('./db');

const PERMS = [
  'dashboard', 'reports',
  'accounts.view', 'accounts.manage', 'entries.view', 'entries.manage',
  'sales.view', 'sales.create', 'purchases.view', 'purchases.create', 'invoices.pay',
  'expenses.view', 'expenses.manage', 'inventory.view', 'inventory.manage',
  'contacts.view', 'contacts.manage', 'reps.view', 'reps.manage',
  'treasury.view', 'treasury.manage', 'payroll.view', 'payroll.manage', 'assets.view', 'assets.manage', 'commissions', 'import', 'returns',
  'settings', 'users', 'audit', 'backup', 'approve',
];
const VIEW = ['dashboard', 'reports', 'accounts.view', 'entries.view', 'sales.view', 'purchases.view',
  'expenses.view', 'inventory.view', 'contacts.view', 'reps.view', 'treasury.view', 'assets.view'];

const ROLES = {
  admin: { label: 'مدير النظام', perms: PERMS },
  accountant: { label: 'محاسب', perms: PERMS.filter(p => !['settings', 'users', 'reps.manage', 'audit', 'backup', 'approve'].includes(p)) },
  viewer: { label: 'مشاهد (قراءة فقط)', perms: VIEW },
  sales_rep: { label: 'مندوب مبيعات', rep: 'sales',
    perms: ['sales.view', 'sales.create', 'invoices.pay', 'inventory.view', 'contacts.view', 'contacts.manage'] },
  purchase_rep: { label: 'مندوب مشتريات', rep: 'purchase',
    perms: ['purchases.view', 'purchases.create', 'invoices.pay', 'inventory.view', 'contacts.view', 'contacts.manage'] },
};

const SESSION_DAYS = 30;
const newSalt = () => crypto.randomBytes(16).toString('hex');
const checkPw = (pw, u) => {
  const a = Buffer.from(hashPw(String(pw || ''), u.salt), 'hex'), b = Buffer.from(u.hash || '', 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

// الجلسات في ذاكرة السيرفر لمدة قصيرة عشان ما نسألش قاعدة البيانات في كل طلب
const cache = new Map();
const CACHE_MS = 30_000;
const clearCache = () => cache.clear();

async function loadUser(token) {
  const hit = cache.get(token);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.user;
  const u = await get(`SELECT u.id, u.name, u.email, u.phone, u.job_title, u.created_at, u.last_login, (u.avatar IS NOT NULL) AS has_avatar, u.role, u.rep_id, u.active, u.must_change, s.created_at AS session_at,
      r.name AS rep_name, r.type AS rep_type
    FROM sessions s JOIN users u ON u.id=s.user_id LEFT JOIN reps r ON r.id=u.rep_id WHERE s.token=?`, [token]);
  if (!u || !u.active || !ROLES[u.role] || Date.now() - Date.parse(u.session_at) > SESSION_DAYS * 864e5) {
    cache.delete(token);
    if (u) await run('DELETE FROM sessions WHERE token=?', [token]);
    return null;
  }
  const role = ROLES[u.role];
  const user = { ...u, roleLabel: role.label, perms: new Set(role.perms),
    // المندوب مربوط بمندوب من نفس نوعه؛ لو مش مربوط ميشوفش أي فواتير (-1)
    repScope: role.rep ? (u.rep_id && u.rep_type === role.rep ? u.rep_id : -1) : null };
  cache.set(token, { user, at: Date.now() });
  return user;
}

const bearer = req => (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
// التوكن بيبدأ برقم الشركة: "5.abcdef..." (التوكنات القديمة من غير رقم = الشركة 1)
const tenantOfToken = token => { const m = /^(\d+)\./.exec(token || ''); return m ? Number(m[1]) : 1; };
async function authenticate(req, res, next) {
  const token = bearer(req);
  if (!token) bad('سجّل الدخول أولًا', 401);
  const t = tenantOfToken(token);
  const st = await require('./platform').tenantState(t);
  if (!st) bad('سجّل الدخول أولًا', 401);
  await ready(t);
  return enterTenant(t, async () => {
    const user = await loadUser(token);
    if (!user) bad('سجّل الدخول أولًا', 401);
    // شركة المالك لو اتوقفت: مستخدمينها بيتمنعوا، والمالك نفسه (المدير) بيفضل يدخل عشان يدير المنصة
    if (!st.ok && !(t === 1 && user.role === 'admin')) bad(st.msg, 403);
    req.user = user; req.userId = user.id; req.token = token; req.tenant = t; req.company = st;
    next();
  });
}
const has = (req, p) => req.user.perms.has(p);
// can('a', 'b') = لازم يكون عنده واحدة منهم على الأقل
const can = (...perms) => (req, res, next) => {
  if (!perms.some(p => has(req, p))) bad('مش مسموح لك بالعملية دي', 403);
  next();
};

// محاولات الدخول الغلط: 5 محاولات ثم إيقاف 5 دقايق لنفس البريد
const fails = new Map();
async function login(email, password, meta = {}) {
  email = String(email || '').trim().toLowerCase();
  const platform = require('./platform');
  const t = (email && await platform.tenantByEmail(email)) || 1;
  const st = await platform.tenantState(t);
  return withTenant(t, () => loginIn(email, password, meta, t, st && !st.ok ? st.msg : null));
}
async function loginIn(email, password, meta, t, blocked) {
  const f = fails.get(email);
  if (f && f.until > Date.now()) bad(`محاولات كتير غلط. جرّب تاني بعد ${Math.ceil((f.until - Date.now()) / 60000)} دقيقة`, 429);
  const u = email && await get('SELECT * FROM users WHERE email=?', [email]);
  if (!u || !checkPw(password, u)) {
    const n = (f && f.until <= Date.now() && f.until ? 0 : f?.n || 0) + 1;
    fails.set(email, { n, until: n >= 5 ? Date.now() + 5 * 60000 : 0 });
    bad('البريد أو كلمة المرور غير صحيحة', 401);
  }
  if (blocked && !(t === 1 && u.role === 'admin')) bad(blocked, 403);
  if (!u.active) bad('الحساب موقوف أو لسه مستني موافقة مدير النظام', 403);
  if (!ROLES[u.role]) bad('دور المستخدم غير معروف', 403);
  fails.delete(email);
  const token = `${t}.${crypto.randomBytes(32).toString('hex')}`;
  await run('INSERT INTO sessions (token,user_id,created_at,ip,ua) VALUES (?,?,?,?,?)',
    [token, u.id, now(), String(meta.ip || '').slice(0, 60), String(meta.ua || '').slice(0, 300)]);
  await run('UPDATE users SET last_login=? WHERE id=?', [now(), u.id]);
  return { token, name: u.name, tenant: t };
}

const me = u => ({
  id: u.id, name: u.name, email: u.email, phone: u.phone || '', job_title: u.job_title || '',
  created_at: u.created_at, last_login: u.last_login, has_avatar: !!u.has_avatar, role: u.role, roleLabel: u.roleLabel, must_change: !!u.must_change,
  rep: u.repScope > 0 ? { id: u.rep_id, name: u.rep_name, type: u.rep_type } : null,
  repRole: ROLES[u.role].rep || null, permissions: [...u.perms],
});

module.exports = { ROLES, PERMS, authenticate, can, has, login, me, checkPw, newSalt, clearCache, bearer };
