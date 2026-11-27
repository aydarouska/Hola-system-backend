// النقل من برنامج قديم: استيراد شجرة الحسابات، القيود، والأرصدة الافتتاحية.
// كل استيراد بيتراجع بالكامل لو فيه خطأ واحد، وفيه وضع "معاينة" بيرجع الأخطاء من غير ما يحفظ حاجة.
const { run, all, get, tx, now, bad } = require('./db');
const { roleIds, isId, nextNumber, checkLock } = require('./accounting');

const TYPES = {
  asset: 'asset', 'أصول': 'asset', 'أصل': 'asset', 'اصول': 'asset', 'اصل': 'asset',
  liability: 'liability', 'التزامات': 'liability', 'خصوم': 'liability', 'التزام': 'liability', 'خصم': 'liability',
  equity: 'equity', 'حقوق ملكية': 'equity', 'حقوق الملكية': 'equity', 'ملكية': 'equity',
  revenue: 'revenue', income: 'revenue', 'إيرادات': 'revenue', 'ايرادات': 'revenue', 'إيراد': 'revenue', 'ايراد': 'revenue',
  expense: 'expense', 'مصروفات': 'expense', 'مصروف': 'expense', 'تكاليف': 'expense', 'تكلفة': 'expense',
};
const str = v => String(v ?? '').trim();
const yes = v => ['1', 'نعم', 'yes', 'true', 'y', 'ايوه', 'أيوه', '✓'].includes(str(v).toLowerCase());

// "1,234.50" أو 1234.5 أو "(100)" ← قروش. بيرجع null لو القيمة مش رقم
function cents(v) {
  if (v === null || v === undefined || str(v) === '') return 0;
  let s = str(v).replace(/[,\s٬]/g, '').replace(/[٠-٩]/g, d => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace('٫', '.');
  let neg = false;
  if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
  if (!/^-?\d+(\.\d+)?$/.test(s)) return null;
  const n = Math.round(parseFloat(s) * 100);
  return Number.isSafeInteger(n) ? (neg ? -n : n) : null;
}
// يقبل 2025-01-31 و 2025/1/31 و 31/1/2025 و 31-01-2025
function date(v) {
  const s = str(v);
  let m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  let y, mo, d;
  if (m) [, y, mo, d] = m; else if ((m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/))) [, d, mo, y] = m; else return null;
  const iso = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  const t = new Date(iso + 'T00:00:00Z');
  return !isNaN(t) && t.toISOString().slice(0, 10) === iso ? iso : null;
}

class Errors {
  constructor() { this.list = []; }
  add(row, msg) { if (this.list.length < 200) this.list.push({ row, msg }); }
  get any() { return this.list.length > 0; }
}
const result = (errors, summary, dryRun) => ({ ok: !errors.any, dryRun: !!dryRun, errors: errors.list, summary });

// ---------- شجرة الحسابات ----------
// الأعمدة: code, name, type, parent, is_cash. الحساب الموجود بنفس الكود بيتحدث اسمه وأبوه.
async function importAccounts({ rows, dryRun }) {
  if (!Array.isArray(rows) || !rows.length) bad('الملف فاضي');
  if (rows.length > 20000) bad('الملف أكبر من 20,000 حساب');
  const errors = new Errors();
  const existing = new Map((await all('SELECT id, code, type FROM accounts')).map(a => [a.code, a]));
  const used = new Set((await all('SELECT DISTINCT account_id FROM lines')).map(r => r.account_id));
  const seen = new Map();
  rows.forEach((r, i) => {
    const n = i + 2, code = str(r.code), name = str(r.name), type = TYPES[str(r.type).toLowerCase()];
    if (!code) return errors.add(n, 'كود الحساب فاضي');
    if (!/^[0-9A-Za-z.\-_]{1,20}$/.test(code)) return errors.add(n, `الكود "${code}" فيه رموز غير مسموحة`);
    if (seen.has(code)) return errors.add(n, `الكود ${code} متكرر في الملف (السطر ${seen.get(code).n})`);
    if (!name) return errors.add(n, 'اسم الحساب فاضي');
    if (!type) return errors.add(n, `النوع "${str(r.type)}" غير معروف. اكتب: أصول، التزامات، حقوق ملكية، إيرادات، مصروفات`);
    const old = existing.get(code);
    if (old && old.type !== type && used.has(old.id)) return errors.add(n, `الحساب ${code} عليه قيود ومينفعش يتغير نوعه`);
    seen.set(code, { n, code, name, type, parent: str(r.parent), cash: type === 'asset' && yes(r.is_cash) });
  });
  // الأب لازم يكون في الملف أو في الشجرة الحالية، ومن غير دوائر
  const parentOf = code => seen.get(code)?.parent || null;
  for (const a of seen.values()) {
    if (!a.parent) continue;
    if (a.parent === a.code) { errors.add(a.n, 'الحساب مينفعش يكون أب لنفسه'); continue; }
    if (!seen.has(a.parent) && !existing.has(a.parent)) { errors.add(a.n, `الحساب الأب ${a.parent} مش موجود`); continue; }
    const visited = new Set([a.code]);
    for (let p = a.parent; p; p = parentOf(p)) {
      if (visited.has(p)) { errors.add(a.n, `فيه دائرة في الشجرة عند الحساب ${a.code}`); break; }
      visited.add(p);
    }
  }
  // الأب ميبقاش عليه قيود (القيود بتتسجل على الحسابات الفرعية بس)
  const parents = new Set([...seen.values()].map(a => a.parent).filter(Boolean));
  for (const p of parents) {
    const ex = existing.get(p);
    if (ex && used.has(ex.id)) errors.add(seen.get(p)?.n || 0, `الحساب ${p} عليه قيود ومينفعش يبقى حساب رئيسي`);
  }
  const summary = { total: seen.size, created: [...seen.keys()].filter(c => !existing.has(c)).length, updated: [...seen.keys()].filter(c => existing.has(c)).length };
  if (errors.any || dryRun) return result(errors, summary, dryRun);

  await tx(async () => {
    const list = [...seen.values()];
    await run(`INSERT INTO accounts (code,name,type,is_cash,cf) SELECT c, n, t, k, CASE WHEN t='equity' THEN 'financing' ELSE 'operating' END
      FROM unnest(?::text[], ?::text[], ?::text[], ?::int[]) AS x(c, n, t, k)
      ON CONFLICT (code) DO UPDATE SET name=excluded.name, type=excluded.type, is_cash=excluded.is_cash`,
      [list.map(a => a.code), list.map(a => a.name), list.map(a => a.type), list.map(a => (a.cash ? 1 : 0))]);
    await run(`UPDATE accounts a SET parent_id=p.id FROM unnest(?::text[], ?::text[]) AS x(c, pc)
      LEFT JOIN accounts p ON p.code=x.pc WHERE a.code=x.c`, [list.map(a => a.code), list.map(a => a.parent || null)]);
  });
  return result(errors, summary, false);
}

// ---------- القيود ----------
// الأعمدة: ref (رقم القيد)، date، account (كود)، debit، credit، memo. السطور اللي ليها نفس الرقم = قيد واحد.
async function importEntries({ rows, status = 'posted', dryRun }, userId) {
  if (!Array.isArray(rows) || !rows.length) bad('الملف فاضي');
  if (rows.length > 100000) bad('الملف أكبر من 100,000 سطر. قسّمه على أكتر من ملف');
  if (!['posted', 'draft'].includes(status)) bad('اختار حالة القيود');
  const errors = new Errors();
  const accounts = new Map((await all('SELECT id, code FROM accounts')).map(a => [a.code, a.id]));
  const parents = new Set((await all('SELECT DISTINCT parent_id FROM accounts WHERE parent_id IS NOT NULL')).map(r => r.parent_id));
  const dupRefs = new Set((await all('SELECT ref FROM entries WHERE ref IS NOT NULL')).map(r => r.ref));
  const groups = new Map();
  let lastRef = null;
  rows.forEach((r, i) => {
    const n = i + 2;
    const ref = str(r.ref) || lastRef; // الخلية الفاضية = نفس القيد اللي فوقها
    if (!ref) return errors.add(n, 'رقم القيد فاضي');
    lastRef = ref;
    if (!groups.has(ref)) groups.set(ref, { ref, n, date: null, memo: '', lines: [] });
    const g = groups.get(ref);
    if (str(r.date)) {
      const d = date(r.date);
      if (!d) return errors.add(n, `التاريخ "${str(r.date)}" غير صحيح`);
      if (g.date && g.date !== d) return errors.add(n, `القيد ${ref} فيه تاريخين مختلفين`);
      g.date = d;
    }
    if (!g.memo && str(r.memo)) g.memo = str(r.memo);
    const code = str(r.account), acc = accounts.get(code);
    if (!code) return errors.add(n, 'كود الحساب فاضي');
    if (!acc) return errors.add(n, `الحساب ${code} مش موجود في الشجرة. استورد الشجرة الأول`);
    if (parents.has(acc)) return errors.add(n, `الحساب ${code} حساب رئيسي، القيود على الفرعي بس`);
    let dr = cents(r.debit), cr = cents(r.credit);
    if (dr === null || cr === null) return errors.add(n, 'المدين أو الدائن مش رقم');
    if (dr < 0) { cr += -dr; dr = 0; }
    if (cr < 0) { dr += -cr; cr = 0; }
    if (dr && cr) { const net = dr - cr; dr = net > 0 ? net : 0; cr = net < 0 ? -net : 0; }
    if (!dr && !cr) return; // سطر بصفر بيتجاهل
    g.lines.push({ account_id: acc, debit: dr, credit: cr });
  });
  let debit = 0;
  for (const g of groups.values()) {
    if (dupRefs.has(g.ref)) errors.add(g.n, `القيد رقم ${g.ref} مستورد قبل كده`);
    if (!g.date) errors.add(g.n, `القيد ${g.ref} مالوش تاريخ`);
    if (g.lines.length < 2) errors.add(g.n, `القيد ${g.ref} لازم يكون فيه سطرين على الأقل`);
    const dr = g.lines.reduce((s, l) => s + l.debit, 0), cr = g.lines.reduce((s, l) => s + l.credit, 0);
    if (dr !== cr) errors.add(g.n, `القيد ${g.ref} غير متوازن: مدين ${(dr / 100).toFixed(2)} ودائن ${(cr / 100).toFixed(2)}`);
    debit += dr;
  }
  const list = [...groups.values()];
  const dates = list.map(g => g.date).filter(Boolean).sort();
  if (status === 'posted' && dates[0]) {
    try { await checkLock(dates[0]); } catch (e) { errors.add(0, e.message); }
  }
  const summary = { entries: list.length, lines: list.reduce((s, g) => s + g.lines.length, 0), total: debit, from: dates[0] || null, to: dates.at(-1) || null };
  if (errors.any || dryRun) return result(errors, summary, dryRun);

  await tx(async () => {
    // أرقام القيود بتتحجز مقدمًا عشان نربط السطور بقيودها في إدخال واحد سريع
    const ids = (await all('SELECT nextval(\'entries_id_seq\')::int AS id FROM generate_series(1, ?::int)', [list.length])).map(r => r.id);
    const at = now();
    await run(`INSERT INTO entries (id,date,memo,status,created_by,created_at,ref)
      SELECT i, d, m, ?, ?, ?, r FROM unnest(?::int[], ?::text[], ?::text[], ?::text[]) AS x(i, d, m, r)`,
      [status, userId, at, ids, list.map(g => g.date), list.map(g => g.memo || `قيد مستورد رقم ${g.ref}`), list.map(g => g.ref)]);
    const L = { e: [], a: [], d: [], c: [] };
    list.forEach((g, k) => g.lines.forEach(l => { L.e.push(ids[k]); L.a.push(l.account_id); L.d.push(l.debit); L.c.push(l.credit); }));
    for (let i = 0; i < L.e.length; i += 20000) // دفعات عشان الملفات الكبيرة
      await run('INSERT INTO lines (entry_id,account_id,debit,credit) SELECT * FROM unnest(?::int[], ?::int[], ?::bigint[], ?::bigint[])',
        [L.e.slice(i, i + 20000), L.a.slice(i, i + 20000), L.d.slice(i, i + 20000), L.c.slice(i, i + 20000)]);
  });
  return result(errors, summary, false);
}

// ---------- الأرصدة الافتتاحية ----------
// accounts: [{code, debit, credit}]  contacts: [{name, type, phone, balance}]  products: [{sku, name, qty, cost, price}]
// الفرق بيروح لحساب "أرصدة افتتاحية" (حقوق ملكية) عشان القيد يتوازن.
async function importOpening({ date: d, accounts = [], contacts = [], products = [], dryRun }, userId) {
  const day = date(d);
  if (!day) bad('اختار تاريخ الأرصدة الافتتاحية');
  await checkLock(day);
  if (!accounts.length && !contacts.length && !products.length) bad('مفيش أرصدة في الملف');
  const errors = new Errors();
  const R = await roleIds('receivable', 'payable', 'inventory', 'opening');
  const accMap = new Map((await all('SELECT id, code, name FROM accounts')).map(a => [a.code, a]));
  const parents = new Set((await all('SELECT DISTINCT parent_id FROM accounts WHERE parent_id IS NOT NULL')).map(r => r.parent_id));

  const accLines = [];
  accounts.forEach((r, i) => {
    const n = i + 2, a = accMap.get(str(r.code));
    if (!str(r.code) && !str(r.debit) && !str(r.credit)) return;
    if (!a) return errors.add(n, `الحساب ${str(r.code)} مش موجود`);
    if (parents.has(a.id)) return errors.add(n, `الحساب ${a.code} حساب رئيسي`);
    if (a.id === R.opening) return errors.add(n, 'متكتبش رصيد لحساب الأرصدة الافتتاحية، هو بيتحسب لوحده');
    if (contacts.length && (a.id === R.receivable || a.id === R.payable))
      return errors.add(n, `رصيد "${a.name}" بيتحسب من أرصدة العملاء والموردين التفصيلية، شيله من هنا`);
    if (products.length && a.id === R.inventory) return errors.add(n, `رصيد "${a.name}" بيتحسب من أرصدة الأصناف، شيله من هنا`);
    const dr = cents(r.debit), cr = cents(r.credit);
    if (dr === null || cr === null || dr < 0 || cr < 0) return errors.add(n, 'المدين أو الدائن مش رقم صحيح');
    const net = dr - cr;
    if (net) accLines.push({ account_id: a.id, debit: net > 0 ? net : 0, credit: net < 0 ? -net : 0 });
  });

  const TYPE = { customer: 'customer', 'عميل': 'customer', vendor: 'vendor', 'مورد': 'vendor', supplier: 'vendor' };
  const cts = [];
  contacts.forEach((r, i) => {
    const n = i + 2, name = str(r.name), type = TYPE[str(r.type).toLowerCase()], bal = cents(r.balance);
    if (!name && !str(r.balance)) return;
    if (!name) return errors.add(n, 'الاسم فاضي');
    if (!type) return errors.add(n, `النوع "${str(r.type)}" غير معروف. اكتب عميل أو مورد`);
    if (bal === null || bal < 0) return errors.add(n, 'الرصيد مش رقم صحيح (الرصيد المستحق يتكتب موجب)');
    cts.push({ name, type, phone: str(r.phone), balance: bal });
  });

  const prs = [], skus = new Set();
  products.forEach((r, i) => {
    const n = i + 2, sku = str(r.sku), name = str(r.name), cost = cents(r.cost), price = cents(r.price);
    const qty = Number(str(r.qty).replace(/,/g, '') || 0);
    if (!sku && !name) return;
    if (!sku) return errors.add(n, 'كود الصنف فاضي');
    if (skus.has(sku)) return errors.add(n, `كود الصنف ${sku} متكرر`);
    skus.add(sku);
    if (!Number.isInteger(qty) || qty < 0) return errors.add(n, 'الكمية لازم تكون رقم صحيح موجب');
    if (cost === null || cost < 0 || price === null || price < 0) return errors.add(n, 'التكلفة أو السعر غير صحيح');
    prs.push({ sku, name: name || sku, qty, cost, price });
  });
  if (prs.length) {
    const moved = await all('SELECT p.sku FROM products p WHERE p.sku = ANY(?) AND EXISTS (SELECT 1 FROM stock_moves m WHERE m.product_id=p.id)', [[...skus]]);
    for (const m of moved) errors.add(0, `الصنف ${m.sku} عليه حركات قبل كده، رصيده الافتتاحي مينفعش يتغير`);
  }

  const sum = (l, f) => l.reduce((s, x) => s + f(x), 0);
  const summary = {
    accounts: accLines.length, contacts: cts.length, products: prs.length,
    receivable: sum(cts.filter(c => c.type === 'customer'), c => c.balance), payable: sum(cts.filter(c => c.type === 'vendor'), c => c.balance),
    inventory: sum(prs, p => p.qty * p.cost),
  };
  if (errors.any || dryRun) return result(errors, summary, dryRun);

  await tx(async () => {
    const lines = [...accLines];
    if (summary.receivable) lines.push({ account_id: R.receivable, debit: summary.receivable, credit: 0 });
    if (summary.payable) lines.push({ account_id: R.payable, debit: 0, credit: summary.payable });
    if (summary.inventory) lines.push({ account_id: R.inventory, debit: summary.inventory, credit: 0 });
    const diff = sum(lines, l => l.debit - l.credit);
    if (diff) lines.push({ account_id: R.opening, debit: diff < 0 ? -diff : 0, credit: diff > 0 ? diff : 0 });
    let entryId = null;
    if (lines.length >= 2) {
      const { createEntry } = require('./accounting');
      entryId = await createEntry({ date: day, memo: 'قيد الأرصدة الافتتاحية', lines, ref: 'OPENING-' + day }, userId, 'posted');
    }
    // كل عميل أو مورد بيتعمل له "فاتورة رصيد افتتاحي" عشان كشف الحساب وأعمار الديون والتحصيل يشتغلوا عليه
    for (const c of cts) {
      let row = await get('SELECT id, type FROM contacts WHERE name=? AND type=?', [c.name, c.type]);
      if (!row) row = await get('INSERT INTO contacts (name,type,phone) VALUES (?,?,?) RETURNING id', [c.name, c.type, c.phone]);
      if (c.balance) {
        const kind = c.type === 'customer' ? 'sale' : 'purchase';
        await run(`INSERT INTO invoices (kind,contact_id,date,total,subtotal,number,entry_id,created_at,created_by,note) VALUES (?,?,?,?,?,?,?,?,?,'رصيد افتتاحي')`,
          [kind, row.id, day, c.balance, c.balance, await nextNumber('invoice_' + kind), entryId, now(), userId]);
      }
    }
    for (const p of prs) {
      const row = await get(`INSERT INTO products (sku,name,cost,price,qty) VALUES (?,?,?,?,?)
        ON CONFLICT (sku) DO UPDATE SET name=excluded.name, cost=excluded.cost, price=excluded.price, qty=excluded.qty RETURNING id`,
        [p.sku, p.name, p.cost, p.price, p.qty]);
      if (p.qty) await run('INSERT INTO stock_moves (product_id,date,qty,ref) VALUES (?,?,?,?)', [row.id, day, p.qty, 'رصيد افتتاحي']);
    }
  });
  return result(errors, summary, false);
}

module.exports = { importAccounts, importEntries, importOpening, cents, date, isId };
