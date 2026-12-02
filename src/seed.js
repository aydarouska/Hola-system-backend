// بيانات البداية: مستخدم، شجرة حسابات، وقيود تجريبية (أول تشغيل على قاعدة بيانات فاضية فقط)
const crypto = require('node:crypto');
const { run, all, get, hashPw } = require('./db');
const { createEntry } = require('./accounting');

async function seed({ demo: withDemo = true } = {}) {
  if (!(await get('SELECT COUNT(*) AS n FROM users')).n) {
    const salt = crypto.randomBytes(8).toString('hex');
    // كلمة المرور الافتراضية: النظام بيطلب تغييرها بعد أول دخول
    await run("INSERT INTO users (name,email,salt,hash,role,must_change,created_at) VALUES (?,?,?,?,'admin',1,?)",
      ['مدير النظام', 'admin@hola.local', salt, hashPw('admin123', salt), new Date().toISOString()]);
  }
  if ((await get('SELECT COUNT(*) AS n FROM accounts')).n) return; // القاعدة متجهزة قبل كده

  const accounts = [['1010', 'الصندوق', 'asset', 1, 'operating'], ['1020', 'البنك', 'asset', 1, 'operating'], ['1100', 'العملاء', 'asset', 0, 'operating'],
    ['1200', 'المخزون', 'asset', 0, 'operating'], ['1500', 'الأصول الثابتة', 'asset', 0, 'investing'], ['2010', 'الموردون', 'liability', 0, 'operating'],
    ['2500', 'قروض طويلة الأجل', 'liability', 0, 'financing'], ['3010', 'رأس المال', 'equity', 0, 'financing'],
    ['4010', 'إيرادات المبيعات', 'revenue', 0, 'operating'], ['5000', 'تكلفة البضاعة المباعة', 'expense', 0, 'operating'],
    ['5010', 'مصروف الإيجار', 'expense', 0, 'operating'], ['5020', 'مصروف الرواتب', 'expense', 0, 'operating'],
    ['5030', 'مصروفات تسويق', 'expense', 0, 'operating'], ['5040', 'مصروفات عمومية', 'expense', 0, 'operating']];
  for (const a of accounts) await run('INSERT INTO accounts (code,name,type,is_cash,cf) VALUES (?,?,?,?,?) ON CONFLICT (code) DO NOTHING', a);
  await run("INSERT INTO settings (key,value) VALUES ('company','شركتي'),('currency','ج.م') ON CONFLICT (key) DO NOTHING");
  await run("INSERT INTO contacts (name,type,phone) VALUES ('عميل نقدي','customer',''),('مورد عام','vendor','')");

  if (!withDemo) return;
  const id = Object.fromEntries((await all('SELECT id, code FROM accounts')).map(a => [a.code, a.id]));
  const admin = (await get('SELECT id FROM users ORDER BY id LIMIT 1')).id;
  const L = (d, c, amt) => [{ account_id: id[d], debit: amt * 100 }, { account_id: id[c], credit: amt * 100 }];
  const m = new Date().toISOString().slice(0, 8);
  const demo = [[m + '01', 'إيداع رأس المال (بيان تجريبي)', L('1020', '3010', 100000)],
    [m + '03', 'إيراد خدمات آجل (بيان تجريبي)', L('1100', '4010', 25000)],
    [m + '05', 'تحصيل من عميل (بيان تجريبي)', L('1020', '1100', 15000)],
    [m + '06', 'سداد إيجار الشهر (بيان تجريبي)', L('5010', '1020', 4000)],
    [m + '08', 'رواتب الموظفين (بيان تجريبي)', L('5020', '1020', 9000)],
    [m + '09', 'حملة تسويقية (بيان تجريبي)', L('5030', '1020', 2500)]];
  for (const [date, memo, lines] of demo) await createEntry({ date, memo, lines }, admin, 'posted');
}
module.exports = { seed };
