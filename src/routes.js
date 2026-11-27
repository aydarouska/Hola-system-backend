// REST API — كل مسار محمي بصلاحية، والمندوب بيشوف شغله هو بس
const express = require('express');
const { run, all, get, tx, hashPw, now, bad } = require('./db');
const acc = require('./accounting');
const rp = require('./reports');
const auth = require('./auth');
const imp = require('./import');
const tr = require('./treasury');
const pay = require('./payroll');
const ret = require('./returns');
const bk = require('./backup');
const ins = require('./insights');
const ops = require('./ops');

const r = express.Router();
const { can, has } = auth;
const str = v => String(v ?? '').trim();
const range = q => ({ from: acc.isDate(q.from) ? q.from : null, to: acc.isDate(q.to) ? q.to : null });
const id = req => { const n = Number(req.params.id); if (!acc.isId(n)) bad('رقم غير صحيح'); return n; };
const scope = req => req.user.repScope; // null = يشوف الكل، رقم = مندوب، -1 = مندوب مش مربوط
const repType = req => auth.ROLES[req.user.role].rep; // 'sales' | 'purchase' | undefined
const contactType = req => ({ sales: 'customer', purchase: 'vendor' })[repType(req)];

// ---------- سجل المراقبة: كل طلب بيعدّل بيانات بيتسجل بعد ما يخلص ----------
const SECRET = new Set(['password', 'current', 'next']);
function auditDetail(req) {
  if (Buffer.isBuffer(req.body)) return JSON.stringify({ ...req.query, size: `${Math.round(req.body.length / 1024)} KB` });
  const b = req.body && typeof req.body === 'object' ? { ...req.body } : {};
  for (const k of Object.keys(b)) if (SECRET.has(k)) b[k] = '***';
  for (const k of ['rows', 'accounts', 'contacts', 'products', 'lines']) if (Array.isArray(b[k]) && b[k].length > 20) b[k] = `${b[k].length} سطر`;
  if (typeof b.data === 'string' && b.data.length > 100) b.data = `ملف ${Math.round(b.data.length * 0.75 / 1024)} KB`;
  return JSON.stringify(b).slice(0, 4000);
}
r.use((req, res, next) => {
  if (req.method === 'GET') return next();
  res.on('finish', () => {
    run('INSERT INTO audit_log (at,user_id,user_name,method,path,status,ip,detail) VALUES (?,?,?,?,?,?,?,?)',
      [now(), req.user?.id || null, req.user?.name || (req.path === '/login' ? String(req.body?.email || '') : null),
        req.method, req.originalUrl.slice(0, 300), res.statusCode, req.ip, auditDetail(req)]).catch(e => console.error('audit:', e.message));
  });
  next();
});

// ---------- الدخول والحساب الشخصي ----------
r.post('/login', async (req, res) => res.json(await auth.login(req.body.email, req.body.password)));
r.use(auth.authenticate);
r.get('/me', (req, res) => res.json(auth.me(req.user)));
r.post('/logout', async (req, res) => {
  await run('DELETE FROM sessions WHERE token=?', [req.token]);
  auth.clearCache();
  res.json({ ok: true });
});
r.put('/me/password', async (req, res) => {
  const u = await get('SELECT * FROM users WHERE id=?', [req.userId]);
  if (!auth.checkPw(req.body.current, u)) bad('كلمة المرور الحالية غير صحيحة');
  const next = String(req.body.next || '');
  if (next.length < 8) bad('كلمة المرور الجديدة لازم تكون 8 حروف على الأقل');
  const salt = auth.newSalt();
  await run('UPDATE users SET salt=?, hash=?, must_change=0 WHERE id=?', [salt, hashPw(next, salt), u.id]);
  await run('DELETE FROM sessions WHERE user_id=? AND token<>?', [u.id, req.token]); // خروج من الأجهزة التانية
  auth.clearCache();
  res.json({ ok: true });
});

// ---------- المستخدمون (مدير النظام فقط) ----------
r.get('/users', can('users'), async (req, res) => res.json(await all(`SELECT u.id, u.name, u.email, u.role, u.rep_id, u.active,
    u.created_at, r.name AS rep, (SELECT MAX(created_at) FROM sessions WHERE user_id=u.id) AS last_login
  FROM users u LEFT JOIN reps r ON r.id=u.rep_id ORDER BY u.active DESC, u.id`)));

async function userBody(b, existingId = null) {
  const name = str(b.name), email = str(b.email).toLowerCase(), role = b.role;
  if (!name) bad('اكتب اسم المستخدم');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) bad('اكتب بريد إلكتروني صحيح');
  if (!auth.ROLES[role]) bad('اختار الدور');
  const dup = await get('SELECT id FROM users WHERE email=? AND id<>?', [email, existingId || 0]);
  if (dup) bad('البريد ده مستخدم لحساب تاني');
  let repId = null;
  const needRep = auth.ROLES[role].rep;
  if (needRep) {
    repId = Number(b.rep_id);
    const rep = acc.isId(repId) && await get('SELECT * FROM reps WHERE id=?', [repId]);
    if (!rep || rep.type !== needRep) bad(`اختار ${needRep === 'sales' ? 'مندوب مبيعات' : 'مندوب مشتريات'} يتربط بالحساب ده`);
  }
  return { name, email, role, repId, active: b.active === false ? 0 : 1 };
}
const checkPassword = pw => { if (String(pw || '').length < 8) bad('كلمة المرور لازم تكون 8 حروف على الأقل'); };

r.post('/users', can('users'), async (req, res) => {
  const u = await userBody(req.body);
  checkPassword(req.body.password);
  const salt = auth.newSalt();
  await run('INSERT INTO users (name,email,salt,hash,role,rep_id,active,must_change,created_at) VALUES (?,?,?,?,?,?,?,1,?)',
    [u.name, u.email, salt, hashPw(String(req.body.password), salt), u.role, u.repId, u.active, now()]);
  res.status(201).json({ ok: true });
});
r.put('/users/:id', can('users'), async (req, res) => {
  const uid = id(req);
  await tx(async () => {
    const cur = await get('SELECT * FROM users WHERE id=? FOR UPDATE', [uid]);
    if (!cur) bad('المستخدم غير موجود', 404);
    const u = await userBody(req.body, uid);
    if (uid === req.userId && (u.role !== 'admin' || !u.active)) bad('مينفعش توقف حسابك أو تشيل منه صلاحية المدير');
    await run('UPDATE users SET name=?, email=?, role=?, rep_id=?, active=? WHERE id=?', [u.name, u.email, u.role, u.repId, u.active, uid]);
    const { n } = await get("SELECT COUNT(*) AS n FROM users WHERE role='admin' AND active=1");
    if (!n) bad('لازم يفضل مدير نظام واحد نشط على الأقل');
    if (req.body.password) {
      checkPassword(req.body.password);
      const salt = auth.newSalt();
      await run('UPDATE users SET salt=?, hash=?, must_change=1 WHERE id=?', [salt, hashPw(String(req.body.password), salt), uid]);
    }
    // أي تغيير في الدور أو الإيقاف أو كلمة المرور بيخرج المستخدم من جلساته المفتوحة
    if (req.body.password || !u.active || u.role !== cur.role || u.repId !== cur.rep_id)
      await run('DELETE FROM sessions WHERE user_id=? AND token<>?', [uid, req.token]);
  });
  auth.clearCache();
  res.json({ ok: true });
});

// ---------- الإعدادات ----------
const getSettings = async () => Object.fromEntries((await all('SELECT key,value FROM settings')).map(s => [s.key, s.value]));
r.get('/settings', async (req, res) => res.json(await getSettings()));
r.put('/settings', can('settings'), async (req, res) => {
  const company = str(req.body.company), currency = str(req.body.currency);
  if (!company || !currency) bad('اكتب اسم الشركة والعملة');
  if ((req.body.vat_enabled === true || req.body.vat_enabled === '1') && !/^\d{10,20}$/.test(str(req.body.tax_no))) bad('عشان تفعّل الضريبة لازم تكتب الرقم الضريبي للشركة (أرقام بس)');
  const up = 'INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT (key) DO UPDATE SET value=excluded.value';
  const maps = req.body.maps && typeof req.body.maps === 'object' ? req.body.maps : {};
  for (const [role, accId] of Object.entries(maps)) {
    if (!acc.ACC_ROLES[role]) bad('دور حساب غير معروف');
    if (accId === null || accId === '') { await run('DELETE FROM settings WHERE key=?', ['map_' + role]); continue; }
    const a = acc.isId(Number(accId)) && await get('SELECT type FROM accounts WHERE id=?', [Number(accId)]);
    if (!a) bad('حساب غير موجود في ربط الحسابات');
    if (a.type !== acc.ACC_ROLES[role][2]) bad(`حساب "${acc.ACC_ROLES[role][1]}" لازم يكون من نوع ${{ asset: 'الأصول', liability: 'الالتزامات', equity: 'حقوق الملكية', revenue: 'الإيرادات', expense: 'المصروفات' }[acc.ACC_ROLES[role][2]]}`);
  }
  await tx(async () => {
    await run(up, ['company', company]); await run(up, ['currency', currency]);
    for (const k of ['address', 'phone', 'tax_no']) if (req.body[k] !== undefined) await run(up, [k, str(req.body[k])]);
    if (req.body.language !== undefined) {
      if (!['ar', 'en', 'fr', 'de', 'es'].includes(str(req.body.language))) bad('لغة غير مدعومة');
      await run(up, ['language', str(req.body.language)]);
    }
    if (req.body.currency_code !== undefined) {
      if (!['EGP', 'SAR', 'QAR', 'AED', 'KWD', 'MAD', 'DZD', 'JOD', 'USD', 'EUR', 'GBP'].includes(str(req.body.currency_code))) bad('عملة غير مدعومة');
      await run(up, ['currency_code', str(req.body.currency_code)]);
    }
    for (const k of ['phone_cc', 'work_start', 'work_end', 'approve_discount_pct', 'approve_payment_amount', 'approve_expense_amount', 'approve_below_cost']) {
      if (req.body[k] === undefined) continue;
      const v = str(req.body[k]);
      if (v && !/^\d+(\.\d+)?$/.test(v)) bad('قيمة غير صحيحة في الإعدادات');
      await run(up, [k, v]);
    }
    if (req.body.vat_enabled !== undefined) await run(up, ['vat_enabled', req.body.vat_enabled === true || req.body.vat_enabled === '1' ? '1' : '0']);
    if (req.body.vat_rate !== undefined) {
      const rate = Number(req.body.vat_rate);
      if (!Number.isFinite(rate) || rate < 0 || rate >= 100) bad('نسبة الضريبة غير صحيحة');
      await run(up, ['vat_rate', String(rate)]);
    }
    if (req.body.lock_date !== undefined) {
      const ld = str(req.body.lock_date);
      if (ld && !acc.isDate(ld)) bad('تاريخ قفل الفترة غير صحيح');
      if (ld) await run(up, ['lock_date', ld]); else await run("DELETE FROM settings WHERE key='lock_date'");
    }
    for (const [role, accId] of Object.entries(maps)) if (accId !== null && accId !== '') await run(up, ['map_' + role, String(Number(accId))]);
  });
  res.json(await getSettings());
});

// ---------- لوحة التحكم والتقارير ----------
r.get('/dashboard', can('dashboard'), async (req, res) => {
  const [d, reps] = await Promise.all([acc.dashboard(), rp.repList()]);
  res.json({ ...d, reps: has(req, 'reps.view') ? reps.filter(x => x.active) : [] });
});
r.get('/reports', can('reports'), async (req, res) => {
  const q = range(req.query);
  const [base, cashflow, equity, agedSale, agedPurchase, vat] = await Promise.all([
    acc.reports(q), rp.cashflow(q), rp.equity(q), rp.aged('sale', q.to), rp.aged('purchase', q.to), ret.vatReport(q)]);
  const [profit, ratios] = await Promise.all([ins.profitability(q), ins.ratios(q, base)]);
  res.json({ ...base, cashflow, equity, agedSale, agedPurchase, vat, profit, ratios });
});

// ---------- الحسابات ----------
// اللي معندوش صلاحية الحسابات بياخد حسابات النقدية بس (لاختيار وسيلة التحصيل) من غير أرصدة
r.get('/accounts', async (req, res) => {
  const list = await acc.balances();
  if (has(req, 'accounts.view') || has(req, 'expenses.manage')) return res.json(list);
  if (!has(req, 'invoices.pay')) bad('مش مسموح لك بالعملية دي', 403);
  res.json(list.filter(a => a.is_cash).map(({ id: aid, code, name, type, is_cash }) => ({ id: aid, code, name, type, is_cash })));
});
r.post('/accounts', can('accounts.manage'), async (req, res) => {
  const code = str(req.body.code), name = str(req.body.name), type = req.body.type;
  if (!/^[0-9A-Za-z.\-_]{1,20}$/.test(code)) bad('كود الحساب غير صحيح (أرقام أو حروف إنجليزي)');
  if (!name) bad('اكتب اسم الحساب');
  if (!['asset', 'liability', 'equity', 'revenue', 'expense'].includes(type)) bad('اختار نوع الحساب');
  if (await get('SELECT 1 AS x FROM accounts WHERE code=?', [code])) bad('كود الحساب مستخدم قبل كده');
  const cf = type === 'equity' ? 'financing' : ['investing', 'financing'].includes(req.body.cf) ? req.body.cf : 'operating';
  let parentId = null;
  if (req.body.parent_id) {
    const p = await get('SELECT * FROM accounts WHERE id=?', [Number(req.body.parent_id)]);
    if (!p) bad('الحساب الأب غير موجود');
    if (p.type !== type) bad('الحساب الفرعي لازم يكون من نفس نوع الحساب الأب');
    if (await get('SELECT 1 AS x FROM lines WHERE account_id=? LIMIT 1', [p.id])) bad(`"${p.name}" عليه قيود ومينفعش يبقى حساب رئيسي`);
    parentId = p.id;
  }
  await run('INSERT INTO accounts (code,name,type,is_cash,cf,parent_id) VALUES (?,?,?,?,?,?)', [code, name, type, type === 'asset' && req.body.is_cash ? 1 : 0, cf, parentId]);
  res.status(201).json({ ok: true });
});
r.get('/accounts/:id/ledger', can('accounts.view'), async (req, res) => res.json(await acc.ledger(id(req), range(req.query))));

// ---------- القيود ----------
r.get('/entries', can('entries.view'), async (req, res) => res.json(await acc.listEntries()));
r.get('/entries/:id', can('entries.view'), async (req, res) => res.json(await acc.getEntry(id(req))));
r.post('/entries', can('entries.manage'), async (req, res) => res.status(201).json({ id: await acc.createEntry(req.body, req.userId) }));
r.post('/entries/:id/post', can('entries.manage'), async (req, res) => { await acc.postEntry(id(req)); res.json({ ok: true }); });
r.post('/entries/:id/reverse', can('entries.manage'), async (req, res) => res.json({ id: await acc.reverseEntry(id(req), req.userId) }));
r.delete('/entries/:id', can('entries.manage'), async (req, res) => { await acc.deleteDraft(id(req)); res.json({ ok: true }); });

// ---------- العملاء والموردون ----------
// المندوب بيشوف نوعه بس (عملاء أو موردين)، والرصيد محسوب من فواتيره هو
r.get('/contacts', can('contacts.view'), async (req, res) => res.json(await all(`SELECT c.*,
    COALESCE((SELECT SUM(total-paid) FROM invoices WHERE contact_id=c.id AND ($1::int IS NULL OR rep_id=$1)),0) AS balance,
    (SELECT COUNT(*) FROM invoices WHERE contact_id=c.id AND ($1::int IS NULL OR rep_id=$1)) AS invoices
  FROM contacts c WHERE ($2::text IS NULL OR c.type=$2) ORDER BY c.id DESC`, [scope(req), contactType(req) || null])));
const contactBody = (req) => {
  const b = req.body, name = str(b.name);
  if (!name) bad('اكتب الاسم');
  if (!['customer', 'vendor'].includes(b.type)) bad('اختار النوع');
  if (contactType(req) && b.type !== contactType(req)) bad(`تقدر تضيف ${contactType(req) === 'customer' ? 'عملاء' : 'موردين'} بس`);
  const vat = str(b.vat_no);
  if (vat && !/^\d{10,20}$/.test(vat)) bad('الرقم الضريبي أرقام بس');
  const terms = b.payment_terms === undefined || b.payment_terms === '' ? 0 : Number(b.payment_terms);
  if (!Number.isInteger(terms) || terms < 0 || terms > 3650) bad('مدة السداد بالأيام غير صحيحة');
  return [name, b.type, str(b.phone), vat || null, terms];
};
r.post('/contacts', can('contacts.manage'), async (req, res) => {
  await run('INSERT INTO contacts (name,type,phone,vat_no,payment_terms) VALUES (?,?,?,?,?)', contactBody(req));
  res.status(201).json({ ok: true });
});
r.put('/contacts/:id', can('contacts.manage'), async (req, res) => {
  const [name, type, phone, vatNo, terms] = contactBody(req), cid = id(req);
  const c = await get('SELECT * FROM contacts WHERE id=?', [cid]);
  if (!c || (contactType(req) && c.type !== contactType(req))) bad('الجهة غير موجودة', 404);
  if (c.type !== type && await get('SELECT 1 AS x FROM invoices WHERE contact_id=? LIMIT 1', [cid])) bad('مينفعش تغيّر النوع بعد ما اتعمل له فواتير');
  await run('UPDATE contacts SET name=?, type=?, phone=?, vat_no=?, payment_terms=? WHERE id=?', [name, type, phone, vatNo, terms, cid]);
  res.json({ ok: true });
});
r.get('/contacts/:id/statement', can('contacts.view'), async (req, res) => {
  const data = await rp.contactStatement(id(req), range(req.query), scope(req));
  if (contactType(req) && data.contact.type !== contactType(req)) bad('الجهة غير موجودة', 404);
  res.json(data);
});

// ---------- المندوبون ----------
const repBody = b => {
  const name = str(b.name), limit = b.credit_limit ?? 0;
  if (!name) bad('اكتب اسم المندوب');
  if (!['sales', 'purchase'].includes(b.type)) bad('اختار نوع المندوب');
  if (!acc.isAmount(limit)) bad('حد المديونية غير صحيح');
  return [name, b.type, str(b.phone), limit, b.active === false ? 0 : 1];
};
// المندوب بياخد نفسه بس (عشان يشوف حده والمتاح له)
r.get('/reps', async (req, res) => {
  const list = await rp.repList();
  if (has(req, 'reps.view')) return res.json(list);
  if (scope(req) === null) bad('مش مسموح لك بالعملية دي', 403);
  res.json(list.filter(x => x.id === scope(req)));
});
r.post('/reps', can('reps.manage'), async (req, res) => {
  await run('INSERT INTO reps (name,type,phone,credit_limit,active) VALUES (?,?,?,?,?)', repBody(req.body));
  res.status(201).json({ ok: true });
});
r.put('/reps/:id', can('reps.manage'), async (req, res) => {
  const body = repBody(req.body), rid = id(req);
  const cur = await get('SELECT * FROM reps WHERE id=?', [rid]);
  if (!cur) bad('المندوب غير موجود', 404);
  if (cur.type !== body[1] && await get('SELECT 1 AS x FROM invoices WHERE rep_id=? LIMIT 1', [rid])) bad('مينفعش تغيّر نوع المندوب بعد ما اتعمل له فواتير');
  if (cur.type !== body[1] && await get('SELECT 1 AS x FROM users WHERE rep_id=? LIMIT 1', [rid])) bad('المندوب ده مربوط بحساب مستخدم. غيّر دور المستخدم الأول');
  await run('UPDATE reps SET name=?, type=?, phone=?, credit_limit=?, active=? WHERE id=?', [...body, rid]);
  auth.clearCache();
  res.json({ ok: true });
});
r.get('/reps/:id/report', async (req, res) => {
  const rid = id(req);
  if (!has(req, 'reps.view') && scope(req) !== rid) bad('مش مسموح لك بالعملية دي', 403);
  res.json(await rp.repReport(rid));
});

// ---------- المنتجات والمخزون ----------
// مندوب المبيعات ميشوفش سعر التكلفة
r.get('/products', can('inventory.view'), async (req, res) => {
  const [products, moves] = await Promise.all([
    all('SELECT * FROM products ORDER BY name'),
    all('SELECT m.id,m.date,m.qty,m.ref,p.name FROM stock_moves m JOIN products p ON p.id=m.product_id ORDER BY m.id DESC LIMIT 100'),
  ]);
  const hideCost = repType(req) === 'sales';
  res.json({ products: hideCost ? products.map(({ cost, ...p }) => p) : products, moves });
});
r.post('/products', can('inventory.manage'), async (req, res) => {
  const sku = str(req.body.sku), name = str(req.body.name), { cost, price } = req.body;
  if (!sku || !name) bad('اكتب الكود واسم الصنف');
  if (!acc.isAmount(cost) || !acc.isAmount(price)) bad('التكلفة أو السعر غير صحيح');
  if (await get('SELECT 1 AS x FROM products WHERE sku=?', [sku])) bad('كود الصنف مستخدم قبل كده');
  const minQty = Number(req.body.min_qty || 0);
  if (!Number.isInteger(minQty) || minQty < 0) bad('حد إعادة الطلب غير صحيح');
  await run('INSERT INTO products (sku,name,cost,price,min_qty) VALUES (?,?,?,?,?)', [sku, name, cost, price, minQty]);
  res.status(201).json({ ok: true });
});
r.put('/products/:id', can('inventory.manage'), async (req, res) => {
  const name = str(req.body.name), { price } = req.body;
  if (!name || !acc.isAmount(price)) bad('اكتب اسم وسعر صحيح');
  const minQty = Number(req.body.min_qty || 0);
  if (!Number.isInteger(minQty) || minQty < 0) bad('حد إعادة الطلب غير صحيح');
  if (!(await run('UPDATE products SET name=?, price=?, min_qty=? WHERE id=?', [name, price, minQty, id(req)])).rowCount) bad('الصنف غير موجود', 404);
  res.json({ ok: true });
});

// ---------- الفواتير ----------
const kindPerm = (kind, action) => `${kind === 'purchase' ? 'purchases' : 'sales'}.${action}`;
async function scopedInvoice(req) {
  const inv = await get('SELECT id, kind, rep_id FROM invoices WHERE id=?', [id(req)]);
  if (!inv || !has(req, kindPerm(inv.kind, 'view')) || (scope(req) !== null && inv.rep_id !== scope(req))) bad('الفاتورة غير موجودة', 404);
  return inv;
}
r.get('/invoices', async (req, res) => {
  const kind = req.query.kind === 'purchase' ? 'purchase' : 'sale';
  if (!has(req, kindPerm(kind, 'view'))) bad('مش مسموح لك بالعملية دي', 403);
  res.json(await all(`SELECT i.*, c.name AS contact, rp.name AS rep FROM invoices i
    JOIN contacts c ON c.id=i.contact_id LEFT JOIN reps rp ON rp.id=i.rep_id
    WHERE i.kind=$1 AND ($2::int IS NULL OR i.rep_id=$2) ORDER BY i.id DESC`, [kind, scope(req)]));
});
r.get('/invoices/:id', async (req, res) => { await scopedInvoice(req); res.json(await acc.getInvoice(id(req))); });
r.post('/invoices', async (req, res) => {
  if (!has(req, kindPerm(req.body.kind, 'create'))) bad('مش مسموح لك بالعملية دي', 403);
  res.status(201).json({ id: await acc.createInvoice(req.body, req.userId, scope(req), { bypass: has(req, 'approve') }) });
});
r.post('/invoices/:id/pay', can('invoices.pay'), async (req, res) => {
  await scopedInvoice(req);
  await acc.payInvoice(id(req), req.body, req.userId);
  res.json({ ok: true });
});

r.post('/invoices/:id/return', can('returns'), async (req, res) => {
  await scopedInvoice(req);
  res.status(201).json(await ret.createReturn(id(req), req.body, req.userId));
});

// ---------- المصروفات ----------
r.get('/expenses', can('expenses.view'), async (req, res) => res.json(await all(`SELECT x.*, a.name AS account, p.name AS pay_account,
    u.name AS created_by_name FROM expenses x JOIN accounts a ON a.id=x.account_id JOIN accounts p ON p.id=x.pay_account_id
  LEFT JOIN users u ON u.id=x.created_by ORDER BY x.date DESC, x.id DESC`)));
r.post('/expenses', can('expenses.manage'), async (req, res) => res.status(201).json({ id: await acc.createExpense(req.body, req.userId, { bypass: has(req, 'approve') }) }));

// ---------- الاستيراد من برنامج قديم ----------
r.post('/import/accounts', can('import'), async (req, res) => res.json(await imp.importAccounts(req.body)));
r.post('/import/entries', can('import'), async (req, res) => res.json(await imp.importEntries(req.body, req.userId)));
r.post('/import/opening', can('import'), async (req, res) => res.json(await imp.importOpening(req.body, req.userId)));

// ---------- الخزينة والبنوك ----------
r.get('/treasury', can('treasury.view'), async (req, res) => {
  const cashId = Number(req.query.account) || null;
  const [accounts, vouchers] = await Promise.all([tr.listCash(), tr.listVouchers(cashId)]);
  res.json({ accounts, vouchers });
});
r.get('/treasury/:id/ledger', can('treasury.view'), async (req, res) => {
  if (!(await get('SELECT 1 AS x FROM accounts WHERE id=? AND is_cash=1', [id(req)]))) bad('الخزنة غير موجودة', 404);
  res.json(await acc.ledger(id(req), range(req.query)));
});
r.post('/treasury/accounts', can('treasury.manage'), async (req, res) => { await tr.addCashAccount(req.body); res.status(201).json({ ok: true }); });
r.get('/vouchers/:id', can('treasury.view'), async (req, res) => res.json(await tr.getVoucher(id(req))));
r.post('/vouchers', can('treasury.manage'), async (req, res) => res.status(201).json({ id: await tr.createVoucher(req.body, req.userId, { bypass: has(req, 'approve') }) }));

// ---------- المرتبات ----------
r.get('/employees', can('payroll.view'), async (req, res) => res.json(await pay.listEmployees()));
r.post('/employees', can('payroll.manage'), async (req, res) => res.status(201).json({ id: await pay.addEmployee(req.body) }));
r.put('/employees/:id', can('payroll.manage'), async (req, res) => { await pay.updateEmployee(id(req), req.body); res.json({ ok: true }); });
r.get('/advances', can('payroll.view'), async (req, res) => res.json(await pay.listAdvances()));
r.post('/advances', can('payroll.manage'), async (req, res) => res.status(201).json({ id: await pay.addAdvance(req.body, req.userId) }));
r.get('/payroll', can('payroll.view'), async (req, res) => res.json(await pay.listRuns()));
r.post('/payroll', can('payroll.manage'), async (req, res) => res.status(201).json({ id: await pay.createRun(req.body, req.userId) }));
r.get('/payroll/:id', can('payroll.view'), async (req, res) => res.json(await pay.getRun(id(req))));
r.put('/payroll/:id/lines/:line', can('payroll.manage'), async (req, res) => {
  const line = Number(req.params.line);
  if (!acc.isId(line)) bad('رقم غير صحيح');
  await pay.updateLine(id(req), line, req.body); res.json({ ok: true });
});
r.post('/payroll/:id/post', can('payroll.manage'), async (req, res) => { await pay.postRun(id(req), req.userId); res.json({ ok: true }); });
r.post('/payroll/:id/pay', can('payroll.manage'), async (req, res) => { await pay.payRun(id(req), req.body, req.userId); res.json({ ok: true }); });
r.delete('/payroll/:id', can('payroll.manage'), async (req, res) => { await pay.deleteRun(id(req)); res.json({ ok: true }); });

// ---------- النسخ الاحتياطي وتصفير البرنامج (المدير فقط) ----------
r.get('/backup', can('backup'), async (req, res) => res.json({ dir: bk.DIR, uploads: ops.UPLOADS, list: bk.listBackups() }));
r.post('/backup', can('backup'), async (req, res) => res.json({ file: await bk.saveToDisk('manual') }));
r.get('/backup/download', can('backup'), async (req, res) => {
  res.setHeader('Content-Disposition', `attachment; filename="hola-backup-${now().slice(0, 10)}.json"`);
  res.json(await bk.dump());
});
r.post('/admin/reset', can('backup'), async (req, res) => {
  if (str(req.body.confirm) !== 'مسح') bad('اكتب كلمة "مسح" للتأكيد');
  const file = await bk.resetData({ keepMaster: req.body.keep_master !== false });
  res.json({ ok: true, backup: file });
});

// ---------- متابعة التحصيل، التنبيهات، والاعتمادات ----------
r.get('/collections', async (req, res) => {
  const kind = req.query.kind === 'purchase' ? 'purchase' : 'sale';
  if (!has(req, kindPerm(kind, 'view'))) bad('مش مسموح لك بالعملية دي', 403);
  res.json(await ins.collections(kind, scope(req)));
});
r.get('/alerts', can('audit'), async (req, res) => res.json(await ins.alerts()));
r.get('/approvals', async (req, res) => res.json(await ins.listApprovals(has(req, 'approve') ? null : req.userId)));
r.post('/approvals', async (req, res) => res.status(201).json({ id: await ins.requestApproval(req.body, req) }));
r.post('/approvals/:id/approve', can('approve'), async (req, res) => res.json(await ins.decide(id(req), true, req.body.note, req.userId)));
r.post('/approvals/:id/reject', can('approve'), async (req, res) => res.json(await ins.decide(id(req), false, req.body.note, req.userId)));

// ---------- عروض الأسعار ----------
r.get('/quotes', can('sales.view'), async (req, res) => res.json(await ops.listQuotes()));
r.get('/quotes/:id', can('sales.view'), async (req, res) => res.json(await ops.getQuote(id(req))));
r.post('/quotes', can('sales.create'), async (req, res) => res.status(201).json({ id: await ops.createQuote(req.body, req.userId) }));
r.put('/quotes/:id/status', can('sales.create'), async (req, res) => { await ops.setQuoteStatus(id(req), req.body.status); res.json({ ok: true }); });
r.post('/quotes/:id/convert', can('sales.create'), async (req, res) => res.status(201).json({ id: await ops.convertQuote(id(req), req.body, req) }));

// ---------- القيود المتكررة ----------
r.get('/recurring', can('entries.view'), async (req, res) => res.json(await ops.listRecurring()));
r.post('/recurring', can('entries.manage'), async (req, res) => res.status(201).json({ id: await ops.saveRecurring(req.body, req.userId) }));
r.put('/recurring/:id', can('entries.manage'), async (req, res) => res.json({ id: await ops.saveRecurring(req.body, req.userId, id(req)) }));
r.post('/recurring/run', can('entries.manage'), async (req, res) => res.json({ created: await ops.runRecurring() }));

// ---------- المرفقات ----------
r.get('/attachments', async (req, res) => {
  ops.attachPerm(req, str(req.query.ref_type));
  res.json(await ops.listAttachments(str(req.query.ref_type), Number(req.query.ref_id) || 0));
});
// الملف بيتبعت خام في جسم الطلب، والبيانات في الرابط: /attachments?ref_type=invoice&ref_id=5&name=ملف.pdf
r.post('/attachments', require('express').raw({ type: () => true, limit: `${ops.MAX_MB}mb` }), async (req, res) => {
  ops.attachPerm(req, str(req.query.ref_type));
  res.status(201).json({ id: await ops.addAttachment(req.query, req.body, req.userId) });
});
r.get('/attachments/:id/file', async (req, res) => {
  const a = await ops.getAttachment(id(req));
  ops.attachPerm(req, a.ref_type);
  res.setHeader('Content-Type', a.mime);
  res.setHeader('Content-Disposition', `${/^image\/|pdf$/.test(a.mime) ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(a.name)}`);
  if (a.file) res.sendFile(a.file); else res.send(a.data);
});

// ---------- قفل الخزنة اليومي والجرد ----------
r.get('/cash-closings', can('treasury.view'), async (req, res) => res.json(await ops.listClosings()));
r.post('/cash-closings', can('treasury.manage'), async (req, res) => res.status(201).json({ id: await ops.closeCash(req.body, req.userId) }));
r.get('/stock-counts', can('inventory.view'), async (req, res) => res.json(await ops.listCounts()));
r.get('/stock-counts/:id', can('inventory.view'), async (req, res) => res.json(await ops.getCount(id(req))));
r.post('/stock-counts', can('inventory.manage'), async (req, res) => res.status(201).json({ id: await ops.createCount(req.body, req.userId) }));
r.put('/stock-counts/:id', can('inventory.manage'), async (req, res) => { await ops.saveCountLines(id(req), req.body.lines, !!req.body.submit); res.json({ ok: true }); });
r.post('/stock-counts/:id/approve', can('approve'), async (req, res) => { await ops.decideCount(id(req), true, req.body.note, req.userId); res.json({ ok: true }); });
r.post('/stock-counts/:id/reject', can('approve'), async (req, res) => { await ops.decideCount(id(req), false, req.body.note, req.userId); res.json({ ok: true }); });

// ---------- توقع السيولة والبحث السريع ----------
r.get('/forecast', can('reports'), async (req, res) => res.json(await ops.forecast()));
r.get('/search', async (req, res) => res.json(await ops.search(req.query.q, req)));

// ---------- سجل المراقبة ----------
r.get('/audit', can('audit'), async (req, res) => {
  const q = str(req.query.q);
  res.json(await all(`SELECT * FROM audit_log WHERE ($1 = '' OR user_name ILIKE '%'||$1||'%' OR path ILIKE '%'||$1||'%' OR detail ILIKE '%'||$1||'%')
    ORDER BY id DESC LIMIT 500`, [q]));
});

module.exports = r;
