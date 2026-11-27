// تقارير متقدمة: التدفقات النقدية، التغير في حقوق الملكية، أعمار الديون، المندوبون، كشوف الحسابات
const { all, get, now, bad } = require('./db');
const { balances } = require('./accounting');

const today = () => now().slice(0, 10);

// ---------- قائمة التدفقات النقدية (طريقة مباشرة) ----------
// كل قيد مرحّل فيه حساب نقدية: الطرف غير النقدي بيحدد تصنيف التدفق (تشغيلي / استثماري / تمويلي)
async function cashflow({ from = null, to = null } = {}) {
  const [rows, asOf] = await Promise.all([
    all(`SELECT l.debit, l.credit, a.code, a.type, a.cf FROM lines l
      JOIN entries e ON e.id=l.entry_id JOIN accounts a ON a.id=l.account_id
      WHERE e.status='posted' AND a.is_cash=0 AND ($1::text IS NULL OR e.date >= $1) AND ($2::text IS NULL OR e.date <= $2)
        AND l.entry_id IN (SELECT l2.entry_id FROM lines l2 JOIN accounts a2 ON a2.id=l2.account_id WHERE a2.is_cash=1)`, [from, to]),
    balances({ to }),
  ]);
  const t = { customers: 0, suppliers: 0, expenses: 0, otherIn: 0, otherOut: 0, investIn: 0, investOut: 0, finIn: 0, finOut: 0 };
  for (const r of rows) {
    const v = r.credit - r.debit; // موجب = نقدية داخلة
    if (r.cf === 'investing') t[v >= 0 ? 'investIn' : 'investOut'] += v;
    else if (r.cf === 'financing') t[v >= 0 ? 'finIn' : 'finOut'] += v;
    else if (r.code === '1100') t.customers += v;
    else if (r.code === '2010') t.suppliers += v;
    else if (r.type === 'expense') t.expenses += v;
    else t[v >= 0 ? 'otherIn' : 'otherOut'] += v;
  }
  const operating = t.customers + t.suppliers + t.expenses + t.otherIn + t.otherOut;
  const investing = t.investIn + t.investOut, financing = t.finIn + t.finOut;
  const net = operating + investing + financing;
  const closing = asOf.filter(a => a.is_cash).reduce((s, a) => s + a.balance, 0);
  return { ...t, operating, investing, financing, net, opening: closing - net, closing };
}

// ---------- قائمة التغير في حقوق الملكية ----------
async function equity({ from = null, to = null } = {}) {
  const [open, period] = await Promise.all([from ? balances({ before: from }) : [], balances({ from, to })]);
  const profitOf = list => list.reduce((s, a) => s + (a.type === 'revenue' ? a.balance : a.type === 'expense' ? -a.balance : 0), 0);
  const cols = period.filter(a => a.type === 'equity').map(a => {
    const opening = open.find(o => o.id === a.id)?.balance || 0;
    return { name: a.name, opening, additions: a.cr, withdrawals: -a.dr, profit: 0, closing: opening + a.cr - a.dr };
  });
  const rOpen = profitOf(open), rProfit = profitOf(period);
  cols.push({ name: 'الأرباح المحتجزة', opening: rOpen, additions: 0, withdrawals: 0, profit: rProfit, closing: rOpen + rProfit });
  const row = (label, key) => ({ label, values: cols.map(c => c[key]), total: cols.reduce((s, c) => s + c[key], 0) });
  return {
    columns: cols.map(c => c.name),
    rows: [row('الرصيد أول الفترة', 'opening'), row('إضافات رأس المال', 'additions'), row('مسحوبات وتوزيعات', 'withdrawals'),
      row('صافي ربح (خسارة) الفترة', 'profit'), row('الرصيد آخر الفترة', 'closing')],
  };
}

// ---------- أعمار الديون (عملاء / موردون) حسب عمر الفاتورة ----------
const BUCKETS = [30, 60, 90, 120];
async function aged(kind, asOf) {
  asOf = asOf || today();
  const inv = await all(`SELECT i.id, c.id AS contact_id, c.name AS contact,
      i.total - COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.invoice_id=i.id AND p.date <= $2),0) AS rest,
      ($2::date - i.date::date) AS age
    FROM invoices i JOIN contacts c ON c.id=i.contact_id WHERE i.kind=$1 AND i.date <= $2`, [kind, asOf]);
  const map = new Map(), totals = [0, 0, 0, 0, 0];
  for (const i of inv) {
    if (i.rest <= 0) continue;
    const b = BUCKETS.findIndex(x => i.age <= x), idx = b === -1 ? 4 : b;
    if (!map.has(i.contact_id)) map.set(i.contact_id, { id: i.contact_id, contact: i.contact, buckets: [0, 0, 0, 0, 0], total: 0 });
    const row = map.get(i.contact_id);
    row.buckets[idx] += i.rest; row.total += i.rest; totals[idx] += i.rest;
  }
  const rows = [...map.values()].sort((a, b) => b.total - a.total);
  return { asOf, rows, totals, total: totals.reduce((s, v) => s + v, 0) };
}

// ---------- المندوبون ----------
async function repList() {
  const rows = await all(`SELECT r.*, COUNT(i.id) AS invoices, COALESCE(SUM(i.total),0) AS invoiced, COALESCE(SUM(i.paid),0) AS paid
    FROM reps r LEFT JOIN invoices i ON i.rep_id=r.id GROUP BY r.id ORDER BY r.active DESC, r.name`);
  return rows.map(r => {
    const balance = r.invoiced - r.paid;
    return { ...r, balance, available: r.credit_limit ? Math.max(0, r.credit_limit - balance) : null,
      usage: r.credit_limit ? Math.round((balance / r.credit_limit) * 100) : null };
  });
}

// تقرير مندوب: المديونية لكل شركة مقسمة على شهر الفاتورة، وحركة المديونية شهر بشهر
async function repReport(id) {
  const [reps, invoices, payments] = await Promise.all([
    repList(),
    all(`SELECT i.id, i.date, i.total, i.paid, i.total-i.paid AS rest, c.id AS contact_id, c.name AS contact
      FROM invoices i JOIN contacts c ON c.id=i.contact_id WHERE i.rep_id=? ORDER BY i.date, i.id`, [id]),
    all('SELECT p.amount, p.date FROM payments p JOIN invoices i ON i.id=p.invoice_id WHERE i.rep_id=?', [id]),
  ]);
  const rep = reps.find(r => r.id === id);
  if (!rep) bad('المندوب غير موجود', 404);

  // المديونية القائمة حسب شهر الفاتورة (عمر الدين)
  const months = [...new Set(invoices.filter(i => i.rest > 0).map(i => i.date.slice(0, 7)))].sort();
  const map = new Map();
  for (const i of invoices) {
    if (!map.has(i.contact_id)) map.set(i.contact_id, { id: i.contact_id, contact: i.contact, invoiced: 0, paid: 0, balance: 0, byMonth: {} });
    const row = map.get(i.contact_id), m = i.date.slice(0, 7);
    row.invoiced += i.total; row.paid += i.paid; row.balance += i.rest;
    if (i.rest > 0) row.byMonth[m] = (row.byMonth[m] || 0) + i.rest;
  }
  const byContact = [...map.values()].sort((a, b) => b.balance - a.balance);
  const monthTotals = Object.fromEntries(months.map(m => [m, byContact.reduce((s, c) => s + (c.byMonth[m] || 0), 0)]));

  // حركة المديونية: رصيد مرحّل + فواتير الشهر - المحصّل في الشهر = رصيد يترحّل للشهر اللي بعده
  const roll = [];
  if (invoices.length) {
    const add = (o, k, v) => { o[k] = (o[k] || 0) + v; };
    const inv = {}, pay = {};
    invoices.forEach(i => add(inv, i.date.slice(0, 7), i.total));
    payments.forEach(p => add(pay, p.date.slice(0, 7), p.amount));
    const last = [today().slice(0, 7), ...Object.keys(inv), ...Object.keys(pay)].sort().pop();
    let [y, m] = invoices[0].date.slice(0, 7).split('-').map(Number), carried = 0;
    for (let k = 0; k < 240; k++) {
      const key = `${y}-${String(m).padStart(2, '0')}`;
      const closing = carried + (inv[key] || 0) - (pay[key] || 0);
      roll.push({ month: key, opening: carried, invoiced: inv[key] || 0, collected: pay[key] || 0, closing });
      carried = closing;
      if (key >= last) break;
      if (++m > 12) { m = 1; y++; }
    }
  }
  return { rep, months, byContact, monthTotals, roll, invoices };
}

// ---------- كشف حساب عميل / مورد ----------
// repScope: المندوب بيشوف فواتيره هو بس مع العميل
async function contactStatement(id, { from = null, to = null } = {}, repScope = null) {
  const [contact, inv, pay] = await Promise.all([
    get('SELECT * FROM contacts WHERE id=?', [id]),
    all(`SELECT i.date, i.number AS ref, i.total AS amount, 'invoice' AS kind, r.name AS rep, i.note FROM invoices i
      LEFT JOIN reps r ON r.id=i.rep_id WHERE i.contact_id=$1 AND ($2::int IS NULL OR i.rep_id=$2)`, [id, repScope]),
    all(`SELECT p.date, i.number AS ref, p.amount, 'payment' AS kind, NULL AS rep, p.note FROM payments p
      JOIN invoices i ON i.id=p.invoice_id WHERE i.contact_id=$1 AND ($2::int IS NULL OR i.rep_id=$2)`, [id, repScope]),
  ]);
  if (!contact) bad('الجهة غير موجودة', 404);
  const items = [...inv, ...pay].sort((a, b) => a.date.localeCompare(b.date) || (a.kind === b.kind ? a.ref - b.ref : a.kind === 'invoice' ? -1 : 1));
  let bal = 0, opening = 0;
  const rows = [];
  for (const x of items) {
    bal += x.kind === 'invoice' ? x.amount : -x.amount;
    if (from && x.date < from) { opening = bal; continue; }
    if (to && x.date > to) break;
    rows.push({ ...x, debit: x.kind === 'invoice' ? x.amount : 0, credit: x.kind === 'payment' ? x.amount : 0, balance: bal });
  }
  return { contact, opening, rows, closing: rows.length ? rows[rows.length - 1].balance : opening };
}

module.exports = { cashflow, equity, aged, repList, repReport, contactStatement };
