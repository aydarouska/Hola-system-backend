// عمليات إضافية: عروض الأسعار، القيود المتكررة، المرفقات، قفل الخزنة اليومي، الجرد، توقع السيولة، والبحث السريع.
const { run, all, get, tx, now, bad } = require('./db');
const acc = require('./accounting');
const { isDate, isId, money } = acc;
const str = v => String(v ?? '').trim();
const cashBalance = async (id, to = null) => (await get(`SELECT COALESCE(SUM(l.debit-l.credit),0) AS n FROM lines l JOIN entries e ON e.id=l.entry_id
  WHERE l.account_id=? AND e.status='posted' AND (?::text IS NULL OR e.date <= ?)`, [id, to, to])).n;

// ---------- عروض الأسعار (من غير أي قيد أو حركة مخزون لحد ما تتحول لفاتورة) ----------
const listQuotes = () => all(`SELECT q.*, c.name AS contact, i.number AS invoice_number FROM quotes q JOIN contacts c ON c.id=q.contact_id
  LEFT JOIN invoices i ON i.id=q.invoice_id ORDER BY q.id DESC LIMIT 500`);
async function getQuote(id) {
  const q = await get(`SELECT q.*, c.name AS contact, c.phone AS contact_phone, c.vat_no AS contact_vat_no, u.name AS created_by_name, i.number AS invoice_number
    FROM quotes q JOIN contacts c ON c.id=q.contact_id LEFT JOIN users u ON u.id=q.created_by LEFT JOIN invoices i ON i.id=q.invoice_id WHERE q.id=?`, [id]);
  if (!q) bad('عرض السعر غير موجود', 404);
  q.lines = await all('SELECT l.*, p.name, p.sku FROM quote_lines l JOIN products p ON p.id=l.product_id WHERE l.quote_id=? ORDER BY l.id', [id]);
  return q;
}
async function createQuote({ contact_id, date, valid_until, lines, vat: applyVat = true, note }, userId) {
  if (!isDate(date)) bad('التاريخ غير صحيح');
  if (valid_until && (!isDate(valid_until) || valid_until < date)) bad('تاريخ الصلاحية غير صحيح');
  if (!Array.isArray(lines) || !lines.length) bad('ضيف صنف واحد على الأقل');
  for (const l of lines) if (!isId(l.product_id) || !Number.isInteger(l.qty) || l.qty <= 0 || !acc.isAmount(l.price)) bad('صنف أو كمية أو سعر غير صحيح');
  const c = isId(contact_id) && await get("SELECT * FROM contacts WHERE id=? AND type='customer'", [contact_id]);
  if (!c) bad('اختار عميل');
  const n = await get('SELECT COUNT(*)::int AS n FROM products WHERE id = ANY(?)', [[...new Set(lines.map(l => l.product_id))]]);
  if (n.n !== new Set(lines.map(l => l.product_id)).size) bad('صنف غير موجود');
  return tx(async () => {
    const subtotal = lines.reduce((s, l) => s + l.qty * l.price, 0);
    const rate = applyVat === false ? 0 : await acc.vatRate();
    const vat = Math.round(subtotal * rate / 100);
    const number = await acc.nextNumber('quote');
    const { id } = await get(`INSERT INTO quotes (number,contact_id,date,valid_until,subtotal,vat,vat_rate,total,note,created_by,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?) RETURNING id`, [number, c.id, date, valid_until || null, subtotal, vat, rate, subtotal + vat, str(note), userId, now()]);
    await run('INSERT INTO quote_lines (quote_id,product_id,qty,price) SELECT ?, * FROM unnest(?::int[], ?::int[], ?::bigint[])',
      [id, lines.map(l => l.product_id), lines.map(l => l.qty), lines.map(l => l.price)]);
    return id;
  });
}
async function setQuoteStatus(id, status) {
  if (!['open', 'accepted', 'rejected'].includes(status)) bad('حالة غير صحيحة');
  const q = await get('SELECT status FROM quotes WHERE id=?', [id]);
  if (!q) bad('عرض السعر غير موجود', 404);
  if (q.status === 'converted') bad('العرض اتحول لفاتورة خلاص');
  await run('UPDATE quotes SET status=? WHERE id=?', [status, id]);
}
// التحويل لفاتورة بيمر على كل قواعد الفاتورة العادية (المخزون، حد المديونية، الاعتمادات، قفل الفترات)
async function convertQuote(id, { date, rep_id, due_days }, req) {
  const q = await getQuote(id);
  if (q.status === 'converted') bad('العرض ده اتحول لفاتورة رقم ' + q.invoice_number);
  if (q.status === 'rejected') bad('العرض ده مرفوض');
  const invoiceId = await acc.createInvoice({ kind: 'sale', contact_id: q.contact_id, rep_id, date: date || now().slice(0, 10), due_days, vat: Number(q.vat_rate) > 0,
    lines: q.lines.map(l => ({ product_id: l.product_id, qty: l.qty, price: l.price })) }, req.userId, req.user.repScope, { bypass: req.user.perms.has('approve') });
  await run("UPDATE quotes SET status='converted', invoice_id=? WHERE id=?", [invoiceId, id]);
  return invoiceId;
}

// ---------- القيود المتكررة ----------
const nextMonth = (date, day) => {
  const [y, m] = date.split('-').map(Number);
  const ny = m === 12 ? y + 1 : y, nm = m === 12 ? 1 : m + 1;
  const last = new Date(Date.UTC(ny, nm, 0)).getUTCDate();
  return `${ny}-${String(nm).padStart(2, '0')}-${String(Math.min(day, last)).padStart(2, '0')}`;
};
const listRecurring = () => all('SELECT r.*, u.name AS created_by_name FROM recurring r LEFT JOIN users u ON u.id=r.created_by ORDER BY r.active DESC, r.next_date');
async function saveRecurring(b, userId, id = null) {
  const name = str(b.name), memo = str(b.memo) || name, day = Number(b.day);
  if (!name) bad('اكتب اسم القيد المتكرر');
  if (!Number.isInteger(day) || day < 1 || day > 31) bad('يوم التنفيذ من 1 لـ 31');
  if (!isDate(b.next_date)) bad('اختار تاريخ أول تنفيذ');
  if (b.end_date && !isDate(b.end_date)) bad('تاريخ النهاية غير صحيح');
  const lines = (b.lines || []).filter(l => l && (l.debit || l.credit));
  if (lines.length < 2) bad('القيد لازم يكون فيه سطرين على الأقل');
  const dr = lines.reduce((s, l) => s + (l.debit || 0), 0), cr = lines.reduce((s, l) => s + (l.credit || 0), 0);
  if (dr !== cr || !dr) bad('القيد غير متوازن');
  for (const l of lines) if (!isId(l.account_id) || ![l.debit || 0, l.credit || 0].every(acc.isAmount)) bad('سطر غير صحيح');
  const parents = await get('SELECT COUNT(*)::int AS n FROM accounts a WHERE a.id = ANY(?) AND EXISTS (SELECT 1 FROM accounts c WHERE c.parent_id=a.id)', [lines.map(l => l.account_id)]);
  if (parents.n) bad('فيه حساب رئيسي في القيد، استخدم الحسابات الفرعية');
  const vals = [name, memo, JSON.stringify(lines), day, b.next_date, b.end_date || null, b.active === false ? 0 : 1];
  if (id) {
    if (!(await run('UPDATE recurring SET name=?, memo=?, lines=?, day=?, next_date=?, end_date=?, active=? WHERE id=?', [...vals, id])).rowCount) bad('غير موجود', 404);
    return id;
  }
  return (await get('INSERT INTO recurring (name,memo,lines,day,next_date,end_date,active,created_by,created_at) VALUES (?,?,?,?,?,?,?,?,?) RETURNING id', [...vals, userId, now()])).id;
}
// بيتشغل تلقائيًا كل كام ساعة: أي قيد ميعاده جه بيتسجل مرحّل، ولو الميعاد فات كذا شهر بيتسجلوا كلهم
async function runRecurring(onlyId = null) {
  const today = now().slice(0, 10);
  const due = await all('SELECT * FROM recurring WHERE active=1 AND next_date <= ? AND ($2::int IS NULL OR id=$2) ORDER BY id', [today, onlyId]);
  let created = 0;
  for (const r of due) {
    let next = r.next_date;
    try {
      while (next <= today && (!r.end_date || next <= r.end_date)) {
        const month = next.slice(0, 7);
        await tx(async () => {
          await acc.createEntry({ date: next, memo: `${r.memo} (${month})`, lines: JSON.parse(r.lines), ref: `REC-${r.id}-${month}` }, r.created_by, 'posted');
          next = nextMonth(next, r.day);
          await run('UPDATE recurring SET next_date=?, last_run=?, last_error=NULL, runs=runs+1 WHERE id=?', [next, now(), r.id]);
        });
        created++;
      }
      if (r.end_date && next > r.end_date) await run('UPDATE recurring SET active=0 WHERE id=?', [r.id]);
    } catch (e) {
      await run('UPDATE recurring SET last_error=? WHERE id=?', [e.message, r.id]);
    }
  }
  return created;
}
function scheduleRecurring() {
  const go = () => require('./platform').forEachTenant(async () => {
    const n = await runRecurring(); if (n) console.log(`القيود المتكررة: اتسجل ${n} قيد`);
    const m = await require('./payroll').autoPayroll().catch(e => console.error('استحقاق المرتبات:', e.message)); if (m) console.log(`المرتبات: اتسجل استحقاق شهر ${m}`);
    const c = await require('./commissions').autoReps().catch(e => console.error('العمولات:', e.message)); if (c) console.log(`العمولات: اتسجلت ${c} عمولة`);
  })
    .catch(e => console.error('القيود المتكررة:', e.message));
  setTimeout(go, 15_000);
  setInterval(go, 3 * 3600_000).unref();
}

// ---------- المرفقات ----------
const TYPES = { invoice: 'sales.view', expense: 'expenses.view', voucher: 'treasury.view', entry: 'entries.view', quote: 'sales.view', return: 'sales.view' };
// الأنواع المسموحة: صور، PDF، إكسل، وورد. النوع بيتحدد من امتداد الملف
const EXT = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', pdf: 'application/pdf',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', csv: 'text/csv',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};
const MAX_MB = 200;
const UPLOADS = require('node:path').join(__dirname, '..', 'uploads');
// كل شركة ليها فولدر مرفقات لوحدها (الشركة 1 في الفولدر الأصلي)
const uploadsDir = () => (require('./db').tenant() === 1 ? UPLOADS : require('node:path').join(UPLOADS, `t${require('./db').tenant()}`));
function attachPerm(req, refType) {
  if (!TYPES[refType]) bad('نوع مرفق غير معروف');
  const p = refType === 'invoice' && !req.user.perms.has('sales.view') ? 'purchases.view' : TYPES[refType];
  if (!req.user.perms.has(p)) bad('مش مسموح لك بالعملية دي', 403);
}
const listAttachments = (refType, refId) => all(`SELECT a.id, a.name, a.mime, a.size, a.created_at, u.name AS created_by_name FROM attachments a
  LEFT JOIN users u ON u.id=a.created_by WHERE a.ref_type=? AND a.ref_id=? ORDER BY a.id`, [refType, refId]);
// الرفع بيوصل كملف خام (مش Base64) وبيتكتب على الديسك مباشرة
async function addAttachment({ ref_type, ref_id, name }, buf, userId) {
  const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
  if (!isId(Number(ref_id))) bad('مرجع غير صحيح');
  name = str(name).replace(/[\\/:*?"<>|]/g, '-').slice(0, 200) || 'مرفق';
  const ext = (name.split('.').pop() || '').toLowerCase();
  const mime = EXT[ext];
  if (!mime) bad('المسموح: صور (JPG / PNG)، PDF، إكسل (XLSX / XLS / CSV)، وورد (DOCX / DOC)');
  if (!Buffer.isBuffer(buf) || !buf.length) bad('الملف فاضي');
  if (buf.length > MAX_MB * 1024 * 1024) bad(`أقصى حجم للملف ${MAX_MB} ميجا`);
  const UPLOADS = uploadsDir();
  const dir = path.join(UPLOADS, now().slice(0, 7));
  fs.mkdirSync(dir, { recursive: true });
  const rel = path.join(now().slice(0, 7), `${crypto.randomUUID()}.${ext}`);
  fs.writeFileSync(path.join(UPLOADS, rel), buf);
  try {
    return (await get('INSERT INTO attachments (ref_type,ref_id,name,mime,size,path,created_by,created_at) VALUES (?,?,?,?,?,?,?,?) RETURNING id',
      [ref_type, Number(ref_id), name, mime, buf.length, rel, userId, now()])).id;
  } catch (e) { fs.rmSync(path.join(UPLOADS, rel), { force: true }); throw e; }
}
async function getAttachment(id) {
  const a = await get('SELECT id, ref_type, name, mime, size, path, data FROM attachments WHERE id=?', [id]);
  if (!a) bad('المرفق غير موجود', 404);
  if (a.path) {
    const full = require('node:path').join(uploadsDir(), a.path);
    if (!require('node:fs').existsSync(full)) bad('ملف المرفق مش موجود على الجهاز (ممكن يكون اتمسح من فولدر uploads)', 404);
    a.file = full;
  }
  return a;
}

// ---------- قفل الخزنة اليومي ----------
const listClosings = () => all(`SELECT k.*, a.name AS cash_account, u.name AS created_by_name FROM cash_closings k JOIN accounts a ON a.id=k.cash_account_id
  LEFT JOIN users u ON u.id=k.created_by ORDER BY k.date DESC, k.id DESC LIMIT 300`);
async function closeCash({ cash_account_id, date, counted, responsible, note }, userId) {
  if (!isDate(date)) bad('التاريخ غير صحيح');
  if (!Number.isSafeInteger(counted) || counted < 0) bad('اكتب المبلغ الفعلي اللي اتعد');
  const cash = isId(cash_account_id) && await get('SELECT * FROM accounts WHERE id=? AND is_cash=1', [cash_account_id]);
  if (!cash) bad('اختار الخزنة');
  return tx(async () => {
    if (await get('SELECT 1 AS x FROM cash_closings WHERE cash_account_id=? AND date=?', [cash.id, date])) bad('الخزنة دي اتقفلت في اليوم ده قبل كده');
    const system = await cashBalance(cash.id, date);
    const diff = counted - system;
    let entryId = null;
    if (diff) {
      const R = await acc.roleIds('cash_diff');
      const who = str(responsible);
      entryId = await acc.createEntry({ date, memo: `${diff < 0 ? 'عجز' : 'زيادة'} في جرد "${cash.name}" يوم ${date}${who ? ' - المسؤول: ' + who : ''}`,
        lines: diff < 0 ? [{ account_id: R.cash_diff, debit: -diff }, { account_id: cash.id, credit: -diff }]
                        : [{ account_id: cash.id, debit: diff }, { account_id: R.cash_diff, credit: diff }] }, userId, 'posted');
    }
    return (await get(`INSERT INTO cash_closings (cash_account_id,date,system_balance,counted,difference,responsible,note,entry_id,created_by,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?) RETURNING id`, [cash.id, date, system, counted, diff, str(responsible), str(note), entryId, userId, now()])).id;
  });
}

// ---------- الجرد واعتماد الفروق ----------
const listCounts = () => all(`SELECT s.*, u.name AS created_by_name, d.name AS decided_by_name,
    (SELECT COUNT(*) FROM stock_count_lines l WHERE l.count_id=s.id AND l.counted_qty IS NOT NULL AND l.counted_qty<>l.system_qty)::int AS diffs,
    (SELECT COALESCE(SUM((l.counted_qty-l.system_qty)*l.cost),0) FROM stock_count_lines l WHERE l.count_id=s.id AND l.counted_qty IS NOT NULL) AS value
  FROM stock_counts s LEFT JOIN users u ON u.id=s.created_by LEFT JOIN users d ON d.id=s.decided_by ORDER BY s.id DESC`);
async function getCount(id) {
  const s = await get('SELECT s.*, u.name AS created_by_name FROM stock_counts s LEFT JOIN users u ON u.id=s.created_by WHERE s.id=?', [id]);
  if (!s) bad('الجرد غير موجود', 404);
  s.lines = await all('SELECT l.*, p.name, p.sku FROM stock_count_lines l JOIN products p ON p.id=l.product_id WHERE l.count_id=? ORDER BY p.name', [id]);
  return s;
}
// جرد جديد بياخد صورة من كميات النظام دلوقتي لكل الأصناف
async function createCount({ date, note }, userId) {
  if (!isDate(date)) bad('التاريخ غير صحيح');
  return tx(async () => {
    if (await get("SELECT 1 AS x FROM stock_counts WHERE status IN ('draft','submitted')")) bad('فيه جرد مفتوح لسه. خلّصه أو ارفضه الأول');
    const number = await acc.nextNumber('stock_count');
    const { id } = await get('INSERT INTO stock_counts (number,date,note,created_by,created_at) VALUES (?,?,?,?,?) RETURNING id', [number, date, str(note), userId, now()]);
    await run('INSERT INTO stock_count_lines (count_id,product_id,system_qty,cost) SELECT ?, id, qty, cost FROM products', [id]);
    return id;
  });
}
async function saveCountLines(id, lines, submit) {
  return tx(async () => {
    const s = await get('SELECT status FROM stock_counts WHERE id=? FOR UPDATE', [id]);
    if (!s) bad('الجرد غير موجود', 404);
    if (s.status !== 'draft') bad('الجرد اتبعت للاعتماد ومينفعش يتعدل');
    for (const l of lines || []) {
      const q = l.counted_qty === '' || l.counted_qty === null || l.counted_qty === undefined ? null : Number(l.counted_qty);
      if (q !== null && (!Number.isInteger(q) || q < 0)) bad('الكمية لازم تكون رقم صحيح موجب');
      await run('UPDATE stock_count_lines SET counted_qty=? WHERE id=? AND count_id=?', [q, l.id, id]);
    }
    if (submit) {
      const missing = await get('SELECT COUNT(*)::int AS n FROM stock_count_lines WHERE count_id=? AND counted_qty IS NULL', [id]);
      if (missing.n) bad(`فيه ${missing.n} صنف لسه متجردش. اكتب كميتهم (حتى لو صفر)`);
      await run("UPDATE stock_counts SET status='submitted' WHERE id=?", [id]);
    }
  });
}
// الاعتماد: الفرق (المعدود - كمية النظام وقت الجرد) بيتطبق على الكمية الحالية، وبيتعمل قيد بالتكلفة
async function decideCount(id, approve, note, userId) {
  return tx(async () => {
    const s = await get('SELECT * FROM stock_counts WHERE id=? FOR UPDATE', [id]);
    if (!s) bad('الجرد غير موجود', 404);
    if (s.status !== 'submitted') bad('الجرد لازم يتبعت للاعتماد الأول');
    if (!approve) {
      await run("UPDATE stock_counts SET status='rejected', decided_by=?, decided_at=?, decision_note=? WHERE id=?", [userId, now(), str(note), id]);
      return;
    }
    await acc.checkLock(s.date);
    const lines = await all('SELECT l.*, p.name FROM stock_count_lines l JOIN products p ON p.id=l.product_id WHERE l.count_id=? AND l.counted_qty<>l.system_qty', [id]);
    let short = 0, over = 0;
    for (const l of lines) {
      const d = l.counted_qty - l.system_qty;
      const p = await get('SELECT qty FROM products WHERE id=? FOR UPDATE', [l.product_id]);
      if (p.qty + d < 0) bad(`"${l.name}" هتبقى كميته بالسالب بعد التسوية (اتباع منه بعد الجرد). اعمل جرد جديد`);
      await run('UPDATE products SET qty=qty+? WHERE id=?', [d, l.product_id]);
      await run('INSERT INTO stock_moves (product_id,date,qty,ref) VALUES (?,?,?,?)', [l.product_id, s.date, d, `تسوية جرد رقم ${s.number}`]);
      if (d < 0) short += -d * l.cost; else over += d * l.cost;
    }
    let entryId = null;
    if (short || over) {
      const R = await acc.roleIds('inventory', 'stock_diff');
      const L = [];
      if (short) L.push({ account_id: R.stock_diff, debit: short }, { account_id: R.inventory, credit: short });
      if (over) L.push({ account_id: R.inventory, debit: over }, { account_id: R.stock_diff, credit: over });
      entryId = await acc.createEntry({ date: s.date, memo: `تسوية فروقات جرد المخزون رقم ${s.number} (عجز ${money(short)} · زيادة ${money(over)})`, lines: L }, userId, 'posted');
    }
    await run("UPDATE stock_counts SET status='approved', entry_id=?, decided_by=?, decided_at=?, decision_note=? WHERE id=?", [entryId, userId, now(), str(note), id]);
  });
}

// ---------- توقع السيولة: النقدية الحالية + المتوقع تحصيله - المتوقع سداده، أسبوع بأسبوع ----------
async function forecast(weeks = 8) {
  const today = now().slice(0, 10);
  const cash = (await all('SELECT id FROM accounts WHERE is_cash=1')).map(a => a.id);
  const start = cash.length ? (await get(`SELECT COALESCE(SUM(l.debit-l.credit),0) AS n FROM lines l JOIN entries e ON e.id=l.entry_id
    WHERE l.account_id = ANY(?) AND e.status='posted'`, [cash])).n : 0;
  const open = await all(`SELECT kind, COALESCE(due_date, date) AS due, total-paid AS rest FROM invoices WHERE total>paid`);
  const payroll = await get(`SELECT COALESCE(SUM(pl.net),0) AS n FROM payroll_lines pl JOIN payroll_runs r ON r.id=pl.run_id WHERE r.status='posted'`);
  const rec = await all('SELECT * FROM recurring WHERE active=1');
  const buckets = [{ label: 'متأخر / النهارده', from: null, to: today, inflow: 0, outflow: 0 }];
  for (let w = 0; w < weeks; w++) {
    const from = acc.addDays(today, w * 7 + 1), to = acc.addDays(today, w * 7 + 7);
    buckets.push({ label: `${from} → ${to}`, from, to, inflow: 0, outflow: 0 });
  }
  const pick = d => buckets.find(b => (!b.from || d >= b.from) && d <= b.to);
  for (const i of open) { const b = pick(i.due); if (b) b[i.kind === 'sale' ? 'inflow' : 'outflow'] += i.rest; }
  buckets[0].outflow += payroll.n;
  // القيود المتكررة اللي بتطلع فلوس من الخزنة
  for (const r of rec) {
    const out = JSON.parse(r.lines).filter(l => cash.includes(l.account_id)).reduce((s, l) => s + (l.credit || 0) - (l.debit || 0), 0);
    if (!out) continue;
    for (let d = r.next_date; d <= buckets.at(-1).to && (!r.end_date || d <= r.end_date); d = nextMonth(d, r.day)) {
      const b = pick(d); if (b) { if (out > 0) b.outflow += out; else b.inflow += -out; }
    }
  }
  let bal = start;
  for (const b of buckets) { b.net = b.inflow - b.outflow; bal += b.net; b.balance = bal; }
  return { start, buckets, payroll: payroll.n, low: buckets.find(b => b.balance < 0) || null };
}

// ---------- البحث السريع ----------
async function search(q, req) {
  q = str(q);
  if (q.length < 1) return [];
  const p = perm => req.user.perms.has(perm), like = `%${q}%`, num = /^\d+$/.test(q) ? Number(q) : -1;
  const out = [];
  const scope = req.user.repScope;
  if (p('contacts.view')) for (const c of await all('SELECT id, name, type, phone FROM contacts WHERE name ILIKE ? OR phone ILIKE ? ORDER BY name LIMIT 6', [like, like]))
    out.push({ type: 'contact', id: c.id, title: c.name, sub: `${c.type === 'customer' ? 'عميل' : 'مورد'}${c.phone ? ' · ' + c.phone : ''}`, data: c });
  for (const kind of ['sale', 'purchase']) {
    if (!p(kind === 'sale' ? 'sales.view' : 'purchases.view')) continue;
    for (const i of await all(`SELECT i.id, i.number, i.date, i.total, c.name FROM invoices i JOIN contacts c ON c.id=i.contact_id
      WHERE i.kind=$1 AND (i.number=$2 OR c.name ILIKE $3) AND ($4::int IS NULL OR i.rep_id=$4) ORDER BY i.id DESC LIMIT 5`, [kind, num, like, scope]))
      out.push({ type: 'invoice', id: i.id, title: `فاتورة ${kind === 'sale' ? 'مبيعات' : 'مشتريات'} رقم ${i.number}`, sub: `${i.name} · ${i.date} · ${money(i.total)}` });
  }
  if (p('inventory.view')) for (const x of await all('SELECT id, sku, name, qty FROM products WHERE name ILIKE ? OR sku ILIKE ? ORDER BY name LIMIT 5', [like, like]))
    out.push({ type: 'product', id: x.id, title: x.name, sub: `صنف ${x.sku} · الكمية ${x.qty}`, link: '/inventory' });
  if (p('accounts.view')) for (const a of await all('SELECT id, code, name FROM accounts WHERE name ILIKE ? OR code ILIKE ? ORDER BY code LIMIT 5', [like, q + '%']))
    out.push({ type: 'account', id: a.id, title: `${a.code} - ${a.name}`, sub: 'حساب', link: '/accounts' });
  if (p('entries.view') && num > 0) { const e = await get('SELECT id, date, memo FROM entries WHERE id=?', [num]); if (e) out.push({ type: 'entry', id: e.id, title: `قيد رقم ${e.id}`, sub: `${e.date} · ${e.memo}`, link: '/entries' }); }
  if (p('sales.view')) for (const x of await all('SELECT q.id, q.number, q.date, c.name FROM quotes q JOIN contacts c ON c.id=q.contact_id WHERE q.number=? OR c.name ILIKE ? ORDER BY q.id DESC LIMIT 3', [num, like]))
    out.push({ type: 'quote', id: x.id, title: `عرض سعر رقم ${x.number}`, sub: `${x.name} · ${x.date}`, link: '/quotes' });
  if (p('payroll.view')) for (const x of await all('SELECT id, name, job FROM employees WHERE name ILIKE ? LIMIT 3', [like]))
    out.push({ type: 'employee', id: x.id, title: x.name, sub: `موظف${x.job ? ' · ' + x.job : ''}`, link: '/payroll' });
  return out;
}

module.exports = { listQuotes, getQuote, createQuote, setQuoteStatus, convertQuote, listRecurring, saveRecurring, runRecurring, scheduleRecurring,
  attachPerm, listAttachments, UPLOADS, uploadsDir, MAX_MB, addAttachment, getAttachment, listClosings, closeCash, listCounts, getCount, createCount, saveCountLines, decideCount,
  forecast, search };
