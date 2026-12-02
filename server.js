// Hola System — Backend (Node.js + Express + PostgreSQL على Neon)
// التشغيل: npm install ثم npm start  (الـ API على http://localhost:4000)
const express = require('express');
const { initPlatform, withTenant } = require('./src/db');
const { seed } = require('./src/seed');

const app = express();
app.set('trust proxy', 'loopback');
app.use(express.json({ limit: '30mb' })); // ملفات الاستيراد ممكن تبقى كبير
app.use('/api/ping', (req, res) => res.json({ ok: true }));
app.use('/api', require('./src/routes'));
app.use('/api', (req, res) => res.status(404).json({ error: 'المسار غير موجود' }));
app.use((err, req, res, next) => {
  let status = err.status || (err.type === 'entity.parse.failed' ? 400 : 500), msg = err.message;
  if (err.code === '23505') { status = 400; msg = 'القيمة دي مستخدمة قبل كده'; }           // تكرار قيمة فريدة
  else if (['ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT', 'ECONNRESET'].includes(err.code)) { status = 503; msg = 'تعذّر الاتصال بقاعدة البيانات. اتأكد من الإنترنت.'; }
  else if (status === 500) { console.error(err); msg = 'خطأ في السيرفر: ' + msg; }
  res.status(status).json({ error: msg, ...(err.approval ? { approval: err.approval } : {}) });
});

const PORT = process.env.PORT || 4000;
(async () => {
  try {
    await initPlatform();               // جداول المنصة + الشركة الأصلية رقم 1
    await withTenant(1, () => seed());
  } catch (e) {
    console.error('تعذّر الاتصال بقاعدة البيانات. اتأكد من الإنترنت ومن DATABASE_URL في ملف backend/.env');
    console.error(e.message);
    process.exit(1);
  }
  require('./src/backup').scheduleDaily();
  require('./src/ops').scheduleRecurring();
  require('./src/assets').scheduleDepreciation();
  app.listen(PORT, () => console.log(`Hola System API شغال على http://localhost:${PORT} (قاعدة البيانات: PostgreSQL)`));
})();
