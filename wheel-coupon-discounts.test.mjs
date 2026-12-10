import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildWheelCouponRecords,
  lookupWheelCouponQuote,
  normalizeWheelCouponValues,
  planWheelCouponEntitlementRepair,
  redeemWheelCouponOrder,
  reserveWheelCouponOrder,
  wheelCouponDiscountForValues,
  wheelCouponEmailHash,
  wheelCouponNameTag
} from './wheel-coupon-discounts.mjs';

const key = 'test-auth-credential-key-with-at-least-32-characters';
const header = ['Номер заказа', 'E-mail', 'Статус'].join(';');
const row = (order, email, status) =>
  [order, email, status].map(value => `"${String(value).replaceAll('"', '""')}"`).join(';');

test('wheel prizes map paid wheel orders to keyed emails and exclude refunds', () => {
  const csv = [
    header,
    row('wheel-1', 'both@example.org', 'Выплачен'),
    row('wheel-2', 'both@example.org', 'Выплачен'),
    row('wheel-3', 'only@example.org', 'Выплачен'),
    row('wheel-4', 'returned@example.org', 'Возвращен')
  ].join('\n');
  const wheelOrders = [
    {paymentRef: 'wheel-1', status: 'paid', draws: [{prizeId: 'coupon_2000'}]},
    {paymentRef: 'wheel-2', status: 'paid', draws: [{prizeId: 'coupon_1000'}]},
    {paymentRef: 'wheel-3', status: 'paid', draws: [{prizeId: 'coupon_2000'}]},
    {paymentRef: 'wheel-4', status: 'refunded', draws: [{prizeId: 'coupon_2000'}]},
    {paymentRef: 'wheel-5', status: 'pending', draws: [{prizeId: 'coupon_1000'}]},
    {paymentRef: 'wheel-missing', status: 'paid', draws: [{prizeId: 'coupon_1000'}]},
    {paymentRef: 'wheel-6', status: 'paid', draws: [{prizeId: 'blender'}]}
  ];

  const result = buildWheelCouponRecords(csv, wheelOrders, key);
  assert.equal(result.summary.paidCouponAwards, 3);
  assert.equal(result.summary.returnedCouponAwards, 1);
  assert.equal(result.summary.unmatchedCouponAwards, 1);
  assert.equal(result.summary.eligibleEmails, 2);
  assert.equal(result.summary.emailsWithBoth, 1);
  assert.equal(result.summary.duplicateCouponAwardsIgnored, 1);
  assert.equal(result.summary.coupon1000, 0);
  assert.equal(result.summary.coupon2000, 2);
  assert.equal(JSON.stringify(result.records).includes('@'), false);
  assert.equal(result.records.length, 2);
  assert.equal(result.suppressedRecords.length, 1);
  assert.deepEqual(result.suppressedRecords.map(([, value]) => value), [1000]);
  assert.deepEqual(result.records.filter(([hash]) =>
    hash === wheelCouponEmailHash('both@example.org', key)).map(([, value]) => value), [2000]);
});

test('a customer can retain only one wheel coupon', () => {
  assert.deepEqual(normalizeWheelCouponValues([2000]), [2000]);
  assert.equal(wheelCouponDiscountForValues([2000]), 2000);
  assert.throws(() => normalizeWheelCouponValues([1000, 1000]));
  assert.throws(() => normalizeWheelCouponValues([1000, 2000, 1000]));
  assert.throws(() => normalizeWheelCouponValues([1000, 2000]));
  assert.throws(() => normalizeWheelCouponValues([500]));
});

test('the repair keeps the higher coupon and rejects unexpected Production rows', () => {
  const retained = [
    ['a'.repeat(64), 2000, 'b'.repeat(64)],
    ['c'.repeat(64), 1000, 'd'.repeat(64)]
  ];
  const suppressed = [['a'.repeat(64), 1000, 'e'.repeat(64)]];
  const current = [...retained, ...suppressed].map(([email_hash, coupon_value, source_order_hash]) => ({
    email_hash, coupon_value, source_order_hash
  }));
  assert.deepEqual(planWheelCouponEntitlementRepair(current, retained, suppressed), suppressed);
  assert.throws(() => planWheelCouponEntitlementRepair(
    current.slice(1), retained, suppressed
  ), /expected source/u);
  const withoutHigherCoupon = [['c'.repeat(64), 1000, 'd'.repeat(64)]];
  const inconsistentRows = [...withoutHigherCoupon, ...suppressed].map(([
    email_hash, coupon_value, source_order_hash
  ]) => ({email_hash, coupon_value, source_order_hash}));
  assert.throws(() => planWheelCouponEntitlementRepair(
    inconsistentRows, withoutHigherCoupon, suppressed
  ), /preserve the highest coupon/u);
});

test('wheel quote lookup returns only eligible entitlements and fails open', async () => {
  const expectedHash = wheelCouponEmailHash('buyer@example.org', key);
  const queries = [];
  const result = await lookupWheelCouponQuote({
    async query(sql, values) {
      queries.push({sql, values});
      if (sql.includes('club_wheel_coupon_redemptions')) return {rows: [], rowCount: 0};
      return {rows: [{coupon_value: 2000}, {coupon_value: 1000}], rowCount: 2};
    }
  }, 'Buyer@Example.org', key, {tariff: 'premium'});
  assert.deepEqual(result, {
    couponValues: [2000], reservedOrderId: null, status: 'checked'
  });
  assert.deepEqual(queries[0].values, [expectedHash]);
  assert.match(queries[1].sql, /ORDER BY coupon_value DESC\s+LIMIT 1/u);

  const unavailable = await lookupWheelCouponQuote({
    async query() { throw new Error('simulated database outage'); }
  }, 'buyer@example.org', key, {tariff: 'basic'});
  assert.deepEqual(unavailable, {
    couponValues: [], reservedOrderId: null, status: 'unavailable'
  });
});

test('an existing reservation is returned only for the same tariff, promo and buyer name', async () => {
  const orderId = 'fz4-p-579000-0123456789abcdef-0123456789abcdef01234567-0123456789abcdef01234567';
  const buyerNameTag = wheelCouponNameTag('Анна Петрова', key);
  const pool = {
    async query(sql) {
      if (sql.includes('club_wheel_coupon_redemptions')) {
        return {rowCount: 1, rows: [{
          order_id: orderId, coupon_values: [2000], tariff: 'premium',
          promo_input: '', buyer_name_tag: buyerNameTag
        }]};
      }
      throw new Error('The eligibility lookup must not run while a reservation exists.');
    }
  };
  const sameAttempt = await lookupWheelCouponQuote(pool, 'buyer@example.org', key, {
    tariff: 'premium', buyerName: 'Анна Петрова'
  });
  assert.deepEqual(sameAttempt, {
    couponValues: [2000], reservedOrderId: orderId, status: 'checked'
  });

  const changedName = await lookupWheelCouponQuote(pool, 'buyer@example.org', key, {
    tariff: 'premium', buyerName: 'Мария Петрова'
  });
  assert.deepEqual(changedName, {
    couponValues: [], reservedOrderId: null, status: 'checked'
  });
});

test('reservation is atomic and coupon redemption only happens after payment', async () => {
  const emailHash = wheelCouponEmailHash('buyer@example.org', key);
  const statements = [];
  const client = {
    async query(sql, values) {
      statements.push({sql, values});
      if (sql.includes('SELECT coupon_value, reserved_order_id')) {
        return {rowCount: 1, rows: [
          {coupon_value: 2000, reserved_order_id: null, redeemed_at: null}
        ]};
      }
      if (sql.includes('UPDATE club_wheel_coupon_eligibility') && sql.includes('RETURNING')) {
        return {rowCount: 1, rows: [{coupon_value: 2000}]};
      }
      return {rowCount: 1, rows: []};
    }
  };
  await reserveWheelCouponOrder(client, {
    orderId: 'fz4-p-579000-0123456789abcdef-0123456789abcdef01234567-0123456789abcdef01234567',
    emailHash,
    couponValues: [2000],
    tariff: 'premium',
    buyerNameTag: 'a'.repeat(64),
    provider: 'prodamus',
    priceRub: 5790
  });
  assert.equal(statements.some(item => item.sql.includes('INSERT INTO club_wheel_coupon_redemptions')), true);
  assert.equal(statements.flatMap(item => item.values || []).includes('buyer@example.org'), false);

  let redeemed = false;
  const redeemClient = {
    async query(sql, values) {
      if (sql.includes('SELECT email_hash,coupon_values,state')) {
        return redeemed ? {rowCount: 0, rows: []} : {
          rowCount: 1, rows: [{
            email_hash: emailHash, coupon_values: [2000], state: 'reserved'
          }]
        };
      }
      if (sql.includes('UPDATE club_wheel_coupon_eligibility')) {
        redeemed = true;
        assert.deepEqual(values.slice(0, 2), [emailHash, [2000]]);
        return {rowCount: 1, rows: []};
      }
      return {rowCount: 1, rows: []};
    }
  };
  assert.equal(await redeemWheelCouponOrder(redeemClient, 'paid-order'), true);
  assert.equal(await redeemWheelCouponOrder(redeemClient, 'paid-order'), false);
});

test('reservation refuses already held or redeemed coupon entitlements', async () => {
  await assert.rejects(reserveWheelCouponOrder({
    async query(sql) {
      if (sql.includes('SELECT coupon_value, reserved_order_id')) {
        return {rowCount: 1, rows: [{coupon_value: 2000, reserved_order_id: 'other-order', redeemed_at: null}]};
      }
      throw new Error('unexpected query');
    }
  }, {
    orderId: 'new-order',
    emailHash: 'a'.repeat(64),
    couponValues: [2000],
    tariff: 'basic',
    provider: 'prodamus',
    priceRub: 4990
  }), /закреплена/u);
});
