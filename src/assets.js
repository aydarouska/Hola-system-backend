// الأصول الثابتة: سجل الأصل، جدول الإهلاك، ترحيل الإهلاك الشهري تلقائيًا، والبيع أو الاستبعاد.
// طرق الإهلاك: القسط الثابت، والقسط المتناقص (بيتحول للقسط الثابت لما يبقى أكبر)، وأول شهر بيتحسب بنسبة الأيام.
const { run, all, get, tx, now, bad } = require('./db');
const { createEntry, roleIds, isDate, isId, money, setting } = require('./accounting');

const str = v => String(v ?? '').trim();
const CATS = {
  buildings: ['مباني وإنشاءات', 5], vehicles: ['سيارات ووسائل نقل', 20], furniture: ['أثاث ومفروشات', 10],
  computers: ['أجهزة كمبيوتر وبرامج', 25], machinery: ['آلات ومعدات', 10], tools: ['عدد وأدوات', 15], other: ['أخرى', 10],
};
const dim = m => new Date(+m.slice(0, 4), +m.slice(5, 7), 0).getDate();
const lastDay = m => `${m}-${String(dim(m)).padStart(2, '0')}`;
const addMonth = m => { let y = +m.slice(0, 4), mo = +m.slice(5, 7) + 1; if (mo > 12) { mo = 1; y++; } return `${y}-${String(mo).padStart(2, '0')}`; };
const monthsBetween = (a, b) => (+b.slice(0, 4) - +a.slice(0, 4)) * 12 + (+b.slice(5, 7) - +a.slice(5, 7));
const today = () => now().slice(0, 10);

// جدول الإهلاك كامل من أول شهر لحد ما الأصل يتهلك (الشهور المرحّلة بتاخد مبالغها الفعلية)
function board(a, posted = []) {
  const done = new Map(posted.map(p => [p.month, p]));
  const startM = a.start_date.slice(0, 7), startDay = +a.start_date.slice(8, 10);
  const L = Math.max(1, a.life_months - Math.max(0, monthsBetween(a.purchase_date.slice(0, 7), startM)));
  const base = a.cost - a.salvage - a.opening_dep;
  const straight = base / L;
  const last = startDay === 1 ? L - 1 : L;   // لو أول شهر ناقص، بيتبقى جزء بيتسجل في شهر زيادة
  const out = [];
  let accd = a.opening_dep, m = startM;
  for (let i = 0; i <= last && i < 720; i++, m = addMonth(m)) {
    const remaining = a.cost - a.salvage - accd;
    const p = done.get(m);
    let amt;
    if (p) amt = p.amount;
    else {
      if (remaining <= 0) break;
      amt = a.method === 'declining'
        ? Math.max((a.cost - accd) * a.rate / 1200, remaining / Math.max(1, last - i + 1))
        : straight;
      if (i === 0 && startDay > 1) amt = amt * (dim(m) - startDay + 1) / dim(m);
      amt = i >= last ? remaining : Math.min(Math.round(amt), remaining);
    }
    accd += amt;
    out.push({ month: m, date: lastDay(m), amount: amt, accumulated: accd, book: a.cost - accd, posted: !!p, entry_id: p?.entry_id || null });
  }
  return out;
}

const listAssets = async () => {
  const rows = await all(`SELECT f.*, a.name AS asset_account FROM fixed_assets f LEFT JOIN accounts a ON a.id=f.asset_account_id ORDER BY f.id DESC`);
  return rows.map(r => ({ ...r, accumulated: r.opening_dep + r.depreciated, book: r.status === 'disposed' ? 0 : r.cost - r.opening_dep - r.depreciated,
    category_label: CATS[r.category]?.[0] || r.category }));
};
async function getAsset(id) {
  const a = await get('SELECT f.*, a.name AS asset_account FROM fixed_assets f LEFT JOIN accounts a ON a.id=f.asset_account_id WHERE f.id=?', [id]);
  if (!a) bad('الأصل غير موجود', 404);
  const posted = await all('SELECT month, amount, entry_id FROM asset_depreciations WHERE asset_id=? ORDER BY month', [id]);
  return { ...a, accumulated: a.opening_dep + a.depreciated, book: a.status === 'disposed' ? 0 : a.cost - a.opening_dep - a.depreciated,
    category_label: CATS[a.category]?.[0] || a.category, board: board(a, posted) };
}

function assetBody(b) {
  const name = str(b.name);
  if (!name) bad('اكتب اسم الأصل');
  const category = CATS[b.category] ? b.category : 'other';
  if (!isDate(b.purchase_date)) bad('تاريخ الشراء غير صحيح');
  const start = b.start_date || b.purchase_date;
  if (!isDate(start) || start < b.purchase_date) bad('تاريخ بداية الإهلاك لازم يكون في تاريخ الشراء أو بعده');
  const cost = b.cost, salvage = b.salvage || 0, opening = b.opening_dep || 0;
  if (!Number.isSafeInteger(cost) || cost <= 0) bad('اكتب تكلفة الأصل');
  if (!Number.isSafeInteger(salvage) || salvage < 0 || salvage >= cost) bad('قيمة الخردة لازم تكون أقل من التكلفة');
  if (!Number.isSafeInteger(opening) || opening < 0 || opening > cost - salvage) bad('الإهلاك السابق أكبر من القيمة القابلة للإهلاك');
  const method = b.method === 'declining' ? 'declining' : 'straight';
  const rate = Number(b.rate);
  if (!Number.isFinite(rate) || rate <= 0 || rate > 100) bad('نسبة الإهلاك لازم تكون أكبر من صفر ولحد 100%');
  // القسط الثابت: العمر من النسبة. المتناقص: العمر بيتكتب لوحده
  const life = method === 'straight' ? Math.max(1, Math.round(1200 / rate)) : Math.round(Number(b.life_years) * 12);
  if (!Number.isInteger(life) || life < 1 || life > 1200) bad('اكتب العمر الافتراضي بالسنين');
  return { name, category, location: str(b.location) || null, serial_no: str(b.serial_no) || null, purchase_date: b.purchase_date, start_date: start,
    cost, salvage, opening_dep: opening, method, rate, life_months: life, note: str(b.note) || null };
}

// إضافة أصل + قيد الشراء حسب طريقة التمويل
async function addAsset(b, userId) {
  const a = assetBody(b);
  const funding = ['cash', 'payable', 'opening', 'none'].includes(b.funding) ? b.funding : 'cash';
  return tx(async () => {
    const R = await roleIds('fixed_assets', 'fa_accum');
    let assetAcc = R.fixed_assets;
    if (b.asset_account_id) {
      const x = isId(+b.asset_account_id) && await get("SELECT id FROM accounts WHERE id=? AND type='asset' AND is_cash=0", [+b.asset_account_id]);
      if (!x) bad('حساب الأصل لازم يكون من الأصول');
      assetAcc = x.id;
    }
    let cash = null;
    if (funding === 'cash') {
      cash = isId(+b.pay_account_id) && await get('SELECT * FROM accounts WHERE id=? AND is_cash=1', [+b.pay_account_id]);
      if (!cash) bad('اختار الخزنة أو البنك اللي اتدفع منه');
    }
    const n = (await get("SELECT COUNT(*)+1 AS n FROM fixed_assets")).n;
    const code = `FA-${String(n).padStart(4, '0')}`;
    const memo = `شراء أصل ثابت: ${a.name} (${code})`;
    let entryId = null;
    if (funding === 'cash') entryId = await createEntry({ date: a.purchase_date, memo, lines: [{ account_id: assetAcc, debit: a.cost }, { account_id: cash.id, credit: a.cost }] }, userId, 'posted');
    else if (funding === 'payable') {
      const P = await roleIds('payable');
      entryId = await createEntry({ date: a.purchase_date, memo: memo + ' - آجل', lines: [{ account_id: assetAcc, debit: a.cost }, { account_id: P.payable, credit: a.cost }] }, userId, 'posted');
    } else if (funding === 'opening') {
      const O = await roleIds('opening');
      const lines = [{ account_id: assetAcc, debit: a.cost }];
      if (a.opening_dep) lines.push({ account_id: R.fa_accum, credit: a.opening_dep });
      if (a.cost - a.opening_dep) lines.push({ account_id: O.opening, credit: a.cost - a.opening_dep });
      entryId = await createEntry({ date: a.start_date, memo: `رصيد افتتاحي لأصل ثابت: ${a.name} (${code})`, lines }, userId, 'posted');
    }
    const { id } = await get(`INSERT INTO fixed_assets (code,name,category,location,serial_no,purchase_date,start_date,cost,salvage,method,rate,life_months,
      opening_dep,asset_account_id,funding,pay_account_id,entry_id,note,created_by,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id`,
      [code, a.name, a.category, a.location, a.serial_no, a.purchase_date, a.start_date, a.cost, a.salvage, a.method, a.rate, a.life_months,
        a.opening_dep, assetAcc, funding, cash?.id || null, entryId, a.note, userId, now()]);
    return id;
  });
}

// التعديل: البيانات الوصفية دايمًا، والإهلاك (النسبة والعمر والطريقة والخردة) قبل أول قسط بس
async function updateAsset(id, b) {
  const cur = await get('SELECT * FROM fixed_assets WHERE id=?', [id]);
  if (!cur) bad('الأصل غير موجود', 404);
  if (cur.status === 'disposed') bad('الأصل اتباع أو اتستبعد، ومينفعش يتعدل');
  const a = assetBody({ ...cur, ...b, cost: cur.cost, purchase_date: cur.purchase_date, opening_dep: cur.opening_dep });
  if (cur.depreciated && (a.rate !== cur.rate || a.method !== cur.method || a.salvage !== cur.salvage || a.start_date !== cur.start_date || a.life_months !== cur.life_months))
    bad('اتسجل إهلاك للأصل ده قبل كده، فالنسبة والعمر والطريقة مبقوش يتعدلوا. عدّل الاسم والموقع والملاحظات بس');
  await run('UPDATE fixed_assets SET name=?, category=?, location=?, serial_no=?, note=?, start_date=?, salvage=?, method=?, rate=?, life_months=? WHERE id=?',
    [a.name, a.category, a.location, a.serial_no, a.note, a.start_date, a.salvage, a.method, a.rate, a.life_months, id]);
}

// قيد عكسي داخلي (لقيود الأصول والعمولات اللي مقفولة من صفحة القيود)
async function reverseRaw(entryId, userId, memo) {
  const lines = await all('SELECT account_id, credit AS debit, debit AS credit FROM lines WHERE entry_id=? ORDER BY id', [entryId]);
  const rid = await createEntry({ date: today(), memo, lines }, userId, 'posted');
  await run('UPDATE entries SET reversed_by=? WHERE id=?', [rid, entryId]);
  return rid;
}
const deleteAsset = (id, userId) => tx(async () => {
  const a = await get('SELECT * FROM fixed_assets WHERE id=? FOR UPDATE', [id]);
  if (!a) bad('الأصل غير موجود', 404);
  if (a.depreciated || a.status === 'disposed') bad('اتسجل على الأصل ده إهلاك أو استبعاد، فمينفعش يتحذف. لو اتباع أو اتلف استخدم "بيع / استبعاد"');
  if (a.entry_id) await reverseRaw(a.entry_id, userId, `إلغاء شراء الأصل ${a.name} (${a.code})`);
  await run('DELETE FROM fixed_assets WHERE id=?', [id]);
});

// ترحيل الإهلاك المستحق: كل شهر خلص لحد upTo (افتراضي النهارده) بيتسجل له قيد
async function postDepreciation(upTo = today(), onlyId = null, userId = null) {
  const assets = await all("SELECT * FROM fixed_assets WHERE status='active' AND ($1::int IS NULL OR id=$1) ORDER BY id", [onlyId]);
  if (!assets.length) return 0;
  const R = await roleIds('fa_accum', 'fa_expense');
  let n = 0;
  for (const a of assets) {
    try {
      const posted = await all('SELECT month, amount, entry_id FROM asset_depreciations WHERE asset_id=?', [a.id]);
      for (const row of board(a, posted)) {
        if (row.posted) continue;
        if (row.date > upTo) break;
        await tx(async () => {
          const entryId = row.amount > 0 ? await createEntry({ date: row.date, memo: `إهلاك ${a.name} (${a.code}) عن شهر ${row.month}`, ref: `DEP-${a.id}-${row.month}`,
            lines: [{ account_id: R.fa_expense, debit: row.amount }, { account_id: R.fa_accum, credit: row.amount }] }, userId || a.created_by, 'posted') : null;
          await run('INSERT INTO asset_depreciations (asset_id,month,amount,entry_id,created_at) VALUES (?,?,?,?,?)', [a.id, row.month, row.amount, entryId, now()]);
          const done = a.cost - a.salvage - a.opening_dep - (a.depreciated + row.amount) <= 0;
          await run(`UPDATE fixed_assets SET depreciated=depreciated+?, last_month=?, last_error=NULL, status=? WHERE id=?`, [row.amount, row.month, done ? 'done' : 'active', a.id]);
          a.depreciated += row.amount;
        });
        n++;
      }
    } catch (e) {
      await run('UPDATE fixed_assets SET last_error=? WHERE id=?', [e.message, a.id]);
    }
  }
  return n;
}

// بيع أو استبعاد (تلف/خردة): بيسجل إهلاك الشهور اللي خلصت الأول، وبعدين يقفل الأصل من الدفاتر بالربح أو الخسارة
async function disposeAsset(id, b, userId) {
  if (!isDate(b.date)) bad('اكتب تاريخ البيع أو الاستبعاد');
  const type = b.type === 'sell' ? 'sell' : 'scrap';
  const amount = type === 'sell' ? b.amount || 0 : 0;
  if (!Number.isSafeInteger(amount) || amount < 0) bad('مبلغ البيع غير صحيح');
  const a0 = await get('SELECT * FROM fixed_assets WHERE id=?', [id]);
  if (!a0) bad('الأصل غير موجود', 404);
  if (a0.status === 'disposed') bad('الأصل ده اتقفل قبل كده');
  if (b.date < a0.purchase_date) bad('التاريخ قبل تاريخ الشراء');
  const prevMonthEnd = (() => { const m = b.date.slice(0, 7); const d = new Date(Date.parse(m + '-01T00:00:00Z') - 86400000); return d.toISOString().slice(0, 10); })();
  await postDepreciation(prevMonthEnd, id, userId);
  return tx(async () => {
    const a = await get('SELECT * FROM fixed_assets WHERE id=? FOR UPDATE', [id]);
    let cash = null;
    if (type === 'sell' && amount) {
      cash = isId(+b.cash_account_id) && await get('SELECT * FROM accounts WHERE id=? AND is_cash=1', [+b.cash_account_id]);
      if (!cash) bad('اختار الخزنة أو البنك اللي اتحصل فيه ثمن البيع');
    }
    const R = await roleIds('fa_accum', 'fa_gain', 'fa_loss');
    const accd = a.opening_dep + a.depreciated, book = a.cost - accd, diff = amount - book;
    const lines = [];
    if (accd) lines.push({ account_id: R.fa_accum, debit: accd });
    if (cash) lines.push({ account_id: cash.id, debit: amount });
    if (diff < 0) lines.push({ account_id: R.fa_loss, debit: -diff });
    lines.push({ account_id: a.asset_account_id, credit: a.cost });
    if (diff > 0) lines.push({ account_id: R.fa_gain, credit: diff });
    const entryId = await createEntry({ date: b.date, memo: `${type === 'sell' ? 'بيع' : 'استبعاد'} الأصل ${a.name} (${a.code})${str(b.note) ? ' - ' + str(b.note) : ''}`, lines }, userId, 'posted');
    await run("UPDATE fixed_assets SET status='disposed', disposed_at=?, disposal_type=?, disposal_amount=?, disposal_entry_id=? WHERE id=?", [b.date, type, amount, entryId, id]);
    return { book, gain: diff };
  });
}

// ملخص للتقارير: إجمالي التكلفة والمجمع والقيمة الدفترية لكل فئة
async function summary() {
  const rows = await listAssets();
  const by = {};
  for (const r of rows.filter(x => x.status !== 'disposed')) {
    const k = r.category_label;
    by[k] ||= { category: k, count: 0, cost: 0, accumulated: 0, book: 0 };
    by[k].count++; by[k].cost += r.cost; by[k].accumulated += r.accumulated; by[k].book += r.book;
  }
  return Object.values(by);
}

function scheduleDepreciation() {
  const go = () => require('./platform').forEachTenant(() => postDepreciation().then(n => n && console.log(`الإهلاك: اتسجل ${n} قسط`)))
    .catch(e => console.error('الإهلاك:', e.message));
  setTimeout(go, 25_000);
  setInterval(go, 6 * 3600_000).unref();
}

module.exports = { CATS, board, listAssets, getAsset, addAsset, updateAsset, deleteAsset, postDepreciation, disposeAsset, summary, scheduleDepreciation, reverseRaw, money, setting };
