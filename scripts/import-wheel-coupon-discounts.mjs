import {readFile} from 'node:fs/promises';
import {buildWheelCouponRecords} from '../wheel-coupon-discounts.mjs';

const flags = new Set(process.argv.slice(2).filter(value => value.startsWith('--')));
const paths = process.argv.slice(2).filter(value => !value.startsWith('--'));
const [paylistPath, wheelOrdersPath] = paths;
const apply = flags.has('--apply');
const confirmedProduction = flags.has('--confirmed-production');

function summaryLine(summary, recordCount) {
  return JSON.stringify({
    paidCouponAwards: summary.paidCouponAwards,
    returnedCouponAwards: summary.returnedCouponAwards,
    unmatchedCouponAwards: summary.unmatchedCouponAwards,
    conflictingCouponAwards: summary.conflictingCouponAwards,
    duplicateSameValueAwards: summary.duplicateSameValueAwards,
    duplicateCouponAwardsIgnored: summary.duplicateCouponAwardsIgnored,
    eligibleEmails: summary.eligibleEmails,
    eligibleRecords: recordCount,
    coupon1000: summary.coupon1000,
    coupon2000: summary.coupon2000
  });
}

async function main() {
  if (!paylistPath || !wheelOrdersPath) {
    throw new Error('Pass the payment-list CSV and sanitized wheel orders JSON paths.');
  }
  if (apply && !confirmedProduction) {
    throw new Error('A database write requires both --apply and --confirmed-production.');
  }
  if (apply && process.env.NODE_ENV === 'production' && !confirmedProduction) {
    throw new Error('Refusing a production import without --confirmed-production.');
  }

  const [csv, wheelJson] = await Promise.all([
    readFile(paylistPath, 'utf8'),
    readFile(wheelOrdersPath, 'utf8')
  ]);
  const wheelData = JSON.parse(wheelJson);
  const wheelOrders = Array.isArray(wheelData) ? wheelData : wheelData?.orders;
  const {records, summary, sourceDigest} = buildWheelCouponRecords(
    csv,
    wheelOrders,
    process.env.AUTH_CREDENTIAL_KEY
  );
  process.stdout.write(`Dry run: ${summaryLine(summary, records.length)}\n`);
  if (summary.unmatchedCouponAwards || summary.conflictingCouponAwards ||
      summary.duplicateSameValueAwards || !records.length) {
    throw new Error('The source contains unmatched or ambiguous coupon records. No data was imported.');
  }
  if (!apply) return;
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required for --apply.');

  const {default: pg} = await import('pg');
  const pool = new pg.Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.PGSSL === 'false' ? false : {rejectUnauthorized: false}
  });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const existing = await client.query(
      `SELECT
         (SELECT count(*)::integer FROM club_wheel_coupon_eligibility) AS entitlements,
         (SELECT count(*)::integer FROM club_wheel_coupon_imports) AS imports`
    );
    if (Number(existing.rows[0]?.entitlements) || Number(existing.rows[0]?.imports)) {
      throw new Error('Wheel coupon data already exists. Refusing to replace or merge it.');
    }
    for (let offset = 0; offset < records.length; offset += 200) {
      const batch = records.slice(offset, offset + 200);
      const values = [];
      const placeholders = batch.map(([emailHash, couponValue, sourceOrderHash], index) => {
        const first = index * 3 + 1;
        values.push(emailHash, couponValue, sourceOrderHash);
        return `($${first},$${first + 1},$${first + 2})`;
      });
      await client.query(
        `INSERT INTO club_wheel_coupon_eligibility (email_hash,coupon_value,source_order_hash)
         VALUES ${placeholders.join(',')}`,
        values
      );
    }
    await client.query(
      `INSERT INTO club_wheel_coupon_imports
         (id,eligible_emails,coupon_1000_count,coupon_2000_count,source_digest)
       VALUES (1,$1,$2,$3,$4)`,
      [summary.eligibleEmails, summary.coupon1000, summary.coupon2000, sourceDigest]
    );
    await client.query('COMMIT');
    process.stdout.write('Wheel coupon eligibility imported as keyed email hashes only.\n');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch(error => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
