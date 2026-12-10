import {readFile} from 'node:fs/promises';
import {
  buildWheelCouponRecords,
  planWheelCouponEntitlementRepair
} from '../wheel-coupon-discounts.mjs';

const flags = new Set(process.argv.slice(2).filter(value => value.startsWith('--')));
const paths = process.argv.slice(2).filter(value => !value.startsWith('--'));
const [paylistPath, wheelOrdersPath] = paths;
const apply = flags.has('--apply');
const confirmedProduction = flags.has('--confirmed-production');

function summaryLine(summary, recordCount) {
  return JSON.stringify({
    paidCouponAwards: summary.paidCouponAwards,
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
    throw new Error('Refusing a production repair without --confirmed-production.');
  }

  const [csv, wheelJson] = await Promise.all([
    readFile(paylistPath, 'utf8'),
    readFile(wheelOrdersPath, 'utf8')
  ]);
  const wheelData = JSON.parse(wheelJson);
  const wheelOrders = Array.isArray(wheelData) ? wheelData : wheelData?.orders;
  const {records, suppressedRecords, summary, sourceDigest} = buildWheelCouponRecords(
    csv,
    wheelOrders,
    process.env.AUTH_CREDENTIAL_KEY
  );
  process.stdout.write(`Dry run: ${summaryLine(summary, records.length)}\n`);
  if (summary.unmatchedCouponAwards || summary.conflictingCouponAwards ||
      summary.duplicateSameValueAwards || summary.duplicateCouponAwardsIgnored !== 3 ||
      records.length !== summary.eligibleEmails) {
    throw new Error('The source differs from the approved three-record repair. Nothing was changed.');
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
    const currentRows = await client.query(
      `SELECT email_hash,coupon_value,source_order_hash,reserved_order_id,redeemed_at
         FROM club_wheel_coupon_eligibility
        ORDER BY email_hash,coupon_value
        FOR UPDATE`
    );
    const suppressed = planWheelCouponEntitlementRepair(
      currentRows.rows,
      records,
      suppressedRecords
    );
    if (suppressed.length !== 3 ||
        currentRows.rows.some(row => row.reserved_order_id || row.redeemed_at)) {
      throw new Error('Coupon records are reserved, redeemed, or no longer match the approved repair.');
    }
    const activeRedemptions = await client.query(
      'SELECT count(*)::integer AS count FROM club_wheel_coupon_redemptions'
    );
    if (Number(activeRedemptions.rows[0]?.count) !== 0) {
      throw new Error('Coupon checkout attempts exist. Review them before repairing entitlements.');
    }
    const imported = await client.query(
      `SELECT eligible_emails,coupon_1000_count,coupon_2000_count
         FROM club_wheel_coupon_imports
        WHERE id=1
        FOR UPDATE`
    );
    const metadata = imported.rows[0];
    if (!metadata ||
        Number(metadata.eligible_emails) !== summary.eligibleEmails ||
        Number(metadata.coupon_1000_count) !== summary.coupon1000 + suppressed.length ||
        Number(metadata.coupon_2000_count) !== summary.coupon2000) {
      throw new Error('Import metadata does not match the approved three-record repair.');
    }

    for (const [emailHash, couponValue, sourceOrderHash] of suppressed) {
      const removed = await client.query(
        `DELETE FROM club_wheel_coupon_eligibility
          WHERE email_hash=$1 AND coupon_value=$2 AND source_order_hash=$3
            AND reserved_order_id IS NULL AND redeemed_at IS NULL`,
        [emailHash, couponValue, sourceOrderHash]
      );
      if (removed.rowCount !== 1) {
        throw new Error('A duplicate coupon changed during repair. No changes were committed.');
      }
    }
    const updated = await client.query(
      `UPDATE club_wheel_coupon_imports
          SET eligible_emails=$1,coupon_1000_count=$2,coupon_2000_count=$3,source_digest=$4
        WHERE id=1 AND eligible_emails=$5 AND coupon_1000_count=$6 AND coupon_2000_count=$7`,
      [
        summary.eligibleEmails,
        summary.coupon1000,
        summary.coupon2000,
        sourceDigest,
        Number(metadata.eligible_emails),
        Number(metadata.coupon_1000_count),
        Number(metadata.coupon_2000_count)
      ]
    );
    if (updated.rowCount !== 1) throw new Error('Import metadata changed during repair.');
    await client.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS club_wheel_coupon_one_value_per_email
         ON club_wheel_coupon_eligibility (email_hash)`
    );
    const verified = await client.query(
      `SELECT count(*)::integer AS records,
              count(DISTINCT email_hash)::integer AS emails,
              count(*) FILTER (WHERE coupon_value=1000)::integer AS coupon_1000,
              count(*) FILTER (WHERE coupon_value=2000)::integer AS coupon_2000
         FROM club_wheel_coupon_eligibility`
    );
    const result = verified.rows[0];
    if (Number(result.records) !== records.length ||
        Number(result.emails) !== summary.eligibleEmails ||
        Number(result.coupon_1000) !== summary.coupon1000 ||
        Number(result.coupon_2000) !== summary.coupon2000) {
      throw new Error('Repaired coupon totals do not match the approved source.');
    }
    await client.query('COMMIT');
    process.stdout.write('The approved duplicate awards were repaired; only keyed email hashes remain.\n');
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
