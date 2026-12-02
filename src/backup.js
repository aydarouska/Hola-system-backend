// النسخ الاحتياطي: نسخة كاملة كل يوم تلقائيًا في فولدر backend/backups (بيحتفظ بآخر 30 نسخة)،
// وتنزيل نسخة من الإعدادات، والاسترجاع من سطر الأوامر (scripts/restore.js).
const fs = require('node:fs');
const path = require('node:path');
const { pool, all, run, tx, now, bad, tenant, syncLogins } = require('./db');

// بالترتيب ده عشان كل جدول ييجي بعد الجداول اللي بيشاور عليها
const TABLES = ['reps', 'users', 'settings', 'accounts', 'entries', 'lines', 'contacts', 'products', 'invoices', 'invoice_lines', 'payments',
  'stock_moves', 'expenses', 'vouchers', 'employees', 'advances', 'payroll_runs', 'payroll_lines', 'returns', 'return_lines', 'counters', 'audit_log', 'approvals',
  'quotes', 'quote_lines', 'recurring', 'attachments', 'cash_closings', 'stock_counts', 'stock_count_lines', 'fixed_assets', 'asset_depreciations', 'commissions'];
const DIR = path.join(__dirname, '..', 'backups');
// كل شركة ليها فولدر نسخ لوحدها (الشركة 1 في الفولدر الأصلي)
const dir = () => (tenant() === 1 ? DIR : path.join(DIR, `t${tenant()}`));

async function dump() {
  const tables = {};
  for (const t of TABLES) tables[t] = await all(`SELECT * FROM ${t}${t === 'settings' || t === 'counters' ? '' : ' ORDER BY id'}`);
  tables.attachments = tables.attachments.map(a => ({ ...a, data: a.data ? Buffer.from(a.data).toString('base64') : null })); // الملفات القديمة كـ Base64 (الجديدة في فولدر uploads)
  return { app: 'Hola System', version: 1, at: now(), tables };
}

async function saveToDisk(prefix = 'hola') {
  const DIR = dir();
  fs.mkdirSync(DIR, { recursive: true });
  const file = path.join(DIR, `${prefix}-${now().slice(0, 19).replace(/[:T]/g, '-')}.json`);
  fs.writeFileSync(file, JSON.stringify(await dump()));
  // نسيب آخر 30 نسخة تلقائية بس
  const auto = fs.readdirSync(DIR).filter(f => f.startsWith('hola-') && f.endsWith('.json')).sort();
  for (const f of auto.slice(0, Math.max(0, auto.length - 30))) fs.unlinkSync(path.join(DIR, f));
  return file;
}

function listBackups() {
  const DIR = dir();
  if (!fs.existsSync(DIR)) return [];
  return fs.readdirSync(DIR).filter(f => f.endsWith('.json')).sort().reverse()
    .map(f => ({ name: f, size: fs.statSync(path.join(DIR, f)).size }));
}

// نسخة يومية: أول ما السيرفر يشتغل لو مفيش نسخة النهارده، وبعدين كل 6 ساعات يتأكد
function scheduleDaily() {
  const check = async () => {
    try {
      const today = now().slice(0, 10);
      await require('./platform').forEachTenant(async () => {
        if (!listBackups().some(b => b.name.startsWith('hola-' + today))) console.log('نسخة احتياطية:', await saveToDisk());
      });
    } catch (e) { console.error('تعذّر عمل نسخة احتياطية:', e.message); }
  };
  setTimeout(check, 10_000);
  setInterval(check, 6 * 3600_000).unref();
}

// الاسترجاع: بيمسح كل البيانات الحالية ويحط النسخة مكانها في معاملة واحدة
async function restore(data) {
  if (data?.app !== 'Hola System' || !data.tables) bad('الملف مش نسخة احتياطية من Hola System');
  await tx(async () => {
    await run(`TRUNCATE ${[...TABLES, 'sessions'].join(', ')} RESTART IDENTITY CASCADE`);
    for (const t of TABLES) {
      let rows = data.tables[t] || [];
      if (t === 'attachments') rows = rows.map(a => ({ ...a, data: a.data ? Buffer.from(a.data, 'base64') : null }));
      if (!rows.length) continue;
      const cols = Object.keys(rows[0]);
      const parentCol = t === 'accounts' ? cols.indexOf('parent_id') : -1;
      for (let i = 0; i < rows.length; i += 500) {
        const chunk = rows.slice(i, i + 500);
        const params = [];
        const values = chunk.map(r => `(${cols.map((c, k) => { params.push(k === parentCol ? null : r[c]); return '?'; }).join(',')})`);
        await run(`INSERT INTO ${t} (${cols.join(',')}) VALUES ${values.join(',')}`, params);
      }
      if (parentCol >= 0) for (const r of rows) if (r.parent_id) await run('UPDATE accounts SET parent_id=? WHERE id=?', [r.parent_id, r.id]);
      if (cols.includes('id')) await run(`SELECT setval(pg_get_serial_sequence('${t}','id'), GREATEST((SELECT MAX(id) FROM ${t}), 1))`);
    }
  });
  await syncLogins(tenant()); // البريدات اللي في النسخة بقت تبع الشركة دي
}

// تصفير البرنامج: بيمسح كل الحركات (قيود، فواتير، سندات، مرتبات...) ويسيب شجرة الحسابات والمستخدمين والإعدادات
// keepMaster=true: بيسيب كمان العملاء والموردين والأصناف (بكمية صفر) والموظفين والمندوبين
async function resetData({ keepMaster }) {
  const file = await saveToDisk('before-reset');
  await tx(async () => {
    await run(`TRUNCATE asset_depreciations, fixed_assets, commissions, lines, entries, invoice_lines, payments, return_lines, returns, invoices, stock_moves, expenses, vouchers,
      payroll_lines, payroll_runs, advances, counters, quote_lines, quotes, recurring, attachments, cash_closings, stock_count_lines, stock_counts,
      approvals RESTART IDENTITY`);
    if (keepMaster) await run('UPDATE products SET qty=0, cost=0');
    else {
      await run('UPDATE users SET rep_id=NULL');
      for (const t of ['contacts', 'products', 'employees', 'reps']) await run(`DELETE FROM ${t}`);
    }
  });
  return file;
}

module.exports = { dump, saveToDisk, listBackups, scheduleDaily, restore, resetData, DIR, dir, pool };
