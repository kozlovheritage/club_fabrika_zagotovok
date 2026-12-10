import {createHash, createHmac} from 'node:crypto';

export const REPEAT_BUYER_DISCOUNTS = Object.freeze({
  premium: Object.freeze({1: 500, 2: 700, 3: 1100, 4: 2490}),
  basic: Object.freeze({1: 500, 2: 500, 3: 1000, 4: 1000})
});

const SINGLE_COLLECTIONS = new Set([
  'Ленивый ресторан дома',
  'Меню на 12 дней',
  'Бульоны-концентраты',
  'Лёгкая морозилка'
]);

export class RepeatBuyerHistoryUnavailableError extends Error {
  constructor() {
    super('Персональная цена пока не настроена. Попробуйте позже или обратитесь в службу заботы.');
    this.name = 'RepeatBuyerHistoryUnavailableError';
  }
}

export function normalizeRepeatBuyerEmail(value) {
  const email = String(value ?? '').trim().toLowerCase();
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email) ? email : null;
}

export function repeatBuyerEmailHash(value, key) {
  const email = normalizeRepeatBuyerEmail(value);
  if (!email) throw new Error('A valid email is required.');
  if (typeof key !== 'string' || key.length < 32) {
    throw new Error('AUTH_CREDENTIAL_KEY must contain at least 32 characters.');
  }
  return createHmac('sha256', key)
    .update(`club-repeat-buyer-discount:v1\u0000${email}`)
    .digest('hex');
}

export function repeatBuyerDiscountForCount(count, tariff = 'premium') {
  if (count === 0 || count === null || count === undefined) return 0;
  const tiers = REPEAT_BUYER_DISCOUNTS[tariff];
  if (!tiers || !Number.isSafeInteger(count) || !Object.hasOwn(tiers, count)) {
    throw new Error('Purchase count is outside the supported discount tiers.');
  }
  return tiers[count];
}

export async function lookupRepeatBuyerCount(pool, email, key, enabled) {
  if (!enabled) return 0;
  const emailHash = repeatBuyerEmailHash(email, key);
  const result = await pool.query(
    `SELECT i.record_count AS imported_record_count, e.collection_count
       FROM (SELECT 1) AS sentinel
       LEFT JOIN club_repeat_buyer_discount_imports AS i ON i.id = 1
       LEFT JOIN club_repeat_buyer_discount_eligibility AS e ON e.email_hash = $1`,
    [emailHash]
  );
  const row = result.rows[0];
  if (!row || !Number.isSafeInteger(Number(row.imported_record_count)) || Number(row.imported_record_count) < 1) {
    throw new RepeatBuyerHistoryUnavailableError();
  }
  const count = row.collection_count === null || row.collection_count === undefined
    ? 0
    : Number(row.collection_count);
  if (!Number.isSafeInteger(count) || (count !== 0 && (count < 1 || count > 4))) {
    throw new RepeatBuyerHistoryUnavailableError();
  }
  return count;
}

export async function lookupRepeatBuyerQuoteCount(pool, email, key, enabled) {
  if (!enabled) {
    return {repeatBuyerCount: 0, repeatBuyerHistoryStatus: 'disabled'};
  }
  try {
    return {
      repeatBuyerCount: await lookupRepeatBuyerCount(pool, email, key, true),
      repeatBuyerHistoryStatus: 'checked'
    };
  } catch {
    return {repeatBuyerCount: 0, repeatBuyerHistoryStatus: 'unavailable'};
  }
}

export function parseDelimitedCsv(source) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    if (character === '"') {
      if (inQuotes && source[index + 1] === '"') {
        field += '"';
        index += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (character === ';' && !inQuotes) {
      row.push(field);
      field = '';
    } else if ((character === '\n' || character === '\r') && !inQuotes) {
      if (character === '\r' && source[index + 1] === '\n') index += 1;
      row.push(field);
      if (row.some((cell) => cell.length > 0)) rows.push(row);
      row = [];
      field = '';
    } else {
      field += character;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function paymentDateIsInPeriod(value, start, end) {
  const isoMatch = value.match(/^(\d{4}-\d{2}-\d{2})/u);
  let date = isoMatch?.[1];
  if (!date) {
    const match = value.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})/u);
    if (!match) return false;
    date = `${match[3]}-${match[2].padStart(2, '0')}-${match[1].padStart(2, '0')}`;
  }
  return date >= start && date <= end;
}

function paidCollectionCount(productList) {
  const bundle = productList.match(/^Набор из ([234]) сборник/u);
  if (bundle) return Number(bundle[1]);
  if (SINGLE_COLLECTIONS.has(productList)) return 1;
  return null;
}

export function buildRepeatBuyerRecords(csv, key, {start = '2026-11-12', end = '2026-11-16'} = {}) {
  if (typeof csv !== 'string' || !csv.length) throw new Error('The paylist CSV is empty.');
  if (typeof key !== 'string' || key.length < 32) {
    throw new Error('AUTH_CREDENTIAL_KEY must contain at least 32 characters.');
  }
  const rows = parseDelimitedCsv(csv.replace(/^\uFEFF/u, ''));
  if (rows.length < 2) throw new Error('The paylist CSV is empty.');

  const headers = rows[0];
  const column = (name) => headers.indexOf(name);
  const emailColumn = column('E-mail');
  const merchantOrderColumn = column('Номер заказа');
  const dateColumn = column('Дата');
  const statusColumn = column('Статус');
  const productsColumn = column('Список товаров');
  if ([emailColumn, merchantOrderColumn, dateColumn, statusColumn, productsColumn].some((index) => index < 0)) {
    throw new Error('The paylist CSV is missing required columns.');
  }

  const summary = {
    paidRows: 0,
    returnedRows: 0,
    outsidePeriodRows: 0,
    unresolvedRows: 0,
    duplicatePaidOrders: 0,
    conflictingPaidOrders: 0,
    overFourCollectionEmails: 0,
    records: 0,
    groups: {1: 0, 2: 0, 3: 0, 4: 0}
  };
  const orders = new Map();
  const conflictedEmails = new Set();

  for (const row of rows.slice(1)) {
    const date = row[dateColumn]?.trim() ?? '';
    if (!paymentDateIsInPeriod(date, start, end)) {
      summary.outsidePeriodRows += 1;
      continue;
    }
    const status = row[statusColumn]?.trim() ?? '';
    if (status === 'Возвращен' || status === 'Частично возвращен') {
      summary.returnedRows += 1;
      continue;
    }
    if (status !== 'Выплачен') {
      summary.unresolvedRows += 1;
      continue;
    }

    summary.paidRows += 1;
    const email = normalizeRepeatBuyerEmail(row[emailColumn]);
    const merchantOrder = row[merchantOrderColumn]?.trim() ?? '';
    const count = paidCollectionCount(row[productsColumn]?.trim() ?? '');
    if (!email || !merchantOrder || count === null) {
      summary.unresolvedRows += 1;
      continue;
    }

    const previous = orders.get(merchantOrder);
    if (previous) {
      if (previous.email === email && previous.count === count) {
        summary.duplicatePaidOrders += 1;
      } else {
        conflictedEmails.add(previous.email);
        conflictedEmails.add(email);
        summary.conflictingPaidOrders += 1;
      }
      continue;
    }
    if (conflictedEmails.has(email)) {
      summary.conflictingPaidOrders += 1;
      continue;
    }
    orders.set(merchantOrder, {email, count});
  }

  const countsByEmail = new Map();
  for (const {email, count} of orders.values()) {
    if (conflictedEmails.has(email)) continue;
    countsByEmail.set(email, (countsByEmail.get(email) ?? 0) + count);
  }
  for (const [email, count] of countsByEmail) {
    if (count > 4) {
      countsByEmail.delete(email);
      summary.overFourCollectionEmails += 1;
    }
  }

  const records = [];
  for (const [email, count] of countsByEmail) {
    const emailHash = repeatBuyerEmailHash(email, key);
    records.push([emailHash, count]);
    summary.groups[count] += 1;
  }
  records.sort(([left], [right]) => left.localeCompare(right));
  summary.records = records.length;
  return {
    records,
    summary,
    sourceSha256: createHash('sha256').update(csv, 'utf8').digest('hex')
  };
}
