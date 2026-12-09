import {readFile} from 'node:fs/promises';
import {buildRepeatBuyerRecords} from '../repeat-buyer-discounts.mjs';

const args = new Set(process.argv.slice(2).filter((value) => value.startsWith('--')));
const inputPath = process.argv.slice(2).find((value) => !value.startsWith('--'));
const apply = args.has('--apply');
const replace = args.has('--replace');
const confirmedProduction = args.has('--confirmed-production');

function safeSummary(summary) {
  return JSON.stringify({
    eligibleProfiles: summary.records,
    groups: summary.groups,
    paidRows: summary.paidRows,
    returnedRows: summary.returnedRows,
    unresolvedRows: summary.unresolvedRows,
    outsidePeriodRows: summary.outsidePeriodRows,
    duplicatePaidOrders: summary.duplicatePaidOrders,
    conflictingPaidOrders: summary.conflictingPaidOrders,
    overFourCollectionEmails: summary.overFourCollectionEmails
  });
}

async function main() {
  if (!inputPath) throw new Error('Pass the payment-history CSV path.');
  if (apply && !confirmedProduction) {
    throw new Error('A database write requires both --apply and --confirmed-production.');
  }
  if (process.env.NODE_ENV === 'production' && !confirmedProduction) {
    throw new Error('Refusing a production import without --confirmed-production.');
  }
  const csv = await readFile(inputPath, 'utf8');
  const {records, summary, sourceSha256} = buildRepeatBuyerRecords(
    csv,
    process.env.AUTH_CREDENTIAL_KEY,
    {start: '2026-11-12', end: '2026-11-16'}
  );
  if (summary.conflictingPaidOrders > 0 || summary.overFourCollectionEmails > 0) {
    throw new Error('The source contains ambiguous history. Review the aggregate report before importing.');
  }
  process.stdout.write(`Dry run: ${safeSummary(summary)}\n`);
  if (!apply) return;
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required for --apply.');
  const {default: pg} = await import('pg');
  const {Pool} = pg;
  const pool = new Pool({connectionString: process.env.DATABASE_URL});
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const existing = await client.query(
      `SELECT
         (SELECT COUNT(*)::int FROM club_repeat_buyer_discount_eligibility) AS records,
         (SELECT COUNT(*)::int FROM club_repeat_buyer_discount_imports) AS imports`
    );
    if ((existing.rows[0].records > 0 || existing.rows[0].imports > 0) && !replace) {
      throw new Error('Eligibility data already exists; use --replace only after reviewing the current import.');
    }
    if (replace) {
      await client.query('DELETE FROM club_repeat_buyer_discount_eligibility');
      await client.query('DELETE FROM club_repeat_buyer_discount_imports');
    }
    for (let offset = 0; offset < records.length; offset += 250) {
      const batch = records.slice(offset, offset + 250);
      const values = [];
      const placeholders = batch.map(([hash, count], index) => {
        values.push(hash, count);
        const first = index * 2 + 1;
        return `($${first}, $${first + 1})`;
      });
      await client.query(
        `INSERT INTO club_repeat_buyer_discount_eligibility (email_hash, collection_count)
         VALUES ${placeholders.join(', ')}`,
        values
      );
    }
    await client.query(
      `INSERT INTO club_repeat_buyer_discount_imports
         (id, record_count, source_sha256, period_start, period_end)
       VALUES (1, $1, $2, DATE '2026-11-12', DATE '2026-11-16')`,
      [records.length, sourceSha256]
    );
    await client.query('COMMIT');
    process.stdout.write('Eligibility hashes imported. Raw emails were not stored.\n');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
