// استرجاع نسخة احتياطية: node scripts/restore.js backups\hola-2026-01-31-10-00-00.json
// لشركة غير الأساسية: node scripts/restore.js backups\t5\hola-....json 5
// تحذير: بيمسح كل البيانات الحالية ويحط النسخة مكانها (وبيعمل نسخة من الوضع الحالي قبلها).
const fs = require('node:fs');
const readline = require('node:readline');
const { saveToDisk, restore, pool } = require('../src/backup');
const { withTenant } = require('../src/db');

const T = Number(process.argv[3] || 1);
(async () => withTenant(T, async () => {
  const file = process.argv[2];
  if (!file || !fs.existsSync(file)) { console.log('اكتب مسار ملف النسخة الاحتياطية. مثال:\n  node scripts/restore.js backups\\hola-2026-01-31-10-00-00.json'); process.exit(1); }
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ans = await new Promise(r => rl.question(`هيتم استبدال كل البيانات الحالية بنسخة ${data.at}. اكتب YES للتأكيد: `, r));
  rl.close();
  if (ans.trim() !== 'YES') { console.log('اتلغى.'); process.exit(0); }
  console.log('نسخة من الوضع الحالي قبل الاسترجاع:', await saveToDisk('before-restore'));
  await restore(data);
  console.log('تم الاسترجاع بنجاح ✓');
  await pool.end();
}))().catch(e => { console.error('فشل الاسترجاع (مفيش حاجة اتغيرت):', e.message); process.exit(1); });
