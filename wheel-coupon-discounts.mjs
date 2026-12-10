import {createHash, createHmac} from 'node:crypto';
import {normalizeRepeatBuyerEmail, parseDelimitedCsv} from './repeat-buyer-discounts.mjs';

export const WHEEL_COUPON_DISCOUNTS = Object.freeze({
  coupon_1000: 1000,
  coupon_2000: 2000
});
export const MAX_PERSONAL_DISCOUNT_RUB = 4490;

export class WheelCouponReservationError extends Error {
  constructor() {
    super('Эта скидка уже закреплена за другой попыткой оплаты. Обновите цену и попробуйте ещё раз.');
    this.name = 'WheelCouponReservationError';
    this.status = 409;
  }
}

function requireKey(key) {
  if (typeof key !== 'string' || key.length < 32) {
    throw new Error('AUTH_CREDENTIAL_KEY must contain at least 32 characters.');
  }
}

export function wheelCouponEmailHash(value, key) {
  const email = normalizeRepeatBuyerEmail(value);
  if (!email) throw new Error('A valid email is required.');
  requireKey(key);
  return createHmac('sha256', key)
    .update(`club-wheel-coupon:v1\u0000${email}`)
    .digest('hex');
}

export function wheelCouponNameTag(value, key) {
  const name = String(value ?? '').trim().replace(/\s+/gu, ' ');
  if (!name) return null;
  requireKey(key);
  return createHmac('sha256', key)
    .update(`club-wheel-coupon-name:v1\u0000${name}`)
    .digest('hex');
}

export function normalizeWheelCouponValues(values) {
  if (!Array.isArray(values) || values.length > 1 ||
      values.some((value) => ![1000, 2000].includes(Number(value)))) {
    throw new Error('Invalid wheel coupon values.');
  }
  const normalized = values.map(Number);
  if (new Set(normalized).size !== normalized.length) {
    throw new Error('A wheel coupon value can only be used once.');
  }
  return normalized.sort((left, right) => left - right);
}

export function wheelCouponDiscountForValues(values) {
  return normalizeWheelCouponValues(values).reduce((total, value) => total + value, 0);
}

export async function lookupWheelCouponQuote(pool, email, key, {
  enabled = true,
  tariff,
  promoInput = '',
  buyerName
} = {}) {
  if (!enabled) return {couponValues: [], reservedOrderId: null, status: 'disabled'};
  try {
    const emailHash = wheelCouponEmailHash(email, key);
    const promo = String(promoInput ?? '').trim().toUpperCase().split(/[\s,;]+/u).filter(Boolean).join(' ');
    const buyerNameTag = wheelCouponNameTag(buyerName, key);
    const reserved = await pool.query(
      `SELECT order_id, coupon_values, tariff, promo_input, buyer_name_tag
         FROM club_wheel_coupon_redemptions
        WHERE email_hash=$1 AND state='reserved'
        ORDER BY created_at
        LIMIT 1`,
      [emailHash]
    );
    if (reserved.rowCount) {
      const row = reserved.rows[0];
      const matches = row.tariff === tariff &&
        row.promo_input === promo &&
        (row.buyer_name_tag || null) === buyerNameTag;
      return matches
        ? {
            couponValues: normalizeWheelCouponValues(row.coupon_values),
            reservedOrderId: String(row.order_id),
            status: 'checked'
          }
        : {couponValues: [], reservedOrderId: null, status: 'checked'};
    }
    const result = await pool.query(
      `SELECT coupon_value
         FROM club_wheel_coupon_eligibility
        WHERE email_hash=$1 AND redeemed_at IS NULL AND reserved_order_id IS NULL
        ORDER BY coupon_value DESC
        LIMIT 1`,
      [emailHash]
    );
    return {
      couponValues: normalizeWheelCouponValues(
        result.rows.slice(0, 1).map((row) => Number(row.coupon_value))
      ),
      reservedOrderId: null,
      status: 'checked'
    };
  } catch {
    return {couponValues: [], reservedOrderId: null, status: 'unavailable'};
  }
}

export async function reserveWheelCouponOrder(client, {
  orderId,
  emailHash,
  couponValues,
  tariff,
  promoInput = '',
  buyerNameTag = null,
  provider,
  priceRub
}) {
  const values = normalizeWheelCouponValues(couponValues);
  if (!values.length) return true;
  if (!/^[A-Za-z0-9_-]{1,180}$/u.test(String(orderId)) ||
      !/^[0-9a-f]{64}$/u.test(String(emailHash)) ||
      !['basic', 'premium'].includes(tariff) ||
      !['prodamus', 'cloudpayments'].includes(provider) ||
      !Number.isSafeInteger(priceRub) || priceRub < 1) {
    throw new Error('Invalid wheel coupon reservation.');
  }
  try {
    const locked = await client.query(
      `SELECT coupon_value, reserved_order_id, redeemed_at
         FROM club_wheel_coupon_eligibility
        WHERE email_hash=$1 AND coupon_value=ANY($2::smallint[])
        FOR UPDATE`,
      [emailHash, values]
    );
    if (locked.rowCount !== values.length ||
        locked.rows.some((row) => row.reserved_order_id || row.redeemed_at)) {
      throw new WheelCouponReservationError();
    }
    const updated = await client.query(
      `UPDATE club_wheel_coupon_eligibility
          SET reserved_order_id=$3
        WHERE email_hash=$1 AND coupon_value=ANY($2::smallint[])
          AND reserved_order_id IS NULL AND redeemed_at IS NULL
        RETURNING coupon_value`,
      [emailHash, values, orderId]
    );
    if (updated.rowCount !== values.length) throw new WheelCouponReservationError();
    await client.query(
      `INSERT INTO club_wheel_coupon_redemptions
         (order_id,email_hash,coupon_values,tariff,promo_input,buyer_name_tag,provider,price_rub)
       VALUES ($1,$2,$3::smallint[],$4,$5,$6,$7,$8)`,
      [orderId, emailHash, values, tariff,
        String(promoInput ?? '').trim().toUpperCase().split(/[\s,;]+/u).filter(Boolean).join(' '),
        buyerNameTag, provider, priceRub]
    );
    return true;
  } catch (error) {
    if (error instanceof WheelCouponReservationError) throw error;
    if (error?.code === '23505') throw new WheelCouponReservationError();
    throw error;
  }
}

export async function getReservedWheelCouponOrder(pool, orderId, emailHash) {
  const result = await pool.query(
    `SELECT order_id,email_hash,coupon_values,tariff,promo_input,buyer_name_tag,provider,price_rub,state
       FROM club_wheel_coupon_redemptions
      WHERE order_id=$1 AND email_hash=$2 AND state='reserved'`,
    [orderId, emailHash]
  );
  return result.rows[0] || null;
}

export async function redeemWheelCouponOrder(client, orderId) {
  const found = await client.query(
    `SELECT email_hash,coupon_values,state
       FROM club_wheel_coupon_redemptions
      WHERE order_id=$1
      FOR UPDATE`,
    [orderId]
  );
  if (!found.rowCount || found.rows[0].state === 'redeemed') return false;
  const {email_hash: emailHash, coupon_values: rawValues} = found.rows[0];
  const values = normalizeWheelCouponValues(rawValues);
  const redeemed = await client.query(
    `UPDATE club_wheel_coupon_eligibility
        SET redeemed_at=COALESCE(redeemed_at,now()), reserved_order_id=NULL
      WHERE email_hash=$1 AND coupon_value=ANY($2::smallint[])
        AND reserved_order_id=$3 AND redeemed_at IS NULL
      RETURNING coupon_value`,
    [emailHash, values, orderId]
  );
  if (redeemed.rowCount !== values.length) {
    throw new Error('Reserved wheel coupon entitlement does not match the paid order.');
  }
  await client.query(
    `UPDATE club_wheel_coupon_redemptions
        SET state='redeemed',redeemed_at=COALESCE(redeemed_at,now())
      WHERE order_id=$1 AND state='reserved'`,
    [orderId]
  );
  return true;
}

export function buildWheelCouponRecords(csv, wheelOrders, key) {
  if (typeof csv !== 'string' || !csv.length) throw new Error('The paylist CSV is empty.');
  requireKey(key);
  if (!Array.isArray(wheelOrders)) throw new Error('Wheel order export must be an array.');
  const rows = parseDelimitedCsv(csv.replace(/^\uFEFF/u, ''));
  if (rows.length < 2) throw new Error('The paylist CSV is empty.');
  const headers = rows[0];
  const columns = {
    order: headers.indexOf('Номер заказа'),
    email: headers.indexOf('E-mail'),
    status: headers.indexOf('Статус')
  };
  if (Object.values(columns).some((index) => index < 0)) {
    throw new Error('The paylist CSV is missing required columns.');
  }

  const paymentRows = new Map();
  for (const row of rows.slice(1)) {
    const order = String(row[columns.order] ?? '').trim();
    if (!order) continue;
    const existing = paymentRows.get(order) || {paidEmails: new Set(), returned: false};
    const status = String(row[columns.status] ?? '').trim();
    if (status === 'Выплачен') {
      const email = normalizeRepeatBuyerEmail(row[columns.email]);
      if (email) existing.paidEmails.add(email);
    } else if (status === 'Возвращен' || status === 'Частично возвращен') {
      existing.returned = true;
    }
    paymentRows.set(order, existing);
  }

  const summary = {
    paidCouponAwards: 0,
    returnedCouponAwards: 0,
    unmatchedCouponAwards: 0,
    conflictingCouponAwards: 0,
    duplicateSameValueAwards: 0,
    duplicateCouponAwardsIgnored: 0,
    eligibleEmails: 0,
    coupon1000: 0,
    coupon2000: 0,
    emailsWithBoth: 0
  };
  const byEmail = new Map();
  const seenOrderPrizes = new Set();
  for (const order of wheelOrders) {
    if (typeof order?.paymentRef !== 'string') continue;
    const draws = Array.isArray(order.draws) ? order.draws : [];
    for (const draw of draws) {
      const value = WHEEL_COUPON_DISCOUNTS[String(draw?.prizeId ?? '')];
      if (!value) continue;
      const orderPrize = `${order.paymentRef}:${value}`;
      if (seenOrderPrizes.has(orderPrize)) continue;
      seenOrderPrizes.add(orderPrize);
      if (order.status === 'refunded' || order.status === 'cancelled') {
        summary.returnedCouponAwards += 1;
        continue;
      }
      if (order.status !== 'paid') continue;
      const payment = paymentRows.get(order.paymentRef);
      if (!payment) {
        summary.unmatchedCouponAwards += 1;
        continue;
      }
      if (payment.returned) {
        summary.returnedCouponAwards += 1;
        continue;
      }
      if (payment.paidEmails.size !== 1) {
        summary.conflictingCouponAwards += 1;
        continue;
      }
      summary.paidCouponAwards += 1;
      const email = [...payment.paidEmails][0];
      const values = byEmail.get(email) || new Map();
      if (values.has(value)) {
        summary.duplicateSameValueAwards += 1;
        continue;
      }
      const sourceOrderHash = createHash('sha256')
        .update(`club-wheel-coupon-source-order:v1\u0000${order.paymentRef}`)
        .digest('hex');
      values.set(value, sourceOrderHash);
      byEmail.set(email, values);
    }
  }

  const records = [];
  const suppressedRecords = [];
  for (const [email, values] of byEmail) {
    const emailHash = wheelCouponEmailHash(email, key);
    const retainedValue = values.has(2000) ? 2000 : 1000;
    const retainedSourceOrderHash = values.get(retainedValue);
    records.push([emailHash, retainedValue, retainedSourceOrderHash]);
    if (retainedValue === 1000) summary.coupon1000 += 1;
    if (retainedValue === 2000) summary.coupon2000 += 1;
    if (values.size > 1) {
      summary.duplicateCouponAwardsIgnored += values.size - 1;
      for (const [value, sourceOrderHash] of values) {
        if (value !== retainedValue) suppressedRecords.push([emailHash, value, sourceOrderHash]);
      }
    }
    if (values.has(1000) && values.has(2000)) summary.emailsWithBoth += 1;
  }
  records.sort(([leftHash, leftValue], [rightHash, rightValue]) =>
    leftHash.localeCompare(rightHash) || leftValue - rightValue);
  summary.eligibleEmails = byEmail.size;
  return {
    records,
    suppressedRecords,
    summary,
    sourceDigest: createHash('sha256').update(JSON.stringify(records)).digest('hex')
  };
}

export function planWheelCouponEntitlementRepair(currentRows, records, suppressedRecords) {
  if (!Array.isArray(currentRows) || !Array.isArray(records) || !Array.isArray(suppressedRecords)) {
    throw new Error('Wheel coupon repair inputs must be arrays.');
  }
  const expected = new Map();
  for (const [emailHash, value, sourceOrderHash] of [...records, ...suppressedRecords]) {
    const key = `${emailHash}:${value}`;
    if (expected.has(key)) throw new Error('The source contains duplicate coupon rows.');
    expected.set(key, sourceOrderHash);
  }
  const current = new Map();
  for (const row of currentRows) {
    const emailHash = String(row.email_hash ?? '').trim();
    const sourceOrderHash = String(row.source_order_hash ?? '').trim();
    const value = Number(row.coupon_value);
    const key = `${emailHash}:${value}`;
    if (!/^[0-9a-f]{64}$/u.test(emailHash) ||
        !/^[0-9a-f]{64}$/u.test(sourceOrderHash) ||
        ![1000, 2000].includes(value) || current.has(key)) {
      throw new Error('Production coupon rows do not match the expected source.');
    }
    current.set(key, sourceOrderHash);
  }
  if (current.size !== expected.size ||
      [...expected].some(([key, sourceHash]) => current.get(key) !== sourceHash)) {
    throw new Error('Production coupon rows do not match the expected source.');
  }
  for (const [emailHash, value] of suppressedRecords) {
    if (value !== 1000 || !records.some(([recordEmailHash, retainedValue]) =>
      recordEmailHash === emailHash && retainedValue === 2000)) {
      throw new Error('The repair would not preserve the highest coupon.');
    }
  }
  return suppressedRecords;
}
