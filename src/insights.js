// تحليلات المالك: الربحية، المؤشرات المالية، متابعة التحصيل، التنبيهات، وطلبات الاعتماد.
const { run, all, get, tx, now, bad } = require('./db');
const acc = require('./accounting');

const range = ({ from = null, to = null } = {}) => [from, to];
const inRange = col => `($1::text IS NULL OR ${col} >= $1) AND ($2::text IS NULL OR ${col} <= $2)`;

// ---------- الربحية: لكل صنف وعميل ومندوب (المبيعات - المرتجعات - التكلفة) ----------
async function profitability(q) {
  const rows = await all(`
    WITH s AS (
      SELECT i.contact_id, i.rep_id, l.product_id, l.qty, l.qty*l.price AS revenue, l.qty*COALESCE(l.cost, p.cost) AS cost
      FROM invoice_lines l JOIN invoices i ON i.id=l.invoice_id JOIN products p ON p.id=l.product_id
      WHERE i.kind='sale' AND ${inRange('i.date')}
      UNION ALL
      SELECT i.contact_id, i.rep_id, rl.product_id, -rl.qty, -rl.qty*rl.price, -rl.qty*rl.cost
      FROM return_lines rl JOIN returns r ON r.id=rl.return_id JOIN invoices i ON i.id=r.invoice_id
      WHERE i.kind='sale' AND ${inRange('r.date')})
    SELECT s.*, p.name AS product, p.sku, c.name AS contact, rp.name AS rep FROM s
    JOIN products p ON p.id=s.product_id JOIN contacts c ON c.id=s.contact_id LEFT JOIN reps rp ON rp.id=s.rep_id`, range(q));
  const group = (key, label) => {
    const m = new Map();
    for (const r of rows) {
      const k = r[key] ?? 0;
      if (!m.has(k)) m.set(k, { id: k, name: label(r), qty: 0, revenue: 0, cost: 0 });
      const g = m.get(k); g.qty += r.qty; g.revenue += r.revenue; g.cost += r.cost;
    }
    return [...m.values()].map(g => ({ ...g, profit: g.revenue - g.cost, margin: g.revenue ? Math.round((g.revenue - g.cost) / g.revenue * 1000) / 10 : 0 }))
      .sort((a, b) => b.profit - a.profit);
  };
  const products = group('product_id', r => `${r.sku} - ${r.product}`);
  const total = products.reduce((t, g) => ({ revenue: t.revenue + g.revenue, cost: t.cost + g.cost }), { revenue: 0, cost: 0 });
  return { products, customers: group('contact_id', r => r.contact), reps: group('rep_id', r => r.rep || 'بدون مندوب'),
    total: { ...total, profit: total.revenue - total.cost, margin: total.revenue ? Math.round((total.revenue - total.cost) / total.revenue * 1000) / 10 : 0 } };
}

// ---------- المؤشرات المالية ----------
async function ratios(q, base) {
  const R = await acc.roleIds('receivable', 'payable', 'inventory', 'sales', 'cogs', 'vat_input', 'advances');
  const asOf = await acc.balances({ to: q.to });
  const bal = id => asOf.find(a => a.id === id)?.balance || 0;
  const cash = asOf.filter(a => a.is_cash).reduce((s, a) => s + a.balance, 0);
  const ar = bal(R.receivable), inv = bal(R.inventory), ap = bal(R.payable);
  const current = cash + ar + inv + bal(R.vat_input) + bal(R.advances); // الأصول المتداولة (تقريبي)
  const liab = base.balance.liabilities.total, assets = base.balance.assets.total;
  const equity = base.balance.equity.total + base.balance.profit;
  const period = await acc.balances(q);
  const pb = id => period.find(a => a.id === id)?.balance || 0;
  const sales = pb(R.sales), cogs = pb(R.cogs), net = base.pnl.profit;
  const days = q.from && q.to ? Math.max(1, (Date.parse(q.to) - Date.parse(q.from)) / 86400000 + 1) : 365;
  const div = (a, b) => (b ? a / b : null);
  return {
    days, cash, ar, inv, ap, current, liab, assets, equity, sales, cogs, net,
    list: [
      { key: 'current', label: 'نسبة التداول', value: div(current, liab), fmt: 'x', good: v => v >= 1.5, ok: v => v >= 1,
        hint: 'الأصول المتداولة ÷ الالتزامات. فوق 1.5 مريح، تحت 1 يعني ممكن تتعب في سداد التزاماتك.' },
      { key: 'quick', label: 'نسبة السيولة السريعة', value: div(cash + ar, liab), fmt: 'x', good: v => v >= 1, ok: v => v >= 0.7,
        hint: '(النقدية + العملاء) ÷ الالتزامات، من غير المخزون. فوق 1 يعني تقدر تسدد من غير ما تبيع مخزون.' },
      { key: 'cashr', label: 'نسبة النقدية', value: div(cash, liab), fmt: 'x', good: v => v >= 0.5, ok: v => v >= 0.2,
        hint: 'النقدية ÷ الالتزامات. قد إيه الفلوس السايلة تغطي اللي عليك.' },
      { key: 'gross', label: 'هامش مجمل الربح', value: div(sales - cogs, sales), fmt: '%', good: v => v >= 0.3, ok: v => v >= 0.15,
        hint: '(المبيعات - تكلفة البضاعة) ÷ المبيعات. ده مكسبك من البضاعة قبل المصروفات.' },
      { key: 'netm', label: 'هامش صافي الربح', value: div(net, sales), fmt: '%', good: v => v >= 0.1, ok: v => v >= 0.03,
        hint: 'صافي الربح ÷ المبيعات. اللي بيفضل لك من كل 100 بعد كل المصروفات.' },
      { key: 'roe', label: 'العائد على حقوق الملكية', value: div(net, equity), fmt: '%', good: v => v >= 0.15, ok: v => v >= 0.05,
        hint: 'صافي الربح ÷ حقوق الملكية. الفلوس اللي حاططها في الشركة بتكسب كام في الفترة.' },
      { key: 'debt', label: 'نسبة المديونية', value: div(liab, assets), fmt: '%', good: v => v <= 0.5, ok: v => v <= 0.7, lowerBetter: true,
        hint: 'الالتزامات ÷ الأصول. كل ما تقل كل ما الشركة أأمن.' },
      { key: 'dso', label: 'متوسط أيام التحصيل', value: div(ar * days, sales), fmt: 'd', good: v => v <= 45, ok: v => v <= 75, lowerBetter: true,
        hint: 'العميل بياخد كام يوم في المتوسط عشان يدفع. كل ما يقل كل ما فلوسك ترجع أسرع.' },
      { key: 'dio', label: 'متوسط أيام بقاء المخزون', value: div(inv * days, cogs), fmt: 'd', good: v => v <= 60, ok: v => v <= 120, lowerBetter: true,
        hint: 'البضاعة بتقعد في المخزن كام يوم قبل ما تتباع. الرقم الكبير يعني فلوس متجمدة.' },
      { key: 'dpo', label: 'متوسط أيام السداد للموردين', value: div(ap * days, cogs), fmt: 'd', good: () => true, ok: () => true,
        hint: 'بتاخد كام يوم عشان تدفع للموردين. لو أكبر من أيام التحصيل يبقى الموردين بيمولوك.' },
    ].map(({ good, ok, ...r }) => ({ ...r, value: r.value === null ? null : Math.round(r.value * 1000) / 1000,
      level: r.value === null ? 'none' : good(r.value) ? 'good' : ok(r.value) ? 'ok' : 'bad' })),
  };
}

// ---------- متابعة التحصيل والسداد ----------
async function collections(kind = 'sale', repScope = null) {
  const today = now().slice(0, 10);
  return all(`SELECT i.id, i.number, i.date, i.due_date, i.total, i.paid, i.total-i.paid AS rest, c.id AS contact_id, c.name AS contact, c.phone,
      r.name AS rep, ($1::date - COALESCE(i.due_date, i.date)::date) AS late
    FROM invoices i JOIN contacts c ON c.id=i.contact_id LEFT JOIN reps r ON r.id=i.rep_id
    WHERE i.kind=$2 AND i.total > i.paid AND ($3::int IS NULL OR i.rep_id=$3)
    ORDER BY COALESCE(i.due_date, i.date), i.id`, [today, kind, repScope]);
}

// ---------- تنبيهات المالك ----------
async function alerts() {
  const today = now().slice(0, 10), week = acc.addDays(today, -7);
  const out = [];
  const add = (level, title, detail, link) => out.push({ level, title, detail, link });
  const fmt = acc.money;

  const od = await get(`SELECT COUNT(*) AS n, COALESCE(SUM(total-paid),0) AS amt, COALESCE(MAX($1::date - due_date::date),0) AS maxlate
    FROM invoices WHERE kind='sale' AND total>paid AND due_date::date < $1::date`, [today]);
  if (od.n) add(od.maxlate > 60 ? 'bad' : 'warn', `${od.n} فاتورة مبيعات متأخرة التحصيل`, `إجمالي ${fmt(od.amt)} · أقدم واحدة متأخرة ${od.maxlate} يوم`, '/collections');
  const due = await get(`SELECT COUNT(*) AS n, COALESCE(SUM(total-paid),0) AS amt FROM invoices WHERE kind='purchase' AND total>paid AND due_date <= $1`, [acc.addDays(today, 7)]);
  if (due.n) add('warn', `${due.n} فاتورة مورد مستحقة خلال أسبوع`, `إجمالي ${fmt(due.amt)}`, '/collections?kind=purchase');

  for (const r of await all(`SELECT r.name, r.credit_limit, COALESCE(SUM(i.total-i.paid),0) AS bal FROM reps r JOIN invoices i ON i.rep_id=r.id
      WHERE r.credit_limit>0 AND i.kind='sale' GROUP BY r.id HAVING COALESCE(SUM(i.total-i.paid),0) >= r.credit_limit*0.9`))
    add(r.bal >= r.credit_limit ? 'bad' : 'warn', `المندوب ${r.name} ${r.bal >= r.credit_limit ? 'وصل' : 'قرب من'} حد المديونية`, `${fmt(r.bal)} من ${fmt(r.credit_limit)}`, '/reps');

  const low = await all('SELECT name, qty, min_qty FROM products WHERE qty <= GREATEST(min_qty, 0) ORDER BY qty LIMIT 20');
  if (low.length) add(low.some(p => p.qty <= 0) ? 'bad' : 'warn', `${low.length} صنف خلص أو تحت حد الطلب`, low.slice(0, 5).map(p => `${p.name} (${p.qty})`).join('، '), '/inventory');

  const below = await all(`SELECT i.number, p.name, l.price, l.cost FROM invoice_lines l JOIN invoices i ON i.id=l.invoice_id JOIN products p ON p.id=l.product_id
    WHERE i.kind='sale' AND l.cost IS NOT NULL AND l.price < l.cost AND i.date >= $1 ORDER BY i.id DESC LIMIT 10`, [week]);
  if (below.length) add('bad', `${below.length} بيع تحت التكلفة في آخر أسبوع`, below.slice(0, 3).map(b => `فاتورة ${b.number}: ${b.name}`).join('، '), '/sales');

  const rets = await get(`SELECT COUNT(*) AS n, COALESCE(SUM(r.total),0) AS amt, COUNT(*) FILTER (WHERE i.returned >= i.total) AS cancels
    FROM returns r JOIN invoices i ON i.id=r.invoice_id WHERE r.date >= $1`, [week]);
  if (rets.n) add(rets.cancels ? 'warn' : 'info', `${rets.n} مرتجع${rets.cancels ? ` (منهم ${rets.cancels} إلغاء فاتورة)` : ''} في آخر أسبوع`, `بقيمة ${fmt(rets.amt)}`, '/sales');

  const neg = await all(`SELECT a.name, SUM(l.debit-l.credit) AS bal FROM accounts a JOIN lines l ON l.account_id=a.id JOIN entries e ON e.id=l.entry_id
    WHERE a.is_cash=1 AND e.status='posted' GROUP BY a.id HAVING SUM(l.debit-l.credit) < 0`);
  for (const n of neg) add('bad', `رصيد "${n.name}" بالسالب`, fmt(n.bal), '/treasury');

  const fails = await get(`SELECT COUNT(*) AS n, string_agg(DISTINCT user_name, '، ') AS who FROM audit_log WHERE path LIKE '/api/login%' AND status >= 400 AND at >= $1`,
    [new Date(Date.now() - 86400000).toISOString()]);
  if (fails.n >= 3) add('bad', `${fails.n} محاولة دخول فاشلة في آخر 24 ساعة`, `على: ${fails.who || '-'}`, '/audit');

  // شغل بعد مواعيد العمل (بتوقيت الجهاز اللي عليه السيرفر)
  const ws = Number((await acc.setting('work_start')) ?? 8), we = Number((await acc.setting('work_end')) ?? 20);
  const late = (await all(`SELECT at, user_name, path FROM audit_log WHERE method <> 'GET' AND status < 400 AND path NOT LIKE '/api/login%' AND at >= $1 ORDER BY id DESC LIMIT 300`,
    [new Date(Date.now() - 7 * 86400000).toISOString()])).filter(l => { const h = new Date(l.at).getHours(); return h < ws || h >= we; });
  if (late.length) add('warn', `${late.length} عملية اتعملت بعد مواعيد العمل في آخر أسبوع`, [...new Set(late.map(l => l.user_name))].join('، '), '/audit');

  const ap = await get("SELECT COUNT(*) AS n FROM approvals WHERE status='pending'");
  if (ap.n) add('warn', `${ap.n} طلب اعتماد مستني موافقتك`, '', '/approvals');
  const cnt = await get("SELECT COUNT(*) AS n FROM stock_counts WHERE status='submitted'");
  if (cnt.n) add('warn', 'جرد مخزون مستني اعتمادك', '', '/inventory');
  const rec = await all('SELECT name, last_error FROM recurring WHERE active=1 AND last_error IS NOT NULL');
  for (const x of rec) add('bad', `القيد المتكرر "${x.name}" ماتسجلش`, x.last_error, '/recurring');
  const unclosed = await all(`SELECT a.name FROM accounts a WHERE a.is_cash=1 AND EXISTS (SELECT 1 FROM cash_closings k WHERE k.cash_account_id=a.id)
    AND NOT EXISTS (SELECT 1 FROM cash_closings k WHERE k.cash_account_id=a.id AND k.date >= $1)`, [acc.addDays(today, -1)]);
  if (unclosed.length) add('info', 'خزن ماتقفلتش امبارح', unclosed.map(u => u.name).join('، '), '/treasury');
  const diffs = await get(`SELECT COUNT(*) AS n, COALESCE(SUM(difference),0) AS amt FROM cash_closings WHERE difference < 0 AND date >= $1`, [week]);
  if (diffs.n) add('bad', `${diffs.n} عجز في جرد الخزن في آخر أسبوع`, `إجمالي ${fmt(-diffs.amt)}`, '/treasury');
  const drafts = await get("SELECT COUNT(*) AS n FROM entries WHERE status='draft'");
  if (drafts.n) add('info', `${drafts.n} قيد مسودة لسه مترحّلش`, '', '/entries');
  const order = { bad: 0, warn: 1, info: 2 };
  return out.sort((a, b) => order[a.level] - order[b.level]);
}

// ---------- طلبات الاعتماد ----------
const KINDS = {
  invoice: { perm: b => `${b.kind === 'purchase' ? 'purchases' : 'sales'}.create`, label: b => `فاتورة ${b.kind === 'purchase' ? 'مشتريات' : 'مبيعات'}` },
  voucher: { perm: () => 'treasury.manage', label: b => (b.kind === 'transfer' ? 'تحويل خزينة' : 'سند صرف') },
  expense: { perm: () => 'expenses.manage', label: () => 'مصروف' },
};
async function exec(kind, payload, userId, repScope, bypass) {
  const opts = { bypass };
  if (kind === 'invoice') return acc.createInvoice(payload, userId, repScope, opts);
  if (kind === 'voucher') return require('./treasury').createVoucher(payload, userId, opts);
  if (kind === 'expense') return acc.createExpense(payload, userId, opts);
  bad('نوع طلب غير معروف');
}
async function describe(kind, b) {
  const party = b.contact_id ? (await get('SELECT name FROM contacts WHERE id=?', [b.contact_id]))?.name : null;
  const other = b.other_account_id || b.account_id ? (await get('SELECT name FROM accounts WHERE id=?', [b.other_account_id || b.account_id]))?.name : null;
  const amount = kind === 'invoice' ? (b.lines || []).reduce((s, l) => s + l.qty * l.price, 0) : b.amount;
  return { amount, summary: `${KINDS[kind].label(b)}${party ? ' - ' + party : other ? ' - ' + other : ''}${b.memo ? ' - ' + b.memo : ''} بتاريخ ${b.date}` };
}
async function requestApproval({ kind, payload, reasons }, req) {
  if (!KINDS[kind] || !payload || typeof payload !== 'object') bad('طلب غير صحيح');
  if (!req.user.perms.has(KINDS[kind].perm(payload))) bad('مش مسموح لك بالعملية دي', 403);
  if (kind === 'invoice' && req.user.repScope) payload.rep_id = req.user.repScope;
  const d = await describe(kind, payload);
  return (await get(`INSERT INTO approvals (kind,payload,summary,reasons,amount,requested_by,requested_at) VALUES (?,?,?,?,?,?,?) RETURNING id`,
    [kind, JSON.stringify(payload), d.summary, (Array.isArray(reasons) ? reasons : []).join('\n'), d.amount, req.userId, now()])).id;
}
const listApprovals = userId => all(`SELECT a.*, u.name AS requested_by_name, d.name AS decided_by_name FROM approvals a
  LEFT JOIN users u ON u.id=a.requested_by LEFT JOIN users d ON d.id=a.decided_by
  WHERE ($1::int IS NULL OR a.requested_by=$1) ORDER BY (a.status='pending') DESC, a.id DESC LIMIT 300`, [userId]);
async function decide(id, approve, note, userId) {
  const a = await get('SELECT * FROM approvals WHERE id=?', [id]);
  if (!a) bad('الطلب غير موجود', 404);
  if (a.status !== 'pending') bad('الطلب ده اتقرر فيه قبل كده');
  if (!approve) {
    await run("UPDATE approvals SET status='rejected', decided_by=?, decided_at=?, note=? WHERE id=?", [userId, now(), String(note || ''), id]);
    return { ok: true };
  }
  const u = await get('SELECT rep_id, role FROM users WHERE id=?', [a.requested_by]);
  const repScope = u && ['sales_rep', 'purchase_rep'].includes(u.role) ? (u.rep_id || -1) : null;
  // بتتنفذ باسم اللي طلبها، ومن غير قواعد الاعتماد (المدير وافق)
  const resultId = await exec(a.kind, JSON.parse(a.payload), a.requested_by, repScope, true);
  await run("UPDATE approvals SET status='approved', decided_by=?, decided_at=?, note=?, result_id=? WHERE id=?", [userId, now(), String(note || ''), resultId, id]);
  return { ok: true, result_id: resultId };
}

module.exports = { profitability, ratios, collections, alerts, requestApproval, listApprovals, decide, exec };
