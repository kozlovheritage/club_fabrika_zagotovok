import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildRepeatBuyerRecords,
  lookupRepeatBuyerCount,
  lookupRepeatBuyerQuoteCount,
  repeatBuyerDiscountForCount,
  repeatBuyerEmailHash,
  RepeatBuyerHistoryUnavailableError
} from './repeat-buyer-discounts.mjs';

const key = 'test-auth-credential-key-with-at-least-32-characters';
const headers = [
  'ID заказа', 'Номер заказа', 'Дата', 'Телефон', 'E-mail', 'Метод оплаты',
  'Сумма', 'Расчетная', 'К выплате', 'Статус', 'Список товаров'
];
const csvRow = (order, date, email, status, product) =>
  ['id', order, date, 'DO_NOT_IMPORT_PHONE', email, 'Карта', '1', '1', '1', status, product]
    .map((value) => `"${String(value).replaceAll('"', '""')}"`)
    .join(';');

test('repeat-buyer tiers match the approved fixed discounts', () => {
  assert.deepEqual(
    [1, 2, 3, 4].map((count) => repeatBuyerDiscountForCount(count)),
    [500, 700, 1100, 2490]
  );
  assert.deepEqual(
    [1, 2, 3, 4].map((count) => repeatBuyerDiscountForCount(count, 'basic')),
    [500, 500, 1000, 1000]
  );
  assert.equal(repeatBuyerDiscountForCount(0), 0);
  assert.throws(() => repeatBuyerDiscountForCount(5));
});

test('email lookup hash is normalized, full-length and domain-separated', () => {
  assert.equal(repeatBuyerEmailHash(' Buyer@Example.org ', key), repeatBuyerEmailHash('buyer@example.org', key));
  assert.match(repeatBuyerEmailHash('buyer@example.org', key), /^[0-9a-f]{64}$/u);
  assert.notEqual(repeatBuyerEmailHash('buyer@example.org', key), repeatBuyerEmailHash('buyer@example.org', key + 'x'));
  assert.throws(() => repeatBuyerEmailHash('not-an-email', key));
});

test('history import counts unique paid orders and excludes returns and ambiguous rows', () => {
  const rows = [
    csvRow('a-1', '2026-11-12 10:00:00', 'one@example.org', 'Выплачен', 'Набор из 2 сборника'),
    csvRow('a-1', '2026-11-12 10:00:00', 'one@example.org', 'Выплачен', 'Набор из 2 сборника'),
    csvRow('a-2', '2026-11-13 10:00:00', 'one@example.org', 'Выплачен', 'Лёгкая морозилка'),
    csvRow('b-1', '14.11.2026 12:00:00', 'three@example.org', 'Выплачен', 'Набор из 3 сборника'),
    csvRow('c-1', '2026-11-16 22:00:00', 'four@example.org', 'Выплачен', 'Набор из 4 сборника'),
    csvRow('d-1', '2026-11-12 10:00:00', 'over@example.org', 'Выплачен', 'Набор из 4 сборника'),
    csvRow('d-2', '2026-11-12 11:00:00', 'over@example.org', 'Выплачен', 'Ленивый ресторан дома'),
    csvRow('e-1', '2026-11-12 10:00:00', 'returned@example.org', 'Возвращен', 'Лёгкая морозилка'),
    csvRow('f-1', '2026-11-11 23:59:59', 'outside@example.org', 'Выплачен', 'Лёгкая морозилка'),
    csvRow('g-1', '2026-11-12 10:00:00', 'unknown@example.org', 'Выплачен', 'Неизвестный товар'),
    csvRow('', '2026-11-12 10:00:00', 'no-order@example.org', 'Выплачен', 'Лёгкая морозилка')
  ];
  const {records, summary} = buildRepeatBuyerRecords([headers.join(';'), ...rows].join('\n'), key);
  assert.equal(summary.records, 3);
  assert.deepEqual(summary.groups, {1: 0, 2: 0, 3: 2, 4: 1});
  assert.equal(summary.duplicatePaidOrders, 1);
  assert.equal(summary.returnedRows, 1);
  assert.equal(summary.outsidePeriodRows, 1);
  assert.equal(summary.unresolvedRows, 2);
  assert.equal(summary.overFourCollectionEmails, 1);
  assert.equal(records.some(([hash]) => hash.includes('@')), false);
  assert.deepEqual(records.map(([, count]) => count).sort(), [3, 3, 4]);
});

test('conflicting rows for one merchant order exclude both affected emails', () => {
  const rows = [
    csvRow('conflict', '2026-11-12 10:00:00', 'one@example.org', 'Выплачен', 'Набор из 2 сборника'),
    csvRow('conflict', '2026-11-12 10:00:00', 'other@example.org', 'Выплачен', 'Набор из 3 сборника'),
    csvRow('safe', '2026-11-12 11:00:00', 'safe@example.org', 'Выплачен', 'Лёгкая морозилка')
  ];
  const {records, summary} = buildRepeatBuyerRecords([headers.join(';'), ...rows].join('\n'), key);
  assert.equal(summary.conflictingPaidOrders, 1);
  assert.equal(summary.records, 1);
  assert.deepEqual(records.map(([, count]) => count), [1]);
});

test('lookup never reads history when disabled and fails closed before import', async () => {
  let calls = 0;
  const pool = {
    async query(_sql, values) {
      calls += 1;
      assert.match(values[0], /^[0-9a-f]{64}$/u);
      return {rows: [{imported_record_count: null, collection_count: null}]};
    }
  };
  assert.equal(await lookupRepeatBuyerCount(pool, 'buyer@example.org', key, false), 0);
  assert.equal(calls, 0);
  await assert.rejects(
    lookupRepeatBuyerCount(pool, 'buyer@example.org', key, true),
    RepeatBuyerHistoryUnavailableError
  );
});

test('lookup returns only the count tier after a completed import', async () => {
  const expectedHash = repeatBuyerEmailHash('buyer@example.org', key);
  let calls = 0;
  const pool = {
    async query(sql, values) {
      calls += 1;
      assert.match(sql, /club_repeat_buyer_discount_imports/u);
      assert.deepEqual(values, [expectedHash]);
      return {rows: [{imported_record_count: 524, collection_count: 3}]};
    }
  };
  assert.equal(await lookupRepeatBuyerCount(pool, 'Buyer@Example.org', key, true), 3);
  assert.equal(calls, 1);
});

test('quote lookup returns no history discount when the eligibility lookup is unavailable', async () => {
  const disabled = await lookupRepeatBuyerQuoteCount({
    async query() { throw new Error('must not query when disabled'); }
  }, 'buyer@example.org', key, false);
  assert.deepEqual(disabled, {
    repeatBuyerCount: 0,
    repeatBuyerHistoryStatus: 'disabled'
  });

  const unavailable = await lookupRepeatBuyerQuoteCount({
    async query() { throw new Error('simulated history table outage'); }
  }, 'buyer@example.org', key, true);
  assert.deepEqual(unavailable, {
    repeatBuyerCount: 0,
    repeatBuyerHistoryStatus: 'unavailable'
  });

  const checked = await lookupRepeatBuyerQuoteCount({
    async query() {
      return {rows: [{imported_record_count: 524, collection_count: 2}]};
    }
  }, 'buyer@example.org', key, true);
  assert.deepEqual(checked, {
    repeatBuyerCount: 2,
    repeatBuyerHistoryStatus: 'checked'
  });
});
