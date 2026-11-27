// المرتبات: موظفين، سلف، ومسير شهري (مسودة ← ترحيل ← صرف).
// الترحيل: مدين مصروف الرواتب (الإجمالي بعد الاستقطاعات) / دائن سلف الموظفين (المخصوم) / دائن رواتب مستحقة (الصافي)
// الصرف: مدين رواتب مستحقة / دائن الخزنة أو البنك
const { run, all, get, tx, now, bad } = require('./db');
const { createEntry, roleIds, isDate, isId, isAmount, money } = require('./accounting');

const str = v => String(v ?? '').trim();
const isMonth = m => /^\d{4}-(0[1-9]|1[0-2])$/.test(m || '');

// رصيد السلف المفتوح لكل موظف = السلف - اللي اتخصم في مسيرات مرحّلة
const advancesSql = `COALESCE((SELECT SUM(amount) FROM advances WHERE employee_id=e.id),0)
  - COALESCE((SELECT SUM(pl.advance) FROM payroll_lines pl JOIN payroll_runs r ON r.id=pl.run_id WHERE pl.employee_id=e.id AND r.status<>'draft'),0)`;

const listEmployees = () => all(`SELECT e.*, ${advancesSql} AS advance_balance FROM employees e ORDER BY e.active DESC, e.name`);

function employeeBody(b) {
  const name = str(b.name);
  if (!name) bad('اكتب اسم الموظف');
  for (const k of ['salary', 'allowances', 'deductions']) if (!isAmount(b[k] ?? 0)) bad('المرتب أو البدلات أو الاستقطاعات غير صحيحة');
  if (b.hired_at && !isDate(b.hired_at)) bad('تاريخ التعيين غير صحيح');
  return [name, str(b.job), str(b.phone), b.salary || 0, b.allowances || 0, b.deductions || 0, b.active === false ? 0 : 1, b.hired_at || null];
}
const addEmployee = async b => (await get(`INSERT INTO employees (name,job,phone,salary,allowances,deductions,active,hired_at,created_at)
  VALUES (?,?,?,?,?,?,?,?,?) RETURNING id`, [...employeeBody(b), now()])).id;
async function updateEmployee(id, b) {
  const r = await run('UPDATE employees SET name=?, job=?, phone=?, salary=?, allowances=?, deductions=?, active=?, hired_at=? WHERE id=?', [...employeeBody(b), id]);
  if (!r.rowCount) bad('الموظف غير موجود', 404);
}

async function addAdvance({ employee_id, date, amount, pay_account_id, memo }, userId) {
  if (!isDate(date)) bad('التاريخ غير صحيح');
  if (!Number.isSafeInteger(amount) || amount <= 0) bad('اكتب مبلغ صحيح');
  const emp = isId(employee_id) && await get('SELECT * FROM employees WHERE id=?', [employee_id]);
  if (!emp) bad('اختار الموظف');
  const cash = isId(pay_account_id) && await get('SELECT * FROM accounts WHERE id=? AND is_cash=1', [pay_account_id]);
  if (!cash) bad('اختار الخزنة أو البنك');
  return tx(async () => {
    const R = await roleIds('advances');
    const entryId = await createEntry({ date, memo: `سلفة للموظف ${emp.name}${str(memo) ? ' - ' + str(memo) : ''}`,
      lines: [{ account_id: R.advances, debit: amount }, { account_id: cash.id, credit: amount }] }, userId, 'posted');
    return (await get(`INSERT INTO advances (employee_id,date,amount,pay_account_id,memo,entry_id,created_by,created_at)
      VALUES (?,?,?,?,?,?,?,?) RETURNING id`, [emp.id, date, amount, cash.id, str(memo), entryId, userId, now()])).id;
  });
}
const listAdvances = () => all(`SELECT a.*, e.name AS employee, c.name AS pay_account FROM advances a
  JOIN employees e ON e.id=a.employee_id JOIN accounts c ON c.id=a.pay_account_id ORDER BY a.date DESC, a.id DESC LIMIT 300`);

const listRuns = () => all(`SELECT r.*, (SELECT COUNT(*) FROM payroll_lines WHERE run_id=r.id) AS employees,
    (SELECT COALESCE(SUM(net),0) FROM payroll_lines WHERE run_id=r.id) AS net,
    (SELECT COALESCE(SUM(basic+allowances+bonus),0) FROM payroll_lines WHERE run_id=r.id) AS gross
  FROM payroll_runs r ORDER BY r.month DESC`);

async function getRun(id) {
  const run_ = await get('SELECT r.*, a.name AS pay_account FROM payroll_runs r LEFT JOIN accounts a ON a.id=r.pay_account_id WHERE r.id=?', [id]);
  if (!run_) bad('المسير غير موجود', 404);
  const lines = await all(`SELECT pl.*, e.name, e.job, ${advancesSql.replace(/e\.id/g, 'e.id')} AS advance_balance
    FROM payroll_lines pl JOIN employees e ON e.id=pl.employee_id WHERE pl.run_id=? ORDER BY e.name`, [id]);
  return { ...run_, lines };
}

// مسير جديد بياخد كل الموظفين النشطين بمرتباتهم الحالية، ويقترح خصم السلفة كاملة (يتعدل قبل الترحيل)
async function createRun({ month }, userId) {
  if (!isMonth(month)) bad('اختار الشهر');
  return tx(async () => {
    if (await get('SELECT 1 AS x FROM payroll_runs WHERE month=?', [month])) bad('مسير الشهر ده معمول قبل كده');
    const emps = await all(`SELECT e.*, ${advancesSql} AS advance_balance FROM employees e WHERE e.active=1 ORDER BY e.id`);
    if (!emps.length) bad('مفيش موظفين نشطين');
    const { id } = await get('INSERT INTO payroll_runs (month,created_by,created_at) VALUES (?,?,?) RETURNING id', [month, userId, now()]);
    for (const e of emps) {
      const gross = e.salary + e.allowances - e.deductions;
      const advance = Math.max(0, Math.min(e.advance_balance, gross));
      await run(`INSERT INTO payroll_lines (run_id,employee_id,basic,allowances,bonus,deductions,advance,net) VALUES (?,?,?,?,0,?,?,?)`,
        [id, e.id, e.salary, e.allowances, e.deductions, advance, gross - advance]);
    }
    return id;
  });
}

// تعديل سطر في مسير مسودة: مكافأة، استقطاع، خصم سلفة
async function updateLine(runId, lineId, b) {
  return tx(async () => {
    const r = await get('SELECT status FROM payroll_runs WHERE id=? FOR UPDATE', [runId]);
    if (!r) bad('المسير غير موجود', 404);
    if (r.status !== 'draft') bad('المسير اترحّل ومينفعش يتعدل');
    const l = await get(`SELECT pl.*, ${advancesSql} AS advance_balance FROM payroll_lines pl JOIN employees e ON e.id=pl.employee_id
      WHERE pl.id=? AND pl.run_id=?`, [lineId, runId]);
    if (!l) bad('السطر غير موجود', 404);
    const bonus = b.bonus ?? l.bonus, deductions = b.deductions ?? l.deductions, advance = b.advance ?? l.advance;
    if (![bonus, deductions, advance].every(isAmount)) bad('مبلغ غير صحيح');
    if (advance > l.advance_balance) bad(`رصيد سلف الموظف ${money(l.advance_balance)} بس`);
    const net = l.basic + l.allowances + bonus - deductions - advance;
    if (net < 0) bad('الصافي مينفعش يبقى بالسالب');
    await run('UPDATE payroll_lines SET bonus=?, deductions=?, advance=?, net=? WHERE id=?', [bonus, deductions, advance, net, l.id]);
  });
}
const deleteRun = id => tx(async () => {
  const r = await get('SELECT status FROM payroll_runs WHERE id=? FOR UPDATE', [id]);
  if (!r) bad('المسير غير موجود', 404);
  if (r.status !== 'draft') bad('المسير المرحّل مينفعش يتمسح');
  await run('DELETE FROM payroll_lines WHERE run_id=?', [id]);
  await run('DELETE FROM payroll_runs WHERE id=?', [id]);
});

const postRun = (id, userId) => tx(async () => {
  const r = await get('SELECT * FROM payroll_runs WHERE id=? FOR UPDATE', [id]);
  if (!r) bad('المسير غير موجود', 404);
  if (r.status !== 'draft') bad('المسير مرحّل قبل كده');
  const t = await get(`SELECT COALESCE(SUM(basic+allowances+bonus-deductions),0) AS expense, COALESCE(SUM(advance),0) AS advance,
    COALESCE(SUM(net),0) AS net FROM payroll_lines WHERE run_id=?`, [id]);
  if (!t.expense) bad('إجمالي المسير صفر');
  const R = await roleIds('salaries', 'salaries_payable', 'advances');
  const lines = [{ account_id: R.salaries, debit: t.expense }];
  if (t.advance) lines.push({ account_id: R.advances, credit: t.advance });
  if (t.net) lines.push({ account_id: R.salaries_payable, credit: t.net });
  const entryId = await createEntry({ date: `${r.month}-${new Date(+r.month.slice(0, 4), +r.month.slice(5), 0).getDate()}`,
    memo: `مسير رواتب شهر ${r.month}`, lines }, userId, 'posted');
  await run("UPDATE payroll_runs SET status='posted', entry_id=? WHERE id=?", [entryId, id]);
});

const payRun = (id, { pay_account_id, date }, userId) => tx(async () => {
  const r = await get('SELECT * FROM payroll_runs WHERE id=? FOR UPDATE', [id]);
  if (!r) bad('المسير غير موجود', 404);
  if (r.status === 'draft') bad('رحّل المسير الأول');
  if (r.status === 'paid') bad('المسير اتصرف قبل كده');
  if (!isDate(date)) bad('التاريخ غير صحيح');
  const cash = isId(pay_account_id) && await get('SELECT * FROM accounts WHERE id=? AND is_cash=1', [pay_account_id]);
  if (!cash) bad('اختار الخزنة أو البنك');
  const { net } = await get('SELECT COALESCE(SUM(net),0) AS net FROM payroll_lines WHERE run_id=?', [id]);
  let entryId = null;
  if (net) {
    const { n } = await get(`SELECT COALESCE(SUM(l.debit-l.credit),0) AS n FROM lines l JOIN entries e ON e.id=l.entry_id
      WHERE l.account_id=? AND e.status='posted'`, [cash.id]);
    if (net > n) bad(`رصيد "${cash.name}" ${money(n)} بس، والصافي المطلوب ${money(net)}`);
    const R = await roleIds('salaries_payable');
    entryId = await createEntry({ date, memo: `صرف رواتب شهر ${r.month}`,
      lines: [{ account_id: R.salaries_payable, debit: net }, { account_id: cash.id, credit: net }] }, userId, 'posted');
  }
  await run("UPDATE payroll_runs SET status='paid', pay_entry_id=?, pay_account_id=?, paid_at=? WHERE id=?", [entryId, cash.id, date, id]);
});

module.exports = { listEmployees, addEmployee, updateEmployee, addAdvance, listAdvances, listRuns, getRun, createRun, updateLine, deleteRun, postRun, payRun };
