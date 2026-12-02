// نسب (عمولات) المناديب والموظفين: النسبة بيحددها المستخدم، وكل عمولة بتتسجل بقيد تلقائي
// الاستحقاق: مدين مصروف العمولات / دائن عمولات مستحقة.  الصرف: مدين عمولات مستحقة / دائن الخزنة أو البنك
const { run, all, get, tx, now, bad } = require('./db');
const { createEntry, roleIds, isDate, isId, money, setting } = require('./accounting');

const str = v => String(v ?? '').trim();
const isMonth = m => /^\d{4}-(0[1-9]|1[0-2])$/.test(m || '');
const lastDay = m => `${m}-${String(new Date(+m.slice(0, 4), +m.slice(5, 7), 0).getDate()).padStart(2, '0')}`;
const entryDate = m => { const d = lastDay(m), t = now().slice(0, 10); return d < t ? d : t; };
const pctOk = p => Number.isFinite(p) && p >= 0 && p <= 100;

// وعاء عمولة المندوب في شهر: صافي فواتيره (قبل الضريبة وبعد المرتجعات) أو اللي اتحصّل من فواتيره
async function repBase(rep, month) {
  if (rep.commission_base === 'collections')
    return (await get(`SELECT COALESCE(SUM(p.amount),0) AS v FROM payments p JOIN invoices i ON i.id=p.invoice_id
      WHERE i.rep_id=? AND substr(p.date,1,7)=?`, [rep.id, month])).v;
  const inv = (await get(`SELECT COALESCE(SUM(COALESCE(subtotal,total)),0) AS v FROM invoices WHERE rep_id=? AND substr(date,1,7)=?`, [rep.id, month])).v;
  const ret = (await get(`SELECT COALESCE(SUM(r.subtotal),0) AS v FROM returns r JOIN invoices i ON i.id=r.invoice_id
    WHERE i.rep_id=? AND substr(r.date,1,7)=?`, [rep.id, month])).v;
  return Math.max(0, inv - ret);
}

async function rates() {
  const [reps, employees] = await Promise.all([
    all('SELECT id, name, type, commission_pct, commission_base, active FROM reps ORDER BY active DESC, name'),
    all('SELECT id, name, job, commission_pct, active FROM employees ORDER BY active DESC, name'),
  ]);
  return { reps, employees, auto: (await setting('commission_auto')) === '1' };
}
async function saveRates(b) {
  await tx(async () => {
    for (const r of Array.isArray(b.reps) ? b.reps : []) {
      const p = Number(r.pct);
      if (!isId(r.id) || !pctOk(p)) bad('نسبة غير صحيحة (من 0 لـ 100)');
      await run('UPDATE reps SET commission_pct=?, commission_base=? WHERE id=?', [p, r.base === 'collections' ? 'collections' : 'sales', r.id]);
    }
    for (const e of Array.isArray(b.employees) ? b.employees : []) {
      const p = Number(e.pct);
      if (!isId(e.id) || !pctOk(p)) bad('نسبة غير صحيحة (من 0 لـ 100)');
      await run('UPDATE employees SET commission_pct=? WHERE id=?', [p, e.id]);
    }
    if (b.auto !== undefined) await run("INSERT INTO settings (key,value) VALUES ('commission_auto',?) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value", [b.auto ? '1' : '0']);
  });
}

// معاينة عمولات المناديب لشهر قبل التسجيل
async function preview(month) {
  if (!isMonth(month)) bad('اختار الشهر');
  const reps = await all('SELECT * FROM reps WHERE active=1 AND commission_pct > 0 ORDER BY name');
  const done = new Set((await all("SELECT person_id FROM commissions WHERE kind='rep' AND month=?", [month])).map(r => r.person_id));
  const out = [];
  for (const r of reps) {
    const base = await repBase(r, month);
    out.push({ id: r.id, name: r.name, type: r.type, base_type: r.commission_base, base, pct: r.commission_pct,
      amount: Math.round(base * r.commission_pct / 100), recorded: done.has(r.id) });
  }
  return out;
}

async function record({ kind, person, month, base, pct, amount, note }, userId) {
  const R = await roleIds('commission_exp', 'commission_payable');
  const who = kind === 'rep' ? 'المندوب' : 'الموظف';
  const memo = `عمولة ${who} ${person.name} عن شهر ${month}` + (pct ? ` (${pct}% من ${money(base)})` : '') + (note ? ` - ${note}` : '');
  const entryId = await createEntry({ date: entryDate(month), memo, ref: `COM-${kind}-${person.id}-${month}`,
    lines: [{ account_id: R.commission_exp, debit: amount }, { account_id: R.commission_payable, credit: amount }] }, userId, 'posted');
  return (await get(`INSERT INTO commissions (kind,person_id,person_name,month,base,pct,amount,note,entry_id,created_by,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?) RETURNING id`, [kind, person.id, person.name, month, base, pct, amount, note || null, entryId, userId, now()])).id;
}

// تسجيل عمولات كل المناديب لشهر (اللي اتسجل قبل كده مبيتكررش)
async function calcReps(month, userId) {
  const rows = await preview(month);
  let n = 0, total = 0;
  for (const r of rows) {
    if (r.recorded || r.amount <= 0) continue;
    await tx(() => record({ kind: 'rep', person: r, month, base: r.base, pct: r.pct, amount: r.amount }, userId));
    n++; total += r.amount;
  }
  return { count: n, total };
}

// عمولة يدوية لموظف أو مندوب: يا نسبة من مبلغ، يا مبلغ ثابت
async function addCommission(b, userId) {
  const kind = b.kind === 'rep' ? 'rep' : 'employee';
  if (!isMonth(b.month)) bad('اختار الشهر');
  const person = isId(+b.person_id) && await get(`SELECT id, name FROM ${kind === 'rep' ? 'reps' : 'employees'} WHERE id=?`, [+b.person_id]);
  if (!person) bad(kind === 'rep' ? 'اختار المندوب' : 'اختار الموظف');
  const base = b.base || 0, pct = Number(b.pct || 0);
  if (!Number.isSafeInteger(base) || base < 0) bad('المبلغ اللي هتتحسب عليه النسبة غير صحيح');
  if (!pctOk(pct)) bad('النسبة غير صحيحة');
  const amount = pct ? Math.round(base * pct / 100) : b.amount;
  if (!Number.isSafeInteger(amount) || amount <= 0) bad('اكتب المبلغ والنسبة، أو مبلغ العمولة مباشرة');
  return tx(() => record({ kind, person, month: b.month, base, pct, amount, note: str(b.note) }, userId));
}

const list = month => all(`SELECT c.*, a.name AS pay_account FROM commissions c LEFT JOIN accounts a ON a.id=c.pay_account_id
  WHERE ($1::text IS NULL OR c.month=$1) ORDER BY c.month DESC, c.id DESC LIMIT 500`, [month || null]);

const pay = (id, { pay_account_id, date }, userId) => tx(async () => {
  const c = await get('SELECT * FROM commissions WHERE id=? FOR UPDATE', [id]);
  if (!c) bad('العمولة غير موجودة', 404);
  if (c.paid) bad('العمولة دي اتصرفت قبل كده');
  if (!isDate(date)) bad('التاريخ غير صحيح');
  const cash = isId(+pay_account_id) && await get('SELECT * FROM accounts WHERE id=? AND is_cash=1', [+pay_account_id]);
  if (!cash) bad('اختار الخزنة أو البنك');
  const { n } = await get(`SELECT COALESCE(SUM(l.debit-l.credit),0) AS n FROM lines l JOIN entries e ON e.id=l.entry_id WHERE l.account_id=? AND e.status='posted'`, [cash.id]);
  if (c.amount > n) bad(`رصيد "${cash.name}" ${money(n)} بس`);
  const R = await roleIds('commission_payable');
  const entryId = await createEntry({ date, memo: `صرف عمولة ${c.person_name} عن شهر ${c.month}`,
    lines: [{ account_id: R.commission_payable, debit: c.amount }, { account_id: cash.id, credit: c.amount }] }, userId, 'posted');
  await run('UPDATE commissions SET paid=1, pay_entry_id=?, pay_account_id=?, paid_at=? WHERE id=?', [entryId, cash.id, date, id]);
});

const remove = (id, userId) => tx(async () => {
  const c = await get('SELECT * FROM commissions WHERE id=? FOR UPDATE', [id]);
  if (!c) bad('العمولة غير موجودة', 404);
  if (c.paid) bad('العمولة اتصرفت، ومينفعش تتلغي');
  if (c.entry_id) await require('./assets').reverseRaw(c.entry_id, userId, `إلغاء عمولة ${c.person_name} عن شهر ${c.month}`);
  await run('DELETE FROM commissions WHERE id=?', [id]);
});

// تلقائي: أول الشهر بتتسجل عمولات المناديب عن الشهر اللي فات (لو المستخدم مفعّلها)
async function autoReps() {
  if ((await setting('commission_auto')) !== '1') return 0;
  const d = new Date(); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() - 1);
  const month = d.toISOString().slice(0, 7);
  const admin = await get("SELECT id FROM users WHERE role='admin' AND active=1 ORDER BY id LIMIT 1");
  return (await calcReps(month, admin?.id || null)).count;
}

module.exports = { rates, saveRates, preview, calcReps, addCommission, list, pay, remove, autoReps };
