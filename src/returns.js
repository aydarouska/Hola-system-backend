// المرتجعات وإلغاء الفاتورة (الإلغاء = مرتجع كامل). الفاتورة نفسها مبتتمسحش ولا تتعدل أبدًا.
// مرتجع المبيعات: البضاعة ترجع المخزن بتكلفتها الأصلية، وقيمة المرتجع بتتخصم من باقي الفاتورة،
// ولو العميل كان دافع، الزيادة بتترد له من الخزنة. مرتجع المشتريات بالعكس.
const { run, all, get, tx, now, bad } = require('./db');
const { createEntry, roleIds, nextNumber, checkLock, isDate, isId, money } = require('./accounting');

async function createReturn(invoiceId, { date, lines, reason, refund_account_id, all: full }, userId) {
  if (!isDate(date)) bad('التاريخ غير صحيح');
  reason = String(reason || '').trim();
  if (!reason) bad('اكتب سبب المرتجع أو الإلغاء');
  return tx(async () => {
    const inv = await get('SELECT i.*, c.name AS contact FROM invoices i JOIN contacts c ON c.id=i.contact_id WHERE i.id=? FOR UPDATE', [invoiceId]);
    if (!inv) bad('الفاتورة غير موجودة', 404);
    if (date < inv.date) bad('تاريخ المرتجع مينفعش يكون قبل تاريخ الفاتورة');
    await checkLock(date);
    const sale = inv.kind === 'sale';
    const invLines = await all(`SELECT l.*, p.name, COALESCE((SELECT SUM(rl.qty) FROM return_lines rl WHERE rl.invoice_line_id=l.id),0)::int AS returned
      FROM invoice_lines l JOIN products p ON p.id=l.product_id WHERE l.invoice_id=? ORDER BY l.id`, [inv.id]);
    if (!invLines.length) bad('الفاتورة دي رصيد افتتاحي ومالهاش أصناف ترجع. لو فيه تسوية اعملها بقيد يومية');
    // full = إلغاء: كل الكميات اللي لسه مرجعتش
    const want = full ? invLines.map(l => ({ invoice_line_id: l.id, qty: l.qty - l.returned })).filter(l => l.qty > 0)
      : (Array.isArray(lines) ? lines : []).filter(l => l && Number(l.qty) > 0);
    if (!want.length) bad(full ? 'الفاتورة دي مرتجعة بالكامل قبل كده' : 'اختار كمية مرتجعة لصنف واحد على الأقل');

    const prodIds = [...new Set(invLines.map(l => l.product_id))];
    const prods = new Map((await all('SELECT * FROM products WHERE id = ANY(?) ORDER BY id FOR UPDATE', [prodIds])).map(p => [p.id, p]));
    let subtotal = 0, costTotal = 0;
    const out = [];
    for (const w of want) {
      const l = invLines.find(x => x.id === Number(w.invoice_line_id));
      const qty = Number(w.qty);
      if (!l || !Number.isInteger(qty) || qty <= 0) bad('صنف أو كمية مرتجعة غير صحيحة');
      if (qty > l.qty - l.returned) bad(`أقصى كمية ممكن ترجع من "${l.name}" هي ${l.qty - l.returned}`);
      const p = prods.get(l.product_id);
      const value = qty * l.price;
      if (sale) {
        const c = l.cost ?? p.cost; // تكلفة البيع الأصلية
        p.cost = Math.round((p.qty * p.cost + qty * c) / (p.qty + qty)); p.qty += qty;
        costTotal += qty * c;
        out.push({ l, qty, cost: c });
      } else {
        if (p.qty < qty) bad(`المخزن فيه ${p.qty} بس من "${p.name}"، مينفعش ترجع ${qty} للمورد`);
        const left = p.qty - qty;
        if (left > 0) p.cost = Math.max(0, Math.round((p.qty * p.cost - value) / left));
        p.qty = left;
        out.push({ l, qty, cost: l.price });
      }
      subtotal += value;
      l.returned += qty;
    }
    const allBack = invLines.every(l => l.returned >= l.qty);
    const prior = await get('SELECT COALESCE(SUM(subtotal),0) AS s, COALESCE(SUM(vat),0) AS v FROM returns WHERE invoice_id=?', [inv.id]);
    // آخر مرتجع بيقفل الفاتورة بالظبط عشان مفيش قرش فرق بسبب التقريب
    const vat = allBack ? inv.vat - prior.v : Math.round(subtotal * Number(inv.vat_rate) / 100);
    if (allBack) subtotal = inv.subtotal - prior.s;
    const total = subtotal + vat;
    const rest = inv.total - inv.paid;
    const credit = Math.min(total, rest), refund = total - credit;

    let cash = null;
    if (refund > 0) {
      cash = isId(Number(refund_account_id)) && await get('SELECT * FROM accounts WHERE id=? AND is_cash=1', [Number(refund_account_id)]);
      if (!cash) bad(`${sale ? 'العميل' : 'المورد'} ${sale ? 'دافع' : 'مستلم'} جزء من الفاتورة، فلازم ${money(refund)} ${sale ? 'تترد له' : 'ترجع منه'}. اختار الخزنة أو البنك`);
      if (sale) {
        const { n } = await get(`SELECT COALESCE(SUM(l.debit-l.credit),0) AS n FROM lines l JOIN entries e ON e.id=l.entry_id WHERE l.account_id=? AND e.status='posted'`, [cash.id]);
        if (refund > n) bad(`رصيد "${cash.name}" ${money(n)} بس، والمطلوب رده ${money(refund)}`);
      }
    }

    for (const p of prods.values()) await run('UPDATE products SET qty=?, cost=? WHERE id=?', [p.qty, p.cost, p.id]);
    const number = await nextNumber('return_' + inv.kind);
    const { id } = await get(`INSERT INTO returns (invoice_id,number,date,subtotal,vat,total,refund,refund_account_id,reason,created_by,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?) RETURNING id`, [inv.id, number, date, subtotal, vat, total, refund, cash?.id || null, reason, userId, now()]);
    for (const o of out) {
      await run('INSERT INTO return_lines (return_id,invoice_line_id,product_id,qty,price,cost) VALUES (?,?,?,?,?,?)', [id, o.l.id, o.l.product_id, o.qty, o.l.price, o.cost]);
      await run('INSERT INTO stock_moves (product_id,date,qty,ref) VALUES (?,?,?,?)',
        [o.l.product_id, date, sale ? o.qty : -o.qty, `مرتجع ${sale ? 'مبيعات' : 'مشتريات'} رقم ${number}`]);
    }

    const A = await roleIds('receivable', 'payable', 'sales', 'cogs', 'inventory', ...(vat ? ['vat_output', 'vat_input'] : []));
    const L = sale
      ? [{ account_id: A.sales, debit: subtotal }, ...(vat ? [{ account_id: A.vat_output, debit: vat }] : []),
         ...(credit ? [{ account_id: A.receivable, credit }] : []), ...(refund ? [{ account_id: cash.id, credit: refund }] : []),
         ...(costTotal ? [{ account_id: A.inventory, debit: costTotal }, { account_id: A.cogs, credit: costTotal }] : [])]
      : [...(credit ? [{ account_id: A.payable, debit: credit }] : []), ...(refund ? [{ account_id: cash.id, debit: refund }] : []),
         { account_id: A.inventory, credit: subtotal }, ...(vat ? [{ account_id: A.vat_input, credit: vat }] : [])];
    const label = `${full || allBack ? 'إلغاء / مرتجع كامل' : 'مرتجع'} ${sale ? 'مبيعات' : 'مشتريات'} رقم ${number} على فاتورة ${inv.number}`;
    const entryId = await createEntry({ date, memo: `${label} - ${inv.contact} - ${reason}`, lines: L }, userId, 'posted');
    await run('UPDATE returns SET entry_id=? WHERE id=?', [entryId, id]);
    if (credit) {
      await run('INSERT INTO payments (invoice_id,amount,date,entry_id,note) VALUES (?,?,?,?,?)', [inv.id, credit, date, entryId, `مرتجع رقم ${number}`]);
      await run('UPDATE invoices SET paid=paid+? WHERE id=?', [credit, inv.id]);
    }
    await run('UPDATE invoices SET returned=returned+? WHERE id=?', [total, inv.id]);
    return { id, number, total, credit, refund };
  });
}

// تقرير ضريبة القيمة المضافة (الإقرار): المبيعات والمشتريات والمرتجعات في الفترة
async function vatReport({ from = null, to = null } = {}) {
  const q = `($1::text IS NULL OR date >= $1) AND ($2::text IS NULL OR date <= $2)`;
  const inv = await all(`SELECT kind, (vat > 0) AS taxed, COALESCE(SUM(subtotal),0) AS base, COALESCE(SUM(vat),0) AS vat, COUNT(*) AS n
    FROM invoices WHERE note IS NULL AND ${q} GROUP BY kind, (vat > 0)`, [from, to]);
  const ret = await all(`SELECT i.kind, COALESCE(SUM(r.subtotal),0) AS base, COALESCE(SUM(r.vat),0) AS vat, COUNT(*) AS n
    FROM returns r JOIN invoices i ON i.id=r.invoice_id WHERE ($1::text IS NULL OR r.date >= $1) AND ($2::text IS NULL OR r.date <= $2) GROUP BY i.kind`, [from, to]);
  const pick = (kind, taxed) => inv.find(x => x.kind === kind && x.taxed === taxed) || { base: 0, vat: 0, n: 0 };
  const r = kind => ret.find(x => x.kind === kind) || { base: 0, vat: 0, n: 0 };
  const sales = pick('sale', true), salesZero = pick('sale', false), purchases = pick('purchase', true), purchasesZero = pick('purchase', false);
  const outVat = sales.vat - r('sale').vat, inVat = purchases.vat - r('purchase').vat;
  return { from, to, sales, salesZero, salesReturns: r('sale'), purchases, purchasesZero, purchaseReturns: r('purchase'), outVat, inVat, net: outVat - inVat };
}

module.exports = { createReturn, vatReport };
