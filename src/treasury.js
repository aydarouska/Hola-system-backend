// الخزينة والبنوك: سند قبض، سند صرف، تحويل بين الخزن. كل سند بيعمل قيده المرحّل.
// سند القبض من عميل (أو الصرف لمورد) بيتوزع تلقائيًا على أقدم فواتيره المفتوحة.
const { run, all, get, tx, now, bad } = require('./db');
const { createEntry, roleIds, isDate, isId, money, needApproval, approvalLimit } = require('./accounting');

const KIND_LABEL = { receipt: 'سند قبض', payment: 'سند صرف', transfer: 'تحويل' };

const listCash = () => all(`SELECT a.id, a.code, a.name,
    COALESCE((SELECT SUM(l.debit-l.credit) FROM lines l JOIN entries e ON e.id=l.entry_id WHERE l.account_id=a.id AND e.status='posted'),0) AS balance
  FROM accounts a WHERE a.is_cash=1 ORDER BY a.code`);

const listVouchers = (cashId = null) => all(`SELECT v.*, c.name AS cash_account, o.name AS other_account, ct.name AS contact, u.name AS created_by_name
  FROM vouchers v JOIN accounts c ON c.id=v.cash_account_id JOIN accounts o ON o.id=v.other_account_id
  LEFT JOIN contacts ct ON ct.id=v.contact_id LEFT JOIN users u ON u.id=v.created_by
  WHERE ($1::int IS NULL OR v.cash_account_id=$1 OR (v.kind='transfer' AND v.other_account_id=$1)) ORDER BY v.date DESC, v.id DESC LIMIT 500`, [cashId]);

async function getVoucher(id) {
  const v = (await all(`SELECT v.*, c.name AS cash_account, o.name AS other_account, o.code AS other_code, ct.name AS contact, u.name AS created_by_name
    FROM vouchers v JOIN accounts c ON c.id=v.cash_account_id JOIN accounts o ON o.id=v.other_account_id
    LEFT JOIN contacts ct ON ct.id=v.contact_id LEFT JOIN users u ON u.id=v.created_by WHERE v.id=?`, [id]))[0];
  if (!v) bad('السند غير موجود', 404);
  const allocations = await all('SELECT p.invoice_id, p.amount FROM payments p WHERE p.entry_id=? ORDER BY p.id', [v.entry_id]);
  return { ...v, allocations };
}

// kind: receipt | payment | transfer
// receipt/payment: يا contact_id (عميل/مورد) يا other_account_id (أي حساب: رأس مال، قرض، إيراد متنوع...)
// transfer: other_account_id = الخزنة أو البنك المحوّل إليه
async function createVoucher({ kind, date, cash_account_id, other_account_id, contact_id, amount, memo }, userId, opts = {}) {
  if (!KIND_LABEL[kind]) bad('نوع السند غير صحيح');
  if (!isDate(date)) bad('التاريخ غير صحيح');
  if (!Number.isSafeInteger(amount) || amount <= 0) bad('اكتب مبلغ صحيح');
  const cash = isId(cash_account_id) && await get('SELECT * FROM accounts WHERE id=? AND is_cash=1', [cash_account_id]);
  if (!cash) bad('اختار الخزنة أو البنك');
  memo = String(memo || '').trim();
  if (kind !== 'receipt' && !opts.bypass) {
    const limit = await approvalLimit('approve_payment_amount');
    if (limit !== null && amount > limit) needApproval([`${KIND_LABEL[kind]} بمبلغ ${money(amount)} أكبر من الحد المسموح ${money(limit)}`]);
  }

  return tx(async () => {
    let other, contact = null, open = [];
    if (kind === 'transfer') {
      other = isId(other_account_id) && await get('SELECT * FROM accounts WHERE id=? AND is_cash=1', [other_account_id]);
      if (!other) bad('اختار الخزنة أو البنك المحوّل إليه');
      if (other.id === cash.id) bad('مينفعش تحوّل لنفس الخزنة');
    } else if (contact_id) {
      contact = isId(contact_id) && await get('SELECT * FROM contacts WHERE id=?', [contact_id]);
      if (!contact) bad('الجهة غير موجودة');
      const invKind = contact.type === 'customer' ? 'sale' : 'purchase';
      if ((kind === 'receipt') !== (contact.type === 'customer'))
        bad(kind === 'receipt' ? 'سند القبض من العملاء بس. للموردين استخدم سند صرف' : 'سند الصرف للموردين بس. للعملاء استخدم سند قبض');
      open = await all('SELECT id, total, paid FROM invoices WHERE contact_id=? AND kind=? AND total>paid ORDER BY date, id FOR UPDATE', [contact.id, invKind]);
      const due = open.reduce((s, i) => s + i.total - i.paid, 0);
      if (amount > due) bad(`المبلغ أكبر من المستحق على "${contact.name}" (${money(due)})`);
      const R = await roleIds('receivable', 'payable');
      other = { id: contact.type === 'customer' ? R.receivable : R.payable };
    } else {
      other = isId(other_account_id) && await get('SELECT * FROM accounts WHERE id=?', [other_account_id]);
      if (!other) bad('اختار الحساب المقابل أو العميل/المورد');
      if (other.id === cash.id) bad('الحساب المقابل مينفعش يبقى نفس الخزنة');
      const R = await roleIds('receivable', 'payable');
      if ([R.receivable, R.payable].includes(other.id)) bad('للعملاء والموردين اختار الجهة نفسها عشان السند يتخصم من فواتيرها');
    }
    if (kind !== 'receipt') { // منع صرف أكتر من رصيد الخزنة
      const { n } = await get(`SELECT COALESCE(SUM(l.debit-l.credit),0) AS n FROM lines l JOIN entries e ON e.id=l.entry_id
        WHERE l.account_id=? AND e.status='posted'`, [cash.id]);
      if (amount > n) bad(`رصيد "${cash.name}" ${money(n)} بس، مش كفاية`);
    }
    const label = KIND_LABEL[kind];
    const desc = memo || (contact ? contact.name : '');
    const lines = kind === 'receipt'
      ? [{ account_id: cash.id, debit: amount }, { account_id: other.id, credit: amount }]
      : [{ account_id: other.id, debit: amount }, { account_id: cash.id, credit: amount }];
    const { id } = await get(`INSERT INTO vouchers (kind,date,cash_account_id,other_account_id,contact_id,amount,memo,created_by,created_at)
      VALUES (?,?,?,?,?,?,?,?,?) RETURNING id`, [kind, date, cash.id, other.id, contact?.id || null, amount, memo, userId, now()]);
    const entryId = await createEntry({ date, memo: `${label} رقم ${id}${desc ? ' - ' + desc : ''}`, lines }, userId, 'posted');
    await run('UPDATE vouchers SET entry_id=? WHERE id=?', [entryId, id]);
    let left = amount; // توزيع على أقدم الفواتير
    for (const inv of open) {
      if (!left) break;
      const part = Math.min(left, inv.total - inv.paid);
      await run('INSERT INTO payments (invoice_id,amount,date,entry_id) VALUES (?,?,?,?)', [inv.id, part, date, entryId]);
      await run('UPDATE invoices SET paid=paid+? WHERE id=?', [part, inv.id]);
      left -= part;
    }
    return id;
  });
}

// إضافة خزنة أو حساب بنك جديد (حساب أصول نقدية)
async function addCashAccount({ code, name, parent_id }) {
  code = String(code || '').trim(); name = String(name || '').trim();
  if (!/^[0-9A-Za-z.\-_]{1,20}$/.test(code)) bad('اكتب كود صحيح للحساب');
  if (!name) bad('اكتب اسم الخزنة أو البنك');
  if (await get('SELECT 1 AS x FROM accounts WHERE code=?', [code])) bad('الكود ده مستخدم قبل كده');
  let parent = null;
  if (parent_id) {
    parent = await get('SELECT * FROM accounts WHERE id=?', [parent_id]);
    if (!parent || parent.type !== 'asset') bad('الحساب الأب لازم يكون من الأصول');
    if (await get('SELECT 1 AS x FROM lines WHERE account_id=? LIMIT 1', [parent.id])) bad('الحساب الأب عليه قيود ومينفعش يبقى رئيسي');
  }
  await run("INSERT INTO accounts (code,name,type,is_cash,cf,parent_id) VALUES (?,?,'asset',1,'operating',?)", [code, name, parent?.id || null]);
}

module.exports = { listCash, listVouchers, getVoucher, createVoucher, addCashAccount };
