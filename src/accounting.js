// المحرك المحاسبي: قيد مزدوج، ترحيل، عكس، وأرصدة وتقارير محسوبة من القيود المرحّلة فقط.
const { run, all, get, tx, now, bad } = require('./db');

const DEBIT_TYPES = ['asset', 'expense'];
const isDate = d => /^\d{4}-\d{2}-\d{2}$/.test(d || '');
const isAmount = v => Number.isSafeInteger(v) && v >= 0;
const isId = v => Number.isInteger(v) && v > 0;
const money = v => (v / 100).toLocaleString('en-US', { minimumFractionDigits: 2 });

// الحسابات اللي النظام بيستخدمها تلقائيًا. كل دور ليه كود افتراضي، والمدير يقدر يربطه بأي حساب من الإعدادات
// (مهم لما الشجرة تكون مستوردة من برنامج قديم بأكواد مختلفة)
const ACC_ROLES = {
  receivable: ['1100', 'العملاء', 'asset'], inventory: ['1200', 'المخزون', 'asset'], payable: ['2010', 'الموردون', 'liability'],
  sales: ['4010', 'إيرادات المبيعات', 'revenue'], cogs: ['5000', 'تكلفة البضاعة المباعة', 'expense'], bank: ['1020', 'البنك', 'asset'],
  salaries: ['5020', 'مصروف الرواتب', 'expense'], salaries_payable: ['2100', 'رواتب مستحقة', 'liability'],
  advances: ['1300', 'سلف الموظفين', 'asset'], opening: ['3900', 'أرصدة افتتاحية', 'equity'],
  cash_diff: ['5900', 'عجز وزيادة الخزينة', 'expense'], stock_diff: ['5910', 'فروقات جرد المخزون', 'expense'],
  fixed_assets: ['1500', 'الأصول الثابتة', 'asset'], fa_accum: ['1590', 'مجمع إهلاك الأصول الثابتة', 'asset'],
  fa_expense: ['5060', 'مصروف الإهلاك', 'expense'], fa_gain: ['4910', 'أرباح بيع أصول ثابتة', 'revenue'], fa_loss: ['5920', 'خسائر بيع واستبعاد أصول ثابتة', 'expense'],
  commission_exp: ['5050', 'مصروف العمولات', 'expense'], commission_payable: ['2110', 'عمولات مستحقة', 'liability'],
  si_expense: ['5025', 'حصة الشركة في التأمينات الاجتماعية', 'expense'], si_payable: ['2120', 'التأمينات الاجتماعية المستحقة', 'liability'],
  vat_output: ['2200', 'ضريبة القيمة المضافة - مخرجات (مبيعات)', 'liability'], vat_input: ['1400', 'ضريبة القيمة المضافة - مدخلات (مشتريات)', 'asset'],
};
// الحسابات دي بتتعمل لوحدها لو مش موجودة (عشان المرتبات والضريبة والأرصدة الافتتاحية تشتغل من أول مرة)
const AUTO_ROLES = ['salaries', 'salaries_payable', 'advances', 'opening', 'vat_output', 'vat_input', 'cash_diff', 'stock_diff',
  'fixed_assets', 'fa_accum', 'fa_expense', 'fa_gain', 'fa_loss', 'commission_exp', 'commission_payable', 'si_expense', 'si_payable'];

// رقم متسلسل بدون فجوات: الصف بيتقفل لحد آخر المعاملة، فلو المعاملة فشلت الرقم ميضيعش
async function nextNumber(key) {
  return (await get('INSERT INTO counters (key,value) VALUES (?,1) ON CONFLICT (key) DO UPDATE SET value=counters.value+1 RETURNING value', [key])).value;
}
const setting = async key => (await get('SELECT value FROM settings WHERE key=?', [key]))?.value ?? null;
// نسبة الضريبة الحالية (0 لو الضريبة مش مفعّلة)
async function vatRate() {
  if ((await setting('vat_enabled')) !== '1') return 0;
  const r = Number(await setting('vat_rate'));
  return Number.isFinite(r) && r > 0 && r < 100 ? r : 0;
}
// الاعتمادات: لو العملية مخالفة لقواعد المدير بترجع 409 ومعاها الأسباب، والمستخدم يقدر يبعت طلب اعتماد
function needApproval(reasons) {
  const e = new Error('العملية دي محتاجة موافقة المدير: ' + reasons.join('، '));
  e.status = 409; e.approval = { reasons };
  throw e;
}
async function approvalLimit(key) { // مبلغ بالقروش أو نسبة، null = القاعدة مقفولة
  const v = await setting(key);
  return v === null || v === '' ? null : Number(v);
}
const addDays = (date, n) => new Date(Date.parse(date + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);

// قفل الفترات: مفيش قيد يتسجل أو يترحّل بتاريخ في فترة مقفولة
async function checkLock(date) {
  const lock = await setting('lock_date');
  if (lock && date <= lock) bad(`الفترة لحد ${lock} مقفولة. مينفعش تسجل أو ترحّل بتاريخ ${date}. (المدير يقدر يغيّر تاريخ القفل من الإعدادات)`);
}
async function roleIds(...roles) {
  const out = {};
  for (const role of roles) {
    const [code, name, type] = ACC_ROLES[role];
    const set = await get('SELECT value FROM settings WHERE key=?', ['map_' + role]);
    let row = set && await get('SELECT id FROM accounts WHERE id=?', [Number(set.value)]);
    if (!row) row = await get('SELECT id FROM accounts WHERE code=?', [code]);
    if (!row && AUTO_ROLES.includes(role))
      row = await get(`INSERT INTO accounts (code,name,type,cf) VALUES (?,?,?,?) RETURNING id`, [code, name, type,
        type === 'equity' ? 'financing' : ['fixed_assets', 'fa_accum'].includes(role) ? 'investing' : 'operating']);
    if (!row) bad(`حساب "${name}" غير موجود. اربطه بحساب من شجرتك من صفحة الإعدادات (ربط الحسابات)`);
    out[role] = row.id;
  }
  return out;
}

async function createEntry({ date, memo, lines, ref = null }, userId, status = 'draft') {
  if (!isDate(date)) bad('التاريخ غير صحيح');
  if (!memo || !String(memo).trim()) bad('اكتب بيان القيد');
  if (!Array.isArray(lines) || lines.length < 2) bad('القيد لازم يكون فيه سطرين على الأقل');
  let dr = 0, cr = 0;
  for (const l of lines) {
    const d = l.debit || 0, c = l.credit || 0;
    if (!isAmount(d) || !isAmount(c)) bad('مبلغ غير صحيح');
    if ((d > 0) === (c > 0)) bad('كل سطر لازم يكون مدين أو دائن فقط');
    if (!isId(l.account_id)) bad('اختار حساب لكل سطر');
    dr += d; cr += c;
  }
  if (dr !== cr) bad('القيد غير متوازن: إجمالي المدين لا يساوي إجمالي الدائن');
  const ids = [...new Set(lines.map(l => l.account_id))];
  if (status === 'posted') await checkLock(date);
  return tx(async () => {
    const found = await get('SELECT COUNT(*) AS n FROM accounts WHERE id = ANY(?)', [ids]);
    if (found.n !== ids.length) bad('حساب غير موجود');
    const parent = await get('SELECT a.name FROM accounts a WHERE a.id = ANY(?) AND EXISTS (SELECT 1 FROM accounts c WHERE c.parent_id=a.id) LIMIT 1', [ids]);
    if (parent) bad(`"${parent.name}" حساب رئيسي، سجّل على الحسابات الفرعية اللي تحته`);
    const { id } = await get('INSERT INTO entries (date,memo,status,created_by,created_at,ref) VALUES (?,?,?,?,?,?) RETURNING id',
      [date, String(memo).trim(), status, userId, now(), ref]);
    await run('INSERT INTO lines (entry_id,account_id,debit,credit) SELECT ?, * FROM unnest(?::int[], ?::bigint[], ?::bigint[])',
      [id, lines.map(l => l.account_id), lines.map(l => l.debit || 0), lines.map(l => l.credit || 0)]);
    return id;
  });
}

async function getEntry(id) {
  const e = await get('SELECT e.*, u.name AS user FROM entries e LEFT JOIN users u ON u.id=e.created_by WHERE e.id=?', [id]);
  if (!e) bad('القيد غير موجود', 404);
  const [lines, linked] = await Promise.all([
    all('SELECT l.account_id,l.debit,l.credit,a.code,a.name FROM lines l JOIN accounts a ON a.id=l.account_id WHERE l.entry_id=? ORDER BY l.id', [id]),
    get(`SELECT EXISTS(SELECT 1 FROM invoices WHERE entry_id=? UNION ALL SELECT 1 FROM payments WHERE entry_id=?
      UNION ALL SELECT 1 FROM expenses WHERE entry_id=? UNION ALL SELECT 1 FROM vouchers WHERE entry_id=?
      UNION ALL SELECT 1 FROM advances WHERE entry_id=? UNION ALL SELECT 1 FROM payroll_runs WHERE entry_id=? OR pay_entry_id=?
      UNION ALL SELECT 1 FROM fixed_assets WHERE entry_id=? OR disposal_entry_id=? UNION ALL SELECT 1 FROM asset_depreciations WHERE entry_id=?
      UNION ALL SELECT 1 FROM commissions WHERE entry_id=? OR pay_entry_id=?) AS x`,
      [id, id, id, id, id, id, id, id, id, id, id, id]),
  ]);
  return { ...e, lines, linked: linked.x };
}
const listEntries = (limit = 500) => all(`SELECT e.id,e.date,e.memo,e.status,e.reversed_by,e.ref,u.name AS user,
    (SELECT SUM(debit) FROM lines WHERE entry_id=e.id) AS total
  FROM entries e LEFT JOIN users u ON u.id=e.created_by ORDER BY e.id DESC LIMIT ?`, [limit]);

async function postEntry(id) {
  const e = await get('SELECT date FROM entries WHERE id=?', [id]);
  if (e) await checkLock(e.date);
  const r = await run("UPDATE entries SET status='posted' WHERE id=? AND status='draft'", [id]);
  if (!r.rowCount) bad((await get('SELECT 1 AS x FROM entries WHERE id=?', [id])) ? 'القيد مرحّل بالفعل' : 'القيد غير موجود', 404);
}
const deleteDraft = id => tx(async () => {
  const e = await get('SELECT status FROM entries WHERE id=? FOR UPDATE', [id]);
  if (!e) bad('القيد غير موجود', 404);
  if (e.status !== 'draft') bad('القيود المرحّلة لا تُحذف، استخدم العكس');
  await run('DELETE FROM lines WHERE entry_id=?', [id]);
  await run('DELETE FROM entries WHERE id=?', [id]);
});
const reverseEntry = (id, userId) => tx(async () => {
  if (!(await get('SELECT id FROM entries WHERE id=? FOR UPDATE', [id]))) bad('القيد غير موجود', 404);
  const e = await getEntry(id);
  if (e.status !== 'posted') bad('العكس للقيود المرحّلة فقط');
  if (e.reversed_by) bad('القيد معكوس قبل كده');
  if (e.linked) bad('القيد ده تابع لفاتورة أو سداد أو مصروف أو سند أو مرتبات أو أصل ثابت أو عمولة، ومينفعش يتعكس من هنا');
  const lines = await all('SELECT account_id, credit AS debit, debit AS credit FROM lines WHERE entry_id=? ORDER BY id', [id]);
  const rid = await createEntry({ date: now().slice(0, 10), memo: `عكس القيد رقم ${id}: ${e.memo}`, lines }, userId, 'posted');
  await run('UPDATE entries SET reversed_by=? WHERE id=?', [rid, id]);
  return rid;
});

// أرصدة الحسابات من القيود المرحّلة داخل فترة اختيارية
async function balances({ from = null, to = null, before = null } = {}) {
  const cond = `e.status='posted' AND ($1::text IS NULL OR e.date >= $1) AND ($2::text IS NULL OR e.date <= $2) AND ($3::text IS NULL OR e.date < $3)`;
  const rows = await all(`SELECT a.id,a.code,a.name,a.type,a.is_cash,a.cf,a.parent_id,
      COALESCE(SUM(CASE WHEN ${cond} THEN l.debit END),0) AS dr,
      COALESCE(SUM(CASE WHEN ${cond} THEN l.credit END),0) AS cr
    FROM accounts a LEFT JOIN lines l ON l.account_id=a.id LEFT JOIN entries e ON e.id=l.entry_id
    GROUP BY a.id ORDER BY a.code`, [from, to, before]);
  return rows.map(a => { const net = a.dr - a.cr; return { ...a, net, balance: DEBIT_TYPES.includes(a.type) ? net : -net }; });
}

async function ledger(accountId, { from = null, to = null } = {}) {
  const account = await get('SELECT * FROM accounts WHERE id=?', [accountId]);
  if (!account) bad('الحساب غير موجود', 404);
  const sign = DEBIT_TYPES.includes(account.type) ? 1 : -1;
  const [open, lines] = await Promise.all([
    from ? get(`SELECT COALESCE(SUM(l.debit-l.credit),0) AS n FROM lines l JOIN entries e ON e.id=l.entry_id
      WHERE l.account_id=? AND e.status='posted' AND e.date < ?`, [accountId, from]) : { n: 0 },
    all(`SELECT e.id AS entry_id, e.date, e.memo, l.debit, l.credit FROM lines l JOIN entries e ON e.id=l.entry_id
      WHERE l.account_id=$1 AND e.status='posted' AND ($2::text IS NULL OR e.date >= $2) AND ($3::text IS NULL OR e.date <= $3)
      ORDER BY e.date, e.id, l.id`, [accountId, from, to]),
  ]);
  const opening = sign * open.n;
  let bal = opening;
  const rows = lines.map(r => ({ ...r, balance: (bal += sign * (r.debit - r.credit)) }));
  return { account, opening, rows, closing: bal };
}

async function reports({ from = null, to = null } = {}) {
  const [period, asOf] = await Promise.all([balances({ from, to }), balances({ to })]);
  const sec = (list, t) => {
    const rows = list.filter(a => a.type === t && a.balance).map(a => ({ id: a.id, code: a.code, name: a.name, amount: a.balance }));
    return { rows, total: rows.reduce((s, r) => s + r.amount, 0) };
  };
  const revenue = sec(period, 'revenue'), expenses = sec(period, 'expense');
  const assets = sec(asOf, 'asset'), liabilities = sec(asOf, 'liability'), equity = sec(asOf, 'equity');
  const profitToDate = sec(asOf, 'revenue').total - sec(asOf, 'expense').total;
  const trial = asOf.filter(a => a.net).map(a => ({ id: a.id, code: a.code, name: a.name, debit: a.net > 0 ? a.net : 0, credit: a.net < 0 ? -a.net : 0 }));
  return {
    from, to,
    trial: { rows: trial, debit: trial.reduce((s, r) => s + r.debit, 0), credit: trial.reduce((s, r) => s + r.credit, 0) },
    pnl: { revenue, expenses, profit: revenue.total - expenses.total },
    balance: { assets, liabilities, equity, profit: profitToDate, totalLE: liabilities.total + equity.total + profitToDate },
  };
}

// الفواتير: كل فاتورة بتولّد قيدها وحركة مخزونها في معاملة واحدة
// repScope: لو المستخدم مندوب، الفاتورة بتتسجل باسمه هو بس
async function createInvoice({ kind, contact_id, rep_id, date, lines, vat: applyVat = true, due_days }, userId, repScope = null, opts = {}) {
  if (repScope === -1) bad('حسابك مش مربوط بمندوب. كلّم مدير النظام');
  if (repScope) rep_id = repScope;
  if (!['sale', 'purchase'].includes(kind)) bad('نوع الفاتورة غير صحيح');
  const sale = kind === 'sale';
  if (!isDate(date)) bad('التاريخ غير صحيح');
  if (!Array.isArray(lines) || !lines.length) bad('ضيف صنف واحد على الأقل');
  for (const l of lines) if (!isId(l.product_id) || !Number.isInteger(l.qty) || l.qty <= 0 || !isAmount(l.price)) bad('صنف أو كمية أو سعر غير صحيح');
  const c = isId(contact_id) && await get('SELECT * FROM contacts WHERE id=?', [contact_id]);
  if (!c || c.type !== (sale ? 'customer' : 'vendor')) bad(sale ? 'اختار عميل' : 'اختار مورد');
  const days = due_days === undefined || due_days === null || due_days === '' ? c.payment_terms : Number(due_days);
  if (!Number.isInteger(days) || days < 0 || days > 3650) bad('مدة الاستحقاق غير صحيحة');
  const dueDate = addDays(date, days);

  return tx(async () => {
    // قفل الأصناف والمندوب عشان فاتورتين في نفس اللحظة ما يبيعوش نفس الكمية ولا يعدّوا حد المديونية
    const ids = [...new Set(lines.map(l => l.product_id))];
    const prods = new Map((await all('SELECT * FROM products WHERE id = ANY(?) ORDER BY id FOR UPDATE', [ids])).map(p => [p.id, p]));
    let rep = null;
    if (rep_id) {
      rep = isId(rep_id) && await get('SELECT * FROM reps WHERE id=? FOR UPDATE', [rep_id]);
      if (!rep || rep.type !== (sale ? 'sales' : 'purchase')) bad('المندوب غير صحيح');
      if (!rep.active) bad(`المندوب ${rep.name} موقوف`);
    }
    let subtotal = 0, cost = 0;
    const lineCost = [];
    for (const l of lines) {
      const pr = prods.get(l.product_id);
      if (!pr) bad('صنف غير موجود');
      if (sale) {
        if (pr.qty < l.qty) bad(`الكمية المتاحة من "${pr.name}" هي ${pr.qty} فقط`);
        cost += l.qty * pr.cost; pr.qty -= l.qty; lineCost.push(pr.cost);
      } else { // متوسط تكلفة مرجح (بالسعر قبل الضريبة، لأن ضريبة المدخلات بتترد)
        pr.cost = Math.round((pr.qty * pr.cost + l.qty * l.price) / (pr.qty + l.qty)); pr.qty += l.qty; lineCost.push(l.price);
      }
      subtotal += l.qty * l.price;
    }
    if (subtotal <= 0) bad('إجمالي الفاتورة لازم يكون أكبر من صفر');
    if (sale && !opts.bypass) { // قواعد الاعتماد: البيع تحت التكلفة والخصم الكبير
      const reasons = [];
      const belowCost = (await setting('approve_below_cost')) !== '0';
      const pct = await approvalLimit('approve_discount_pct');
      lines.forEach((l, i) => {
        const pr = prods.get(l.product_id);
        if (belowCost && l.price < lineCost[i]) reasons.push(`"${pr.name}" بيتباع بـ ${money(l.price)} أقل من تكلفته ${money(lineCost[i])}`);
        else if (pct !== null && pr.price > 0 && l.price < pr.price * (1 - pct / 100))
          reasons.push(`خصم على "${pr.name}" ${Math.round((1 - l.price / pr.price) * 100)}% أكبر من المسموح (${pct}%)`);
      });
      if (reasons.length) needApproval(reasons);
    }
    const rate = applyVat === false ? 0 : await vatRate();
    const vat = Math.round(subtotal * rate / 100), total = subtotal + vat;
    if (!Number.isSafeInteger(total)) bad('إجمالي الفاتورة كبير جدًا');
    if (rep && rep.credit_limit > 0) { // حد المديونية للمندوب
      const { n: debt } = await get('SELECT COALESCE(SUM(total-paid),0) AS n FROM invoices WHERE rep_id=?', [rep.id]);
      if (debt + total > rep.credit_limit)
        bad(`تجاوز حد المديونية للمندوب ${rep.name}. الحد ${money(rep.credit_limit)}، المديونية الحالية ${money(debt)}، والمتاح ${money(Math.max(0, rep.credit_limit - debt))} فقط`);
    }
    for (const p of prods.values()) await run('UPDATE products SET qty=?, cost=? WHERE id=?', [p.qty, p.cost, p.id]);
    await checkLock(date);
    const number = await nextNumber('invoice_' + kind);
    const { id } = await get(`INSERT INTO invoices (kind,contact_id,rep_id,date,total,subtotal,vat,vat_rate,number,created_at,created_by,due_date)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id`, [kind, c.id, rep ? rep.id : null, date, total, subtotal, vat, rate, number, now(), userId, dueDate]);
    const label = `فاتورة ${sale ? 'مبيعات' : 'مشتريات'} رقم ${number}`;
    const pid = lines.map(l => l.product_id), qty = lines.map(l => l.qty);
    await run('INSERT INTO invoice_lines (invoice_id,product_id,qty,price,cost) SELECT ?, * FROM unnest(?::int[], ?::int[], ?::bigint[], ?::bigint[])',
      [id, pid, qty, lines.map(l => l.price), lineCost]);
    await run('INSERT INTO stock_moves (product_id,date,qty,ref) SELECT p, ?, q, ? FROM unnest(?::int[], ?::int[]) AS t(p, q)',
      [date, label, pid, sale ? qty.map(q => -q) : qty]);
    const A = await roleIds('receivable', 'inventory', 'payable', 'sales', 'cogs', ...(vat ? ['vat_output', 'vat_input'] : []));
    const jl = sale
      ? [{ account_id: A.receivable, debit: total }, { account_id: A.sales, credit: subtotal },
         ...(vat ? [{ account_id: A.vat_output, credit: vat }] : []),
         ...(cost > 0 ? [{ account_id: A.cogs, debit: cost }, { account_id: A.inventory, credit: cost }] : [])]
      : [{ account_id: A.inventory, debit: subtotal }, ...(vat ? [{ account_id: A.vat_input, debit: vat }] : []),
         { account_id: A.payable, credit: total }];
    const entryId = await createEntry({ date, memo: `${label} - ${c.name}`, lines: jl }, userId, 'posted');
    await run('UPDATE invoices SET entry_id=? WHERE id=?', [entryId, id]);
    return id;
  });
}

async function getInvoice(id) {
  const inv = await get(`SELECT i.*, c.name AS contact, c.vat_no AS contact_vat_no, c.phone AS contact_phone, r.name AS rep, u.name AS created_by_name FROM invoices i JOIN contacts c ON c.id=i.contact_id
    LEFT JOIN reps r ON r.id=i.rep_id LEFT JOIN users u ON u.id=i.created_by WHERE i.id=?`, [id]);
  if (!inv) bad('الفاتورة غير موجودة', 404);
  const [lines, payments, returns] = await Promise.all([
    all(`SELECT l.id,l.product_id,l.qty,l.price,p.name,p.sku,
        COALESCE((SELECT SUM(rl.qty) FROM return_lines rl WHERE rl.invoice_line_id=l.id),0)::int AS returned
      FROM invoice_lines l JOIN products p ON p.id=l.product_id WHERE l.invoice_id=? ORDER BY l.id`, [id]),
    all('SELECT amount,date,entry_id,note FROM payments WHERE invoice_id=? ORDER BY id', [id]),
    all('SELECT r.*, u.name AS created_by_name FROM returns r LEFT JOIN users u ON u.id=r.created_by WHERE r.invoice_id=? ORDER BY r.id', [id]),
  ]);
  return { ...inv, lines, payments, returns };
}

const payInvoice = (id, { amount, account_id, date }, userId) => tx(async () => {
  const inv = await get('SELECT * FROM invoices WHERE id=? FOR UPDATE', [id]);
  if (!inv) bad('الفاتورة غير موجودة', 404);
  const rest = inv.total - inv.paid;
  amount = amount ?? rest; date = date || now().slice(0, 10);
  if (!Number.isSafeInteger(amount) || amount <= 0) bad('اكتب مبلغ صحيح');
  if (amount > rest) bad('المبلغ أكبر من الباقي على الفاتورة');
  if (!isDate(date)) bad('التاريخ غير صحيح');
  const A = await roleIds('receivable', 'payable');
  const cash = account_id ? await get('SELECT id FROM accounts WHERE id=? AND is_cash=1', [account_id])
    : await get('SELECT id FROM accounts WHERE is_cash=1 ORDER BY code LIMIT 1');
  if (!cash) bad('اختار حساب نقدية أو بنك');
  const { name } = await get('SELECT name FROM contacts WHERE id=?', [inv.contact_id]);
  const sale = inv.kind === 'sale';
  const entryId = await createEntry({ date, memo: `${sale ? 'تحصيل' : 'سداد'} فاتورة رقم ${inv.number} - ${name}`,
    lines: sale ? [{ account_id: cash.id, debit: amount }, { account_id: A.receivable, credit: amount }]
                : [{ account_id: A.payable, debit: amount }, { account_id: cash.id, credit: amount }] }, userId, 'posted');
  await run('INSERT INTO payments (invoice_id,amount,date,entry_id) VALUES (?,?,?,?)', [inv.id, amount, date, entryId]);
  await run('UPDATE invoices SET paid=paid+? WHERE id=?', [amount, inv.id]);
});

async function createExpense({ date, account_id, pay_account_id, amount, memo }, userId, opts = {}) {
  if (!isDate(date)) bad('التاريخ غير صحيح');
  if (!Number.isSafeInteger(amount) || amount <= 0) bad('اكتب مبلغ صحيح');
  const limit = opts.bypass ? null : await approvalLimit('approve_expense_amount');
  if (limit !== null && amount > limit) needApproval([`المصروف ${money(amount)} أكبر من الحد المسموح ${money(limit)}`]);
  if (!String(memo || '').trim()) bad('اكتب وصف المصروف');
  if (!isId(account_id) || !(await get("SELECT 1 AS x FROM accounts WHERE id=? AND type='expense'", [account_id]))) bad('اختار حساب مصروف');
  if (!isId(pay_account_id) || !(await get('SELECT 1 AS x FROM accounts WHERE id=? AND is_cash=1', [pay_account_id]))) bad('اختار وسيلة الدفع');
  return tx(async () => {
    const entryId = await createEntry({ date, memo: `مصروف: ${String(memo).trim()}`,
      lines: [{ account_id, debit: amount }, { account_id: pay_account_id, credit: amount }] }, userId, 'posted');
    return (await get('INSERT INTO expenses (date,account_id,pay_account_id,amount,memo,entry_id,created_by) VALUES (?,?,?,?,?,?,?) RETURNING id',
      [date, account_id, pay_account_id, amount, String(memo).trim(), entryId, userId])).id;
  });
}

async function dashboard() {
  const today = now().slice(0, 10);
  const [acc, totals, drafts, lowStock, overdue, monthly, recent] = await Promise.all([
    balances(),
    get(`SELECT COALESCE(SUM(CASE WHEN kind='sale' THEN total-paid END),0) AS receivables,
      COALESCE(SUM(CASE WHEN kind='purchase' THEN total-paid END),0) AS payables FROM invoices`),
    get("SELECT COUNT(*) AS n FROM entries WHERE status='draft'"),
    all('SELECT name, qty FROM products WHERE qty<=5 ORDER BY qty LIMIT 8'),
    all(`SELECT i.id, i.number, i.kind, i.date, i.total-i.paid AS rest, c.name AS contact FROM invoices i JOIN contacts c ON c.id=i.contact_id
      WHERE i.total>i.paid AND (?::date - i.date::date) > 30 ORDER BY i.date LIMIT 8`, [today]),
    all(`SELECT substr(e.date,1,7) AS month,
        SUM(CASE WHEN a.type='revenue' THEN l.credit-l.debit ELSE 0 END) AS revenue,
        SUM(CASE WHEN a.type='expense' THEN l.debit-l.credit ELSE 0 END) AS expenses
      FROM entries e JOIN lines l ON l.entry_id=e.id JOIN accounts a ON a.id=l.account_id
      WHERE e.status='posted' GROUP BY 1 ORDER BY 1 DESC LIMIT 6`),
    listEntries(6),
  ]);
  const sum = f => acc.filter(f).reduce((s, a) => s + a.balance, 0);
  const revenue = sum(a => a.type === 'revenue'), expenses = sum(a => a.type === 'expense');
  return {
    revenue, expenses, profit: revenue - expenses, cash: sum(a => a.is_cash),
    cashAccounts: acc.filter(a => a.is_cash).map(a => ({ name: a.name, balance: a.balance })),
    receivables: totals.receivables, payables: totals.payables, drafts: drafts.n, lowStock, overdue,
    monthly: monthly.reverse(),
    expenseByAccount: acc.filter(a => a.type === 'expense' && a.balance > 0).map(a => ({ name: a.name, amount: a.balance })),
    recent,
  };
}

module.exports = { ACC_ROLES, roleIds, nextNumber, setting, vatRate, checkLock, needApproval, approvalLimit, addDays, money, isDate, isAmount, isId, createEntry, getEntry, listEntries, postEntry, deleteDraft, reverseEntry,
  balances, ledger, reports, createInvoice, getInvoice, payInvoice, createExpense, dashboard };
