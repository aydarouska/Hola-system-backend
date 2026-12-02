// المنصة: الشركات المشتركة، وربط كل بريد بشركته، وإنشاء شركة جديدة بقاعدة بيانات لوحدها
const crypto = require('node:crypto');
const db = require('./db');
const { prun, pget, pall, withTenant, run, get, createTenantDb, hashPw, now, bad } = db;

// ---------- البريد ده تبع أنهي شركة ----------
const norm = e => String(e || '').trim().toLowerCase();
const tenantByEmail = async email => (await pget('SELECT tenant_id FROM platform.logins WHERE email=?', [norm(email)]))?.tenant_id || null;
const emailTaken = async email => !!(await tenantByEmail(email));
const addLogin = (email, t) => prun('INSERT INTO platform.logins (email, tenant_id) VALUES (?,?)', [norm(email), t])
  .catch(e => { if (e.code === '23505') bad('البريد ده مستخدم لحساب تاني'); throw e; });
const changeLogin = (oldEmail, newEmail) => (norm(oldEmail) === norm(newEmail) ? null
  : prun('UPDATE platform.logins SET email=? WHERE email=?', [norm(newEmail), norm(oldEmail)])
    .catch(e => { if (e.code === '23505') bad('البريد ده مستخدم لحساب تاني'); throw e; }));
const removeLogin = email => prun('DELETE FROM platform.logins WHERE email=?', [norm(email)]);

// ---------- حالة الشركة (موقوفة / اشتراك منتهي) ----------
const stateCache = new Map();
const clearTenantCache = () => stateCache.clear();
async function tenantState(t) {
  const hit = stateCache.get(t);
  if (hit && Date.now() - hit.at < 30_000) return hit.v;
  const row = await pget("SELECT id, name, status, plan, expires_at FROM platform.tenants WHERE id=?", [t]);
  let v = null;
  if (row && row.status !== 'failed') {
    const expired = row.expires_at && row.expires_at.slice(0, 10) < now().slice(0, 10);
    v = { id: row.id, name: row.name, plan: row.plan, expires_at: row.expires_at, ok: row.status === 'active' && !expired,
      msg: row.status !== 'active' ? 'حساب شركتك موقوف. تواصل مع إدارة Hola System' : expired ? 'اشتراك شركتك انتهى. تواصل مع إدارة Hola System للتجديد' : '' };
  }
  stateCache.set(t, { v, at: Date.now() });
  return v;
}
const activeTenants = async () => (await pall("SELECT id FROM platform.tenants WHERE status='active' ORDER BY id")).map(r => r.id);
// بيشغّل مهمة (نسخ احتياطي، قيود متكررة) على كل شركة نشطة لوحدها
async function forEachTenant(fn) {
  for (const t of await activeTenants()) {
    try { await withTenant(t, fn); } catch (e) { console.error(`الشركة ${t}:`, e.message); }
  }
}

// ---------- إنشاء شركة جديدة ----------
const CUR = { EG: ['ج.م', 'EGP', 'EGP'], SA: ['ر.س', 'SAR', 'SAR'], QA: ['ر.ق', 'QAR', 'QAR'], AE: ['د.إ', 'AED', 'AED'], KW: ['د.ك', 'KWD', 'KWD'],
  MA: ['د.م.', 'MAD', 'MAD'], DZ: ['د.ج', 'DZD', 'DZD'], JO: ['د.أ', 'JOD', 'JOD'], GB: ['£', '£', 'GBP'], US: ['$', '$', 'USD'] };
const EURO = new Set(['FR', 'DE', 'ES', 'IT', 'NL']);
const LANGS = new Set(['ar', 'en', 'fr', 'de', 'es']);

async function createCompany(b) {
  const { seed } = require('./seed');
  const email = norm(b.email);
  if (await emailTaken(email)) bad('البريد ده مستخدم لحساب تاني');
  const lang = LANGS.has(b.lang) ? b.lang : 'ar';
  const [arSym, latSym, code] = CUR[b.country] || (EURO.has(b.country) ? ['€', '€', 'EUR'] : ['$', '$', 'USD']);
  const t = (await pget(`INSERT INTO platform.tenants (name,status,plan,country,phone,owner_email,industry,company_size,created_at)
    VALUES (?,'provisioning','trial',?,?,?,?,?,?) RETURNING id`, [b.company_name, b.country, b.phone, email, b.industry || null, b.company_size || null, now()])).id;
  try {
    const dbName = await createTenantDb(t);
    await addLogin(email, t);
    await withTenant(t, async () => {
      const salt = crypto.randomBytes(8).toString('hex');
      await run(`INSERT INTO users (name,email,salt,hash,role,active,must_change,created_at,phone,job_title,company_name,country,company_size,industry,terms_at)
        VALUES (?,?,?,?,'admin',1,?,?,?,?,?,?,?,?,?)`,
        [b.name, email, salt, hashPw(String(b.password), salt), b.mustChange ? 1 : 0, now(), b.phone, b.job_title || null, b.company_name, b.country, b.company_size || null, b.industry || null, now()]);
      await seed({ demo: false });
      const set = (k, v) => run('INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value', [k, v]);
      await set('company', b.company_name);
      await set('currency', lang === 'ar' ? arSym : latSym);
      await set('currency_code', code);
      await set('language', lang);
      if (b.phone) await set('phone', b.phone);
    });
    await prun("UPDATE platform.tenants SET status='active', db_name=?, plan=?, expires_at=? WHERE id=?", [dbName, b.plan || 'trial', b.expires_at || null, t]);
    clearTenantCache();
    return t;
  } catch (e) {
    await prun("UPDATE platform.tenants SET status='failed', note=? WHERE id=?", [String(e.message).slice(0, 300), t]).catch(() => {});
    await prun('DELETE FROM platform.logins WHERE tenant_id=?', [t]).catch(() => {});
    throw e;
  }
}

// ---------- لوحة المالك ----------
async function listTenants() {
  return pall(`SELECT t.*, (SELECT COUNT(*) FROM platform.logins l WHERE l.tenant_id=t.id)::int AS users
    FROM platform.tenants t WHERE t.status <> 'failed' ORDER BY t.id DESC`);
}
async function updateTenant(id, b) {
  const cur = await pget('SELECT * FROM platform.tenants WHERE id=?', [id]);
  if (!cur || cur.status === 'failed') bad('الشركة غير موجودة', 404);
  const status = b.status ?? cur.status, plan = b.plan ?? cur.plan;
  if (!['active', 'suspended'].includes(status)) bad('حالة غير صحيحة');
  if (!['trial', 'basic', 'pro', 'enterprise', 'owner'].includes(plan)) bad('خطة غير صحيحة');
  const exp = b.expires_at === undefined ? cur.expires_at : (b.expires_at || null);
  if (exp && !/^\d{4}-\d{2}-\d{2}$/.test(exp)) bad('تاريخ انتهاء غير صحيح');
  await prun('UPDATE platform.tenants SET status=?, plan=?, expires_at=?, note=? WHERE id=?', [status, plan, exp, b.note ?? cur.note, id]);
  clearTenantCache();
  require('./auth').clearCache();
}

// ---------- المالك يدخل شركة، يجيب بياناتها، يحذفها ----------
const genPassword = () => {
  const A = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  return Array.from(crypto.randomBytes(10), x => A[x % A.length]).join('') + '#7';
};
async function getTenant(id) {
  const t = await pget('SELECT * FROM platform.tenants WHERE id=?', [id]);
  if (!t || t.status === 'failed') bad('الشركة غير موجودة', 404);
  return t;
}
// مدير الشركة (صاحب الحساب لو لسه موجود، وإلا أول أدمن نشط)
const companyAdmin = (t, ownerEmail) => withTenant(t, async () =>
  (ownerEmail && await get("SELECT id,name,email FROM users WHERE email=? AND role='admin'", [norm(ownerEmail)]))
  || get("SELECT id,name,email FROM users WHERE role='admin' AND active=1 ORDER BY id LIMIT 1"));

// جلسة دخول بصفة مدير الشركة، من غير كلمة مرور (للمالك بس)
async function enterCompany(id, meta = {}) {
  const t = await getTenant(id);
  if (id === 1) bad('دي شركتك إنت');
  if (t.status !== 'active') bad('الشركة موقوفة. فعّلها الأول وبعدين ادخلها');
  const u = await companyAdmin(id, t.owner_email);
  if (!u) bad('مفيش مدير نشط في الشركة دي');
  const token = `${id}.${crypto.randomBytes(32).toString('hex')}`;
  await withTenant(id, async () => {
    await run('INSERT INTO sessions (token,user_id,created_at,ip,ua) VALUES (?,?,?,?,?)', [token, u.id, now(), String(meta.ip || '').slice(0, 60), 'دخول مالك المنصة']);
    await run('INSERT INTO audit_log (at,user_id,user_name,method,path,status,ip,detail) VALUES (?,?,?,?,?,?,?,?)',
      [now(), u.id, 'مالك المنصة', 'POST', '/platform/enter', 200, meta.ip || '', 'دخول مالك المنصة للشركة']);
  });
  return { token, name: u.name, company: t.name };
}
// بيانات الدخول: البريد بس معروف. كلمة المرور متشفرة، فلو عايزها نولّد جديدة
async function companyAccess(id, newPassword) {
  const t = await getTenant(id);
  const u = await companyAdmin(id, t.owner_email);
  if (!u) bad('مفيش مدير نشط في الشركة دي');
  let password = null;
  if (newPassword && id === 1) bad('دي شركتك إنت. غيّر كلمة مرورك من "تغيير كلمة المرور" في قائمة اسمك');
  if (newPassword) {
    password = genPassword();
    await withTenant(id, async () => {
      const salt = crypto.randomBytes(8).toString('hex');
      await run('UPDATE users SET salt=?, hash=?, must_change=1 WHERE id=?', [salt, hashPw(password, salt), u.id]);
      await run('DELETE FROM sessions WHERE user_id=?', [u.id]);
      await run('INSERT INTO audit_log (at,user_id,user_name,method,path,status,ip,detail) VALUES (?,?,?,?,?,?,?,?)',
        [now(), u.id, 'مالك المنصة', 'POST', '/platform/reset-password', 200, '', 'كلمة مرور جديدة من مالك المنصة']);
    });
    require('./auth').clearCache();
  }
  return { company: t.name, email: u.email, password };
}
// حذف شركة نهائيًا: قاعدة البيانات + بريدها من الدخول + سجلها
async function deleteCompany(id, confirmName, ownerId) {
  const t = await getTenant(id);
  if (String(confirmName || '').trim() !== t.name.trim()) bad('اسم الشركة المكتوب مش مطابق، ما اتحذفتش');
  // شركة المالك فيها حساب المالك وبيانات المنصة، فمش بتتحذف قاعدتها: بتتمسح بياناتها كلها ويفضل حساب المالك بس
  if (id === 1) {
    const file = await withTenant(1, async () => {
      const f = await require('./backup').resetData({ keepMaster: false });
      const others = await db.all('SELECT email FROM users WHERE id<>?', [ownerId]);
      await run('DELETE FROM sessions WHERE user_id<>?', [ownerId]);
      await run('UPDATE audit_log SET user_id=NULL WHERE user_id<>?', [ownerId]).catch(() => {});
      for (const t2 of ['entries', 'invoices', 'expenses', 'vouchers', 'advances', 'payroll_runs', 'quotes', 'recurring', 'attachments', 'cash_closings', 'stock_counts', 'fixed_assets', 'commissions']) {
        await run(`UPDATE ${t2} SET created_by=NULL WHERE created_by<>?`, [ownerId]).catch(() => {});
      }
      await run('DELETE FROM users WHERE id<>?', [ownerId]);
      for (const u of others) await removeLogin(u.email);
      return f;
    });
    require('./auth').clearCache();
    return { wiped: true, backup: file };
  }
  await prun("UPDATE platform.tenants SET status='suspended' WHERE id=?", [id]);
  clearTenantCache();
  await db.dropTenantDb(id);
  await prun('DELETE FROM platform.logins WHERE tenant_id=?', [id]);
  await prun('DELETE FROM platform.tenants WHERE id=?', [id]);
  clearTenantCache();
  require('./auth').clearCache();
}

module.exports = { enterCompany, companyAccess, deleteCompany, tenantByEmail, emailTaken, addLogin, changeLogin, removeLogin, tenantState, clearTenantCache, activeTenants, forEachTenant, createCompany, listTenants, updateTenant };
