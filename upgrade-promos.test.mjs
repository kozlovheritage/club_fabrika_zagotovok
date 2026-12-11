import test from 'node:test';
import assert from 'node:assert/strict';
import {
  UPGRADE_PROMO_HASHES,
  isUpgradePromoHashAllowed,
  lookupUpgradePromo,
  normalizeUpgradePromoCode,
  redeemUpgradePromo,
  reserveUpgradePromo,
  upgradePromoCodeHash,
  validateUpgradePromoForOrder
} from './upgrade-promos.mjs';

const codeHash=UPGRADE_PROMO_HASHES[0];
const orderId='fz4-p-150000-0123456789abcdef-0123456789abcdef01234567-0123456789abcdef01234567';

test('only the five pre-seeded promo hashes are active; code text is not stored in source',()=>{
  assert.equal(UPGRADE_PROMO_HASHES.length,5);
  assert.ok(UPGRADE_PROMO_HASHES.every(hash=>/^[a-f0-9]{64}$/u.test(hash)));
  assert.equal(normalizeUpgradePromoCode('  fzup-0123456789abcdef01234567 '),'FZUP-0123456789ABCDEF01234567');
  const unknownHash=upgradePromoCodeHash('FZUP-0123456789ABCDEF01234567');
  assert.match(unknownHash,/^[a-f0-9]{64}$/u);
  assert.equal(isUpgradePromoHashAllowed(unknownHash),false);
  assert.equal(upgradePromoCodeHash('not-a-code'),null);
});

test('unknown and malformed codes cannot query the promo table',async()=>{
  const pool={async query(){throw new Error('unexpected database query');}};
  assert.equal(await lookupUpgradePromo(pool,'buyer@example.test','FZUP-0123456789ABCDEF01234567'),null);
  assert.equal(await lookupUpgradePromo(pool,'bad-email','FZUP-0123456789ABCDEF01234567'),null);
});

test('reservation atomically binds the code to one exact premium checkout and email',async()=>{
  const statements=[];
  const client={async query(sql,args=[]){
    statements.push({sql,args});
    if(sql.includes('pg_advisory_xact_lock'))return {rows:[],rowCount:0};
    if(sql.includes('SELECT 1 FROM club_upgrade_promos'))return {rows:[],rowCount:0};
    if(sql.includes('FROM club_cp_orders order_row'))return {rows:[{
      order_id:orderId,buyer_email:'buyer@example.test',tariff:'premium',amount_cents:'150000',
      test_mode:false,status:'pending',payment_provider:'cloudpayments'
    }],rowCount:1};
    if(sql.includes('FROM club_upgrade_promos WHERE code_hash'))return {rows:[{
      state:'issued',reserved_order_id:null,reserved_email:null
    }],rowCount:1};
    return {rows:[],rowCount:1};
  }};
  await reserveUpgradePromo(client,{
    codeHash,orderId,buyerEmail:'Buyer@Example.test',provider:'cloudpayments'
  });
  assert.ok(statements.some(entry=>entry.sql.includes("SET state='reserved'")&&entry.args[2]==='buyer@example.test'));
  assert.ok(statements.some(entry=>entry.sql.includes('SET upgrade_promo_hash=$2')&&entry.args[1]===codeHash));
});

test('a redeemed or incorrectly reserved code cannot grant or redeem access',async()=>{
  let state='reserved';
  let paymentOrder=orderId;
  let email='buyer@example.test';
  const client={async query(sql,args=[]){
    if(sql.includes('FROM club_upgrade_promos WHERE code_hash'))
      return {rows:[{state,reserved_order_id:paymentOrder,reserved_email:email}],rowCount:1};
    if(sql.startsWith('UPDATE club_upgrade_promos')){
      state='redeemed';
      return {rows:[{code_hash:args[0]}],rowCount:1};
    }
    throw new Error('Unexpected SQL: '+sql);
  }};
  const order={order_id:orderId,buyer_email:'buyer@example.test',tariff:'premium',
    amount_cents:'150000',test_mode:false,upgrade_promo_hash:codeHash};
  assert.equal(await validateUpgradePromoForOrder(client,order),true);
  assert.equal(await redeemUpgradePromo(client,order),true);
  assert.equal(await validateUpgradePromoForOrder(client,order),false);
  state='reserved';
  paymentOrder='another-order';
  assert.equal(await validateUpgradePromoForOrder(client,order),false);
});
