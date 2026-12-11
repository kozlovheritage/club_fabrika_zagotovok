import crypto from 'node:crypto';

const CODE_PATTERN=/^FZUP-[A-F0-9]{24}$/u;
const EMAIL_PATTERN=/^[^\s@]+@[^\s@]+\.[^\s@]+$/u;
const ORDER_PATTERN=/^fz[34]-p-[1-9]\d{2,8}-[0-9a-f]{16}-[0-9a-f]{24}-[0-9a-f]{24}$/u;
const PRICE_CENTS=150000;

export const UPGRADE_PROMO_HASHES=Object.freeze([
  '65ab84a3f2daf796f842ae7c4c07370efea178bdac1a466d3b1b7aa2a8f3b5bb',
  'ef17ed362ba978c4e6c2ed4434e380e7e28113e683a77c902f890b7aba735b9e',
  '98bb0b0c6b816dd0115c6b535c438f3557a2b36a4298403dcb103ca537e3d47a',
  '097b0f23679001d437c42aa362364c1ffe04e36417e5e92425f5b36f23c37b65',
  '8ca676f94b5f313aa3ec8b1e07c4c2c457c9b5312ecf127932e52d6cafa15e45',
]);
const PROMO_HASH_SET=new Set(UPGRADE_PROMO_HASHES);

const seedValues=UPGRADE_PROMO_HASHES.map(hash=>`('${hash}')`).join(',');
export const UPGRADE_PROMO_SCHEMA=[
  `ALTER TABLE club_cp_orders ADD COLUMN IF NOT EXISTS upgrade_promo_hash CHAR(64)`,
  `CREATE TABLE IF NOT EXISTS club_upgrade_promos (
    code_hash CHAR(64) PRIMARY KEY CHECK(code_hash ~ '^[0-9a-f]{64}$'),
    state TEXT NOT NULL DEFAULT 'issued' CHECK(state IN ('issued','reserved','redeemed')),
    reserved_order_id TEXT UNIQUE REFERENCES club_cp_orders(order_id),
    reserved_email TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    redeemed_at TIMESTAMPTZ,
    CHECK(
      (state='issued' AND reserved_order_id IS NULL AND reserved_email IS NULL AND redeemed_at IS NULL) OR
      (state='reserved' AND reserved_order_id IS NOT NULL AND reserved_email IS NOT NULL AND redeemed_at IS NULL) OR
      (state='redeemed' AND reserved_order_id IS NOT NULL AND reserved_email IS NOT NULL AND redeemed_at IS NOT NULL)
    )
  )`,
  `INSERT INTO club_upgrade_promos(code_hash) VALUES ${seedValues} ON CONFLICT(code_hash) DO NOTHING`,
];

export class UpgradePromoError extends Error {}
export class UpgradePromoReservationError extends Error {}

export function normalizeUpgradePromoCode(value){
  if(typeof value!=='string')return null;
  const code=value.trim().toUpperCase();
  return CODE_PATTERN.test(code)?code:null;
}

export function upgradePromoCodeHash(value){
  const code=normalizeUpgradePromoCode(value);
  if(!code)return null;
  return crypto.createHash('sha256').update(code,'utf8').digest('hex');
}

export function isUpgradePromoHashAllowed(hash){
  return PROMO_HASH_SET.has(String(hash??''));
}

function normalizedEmail(value){
  const email=String(value??'').trim().toLowerCase();
  return email.length<=254&&EMAIL_PATTERN.test(email)?email:null;
}

export async function lookupUpgradePromo(pool,buyerEmail,promoInput){
  const codeHash=upgradePromoCodeHash(promoInput);
  const email=normalizedEmail(buyerEmail);
  if(!isUpgradePromoHashAllowed(codeHash)||!email)return null;
  const result=await pool.query(
    `SELECT code_hash,state,reserved_order_id,reserved_email
       FROM club_upgrade_promos WHERE code_hash=$1`,
    [codeHash],
  );
  const promo=result.rows[0];
  if(!promo||!['issued','reserved'].includes(promo.state))return null;
  let reservation=null;
  if(promo.state==='reserved'){
    const orderResult=await pool.query(
      `SELECT order_id,buyer_email,tariff,amount_cents,test_mode,status,
          to_jsonb(order_row)->>'last_payment_status' AS last_payment_status,
          to_jsonb(order_row)->>'payment_provider' AS payment_provider,
          to_jsonb(order_row)->>'upgrade_promo_hash' AS upgrade_promo_hash
         FROM club_cp_orders order_row WHERE order_id=$1`,
      [promo.reserved_order_id],
    );
    reservation=orderResult.rows[0]??null;
    if(!reservation||String(reservation.buyer_email).trim().toLowerCase()!==email||
      String(promo.reserved_email).trim().toLowerCase()!==email||
      reservation.tariff!=='premium'||
      String(reservation.amount_cents)!==String(PRICE_CENTS)||
      reservation.test_mode!==false||reservation.status!=='pending'||
      !['pending','failed','canceled','unknown'].includes(reservation.last_payment_status)||
      !['prodamus','cloudpayments'].includes(reservation.payment_provider)||
      String(reservation.upgrade_promo_hash).trim()!==codeHash)return null;
  }
  return {
    codeHash,
    reservedOrderId:reservation?.order_id??null,
    provider:reservation?.payment_provider??null,
  };
}

export async function reserveUpgradePromo(client,{codeHash,orderId,buyerEmail,provider}){
  if(!PROMO_HASH_SET.has(String(codeHash))||!ORDER_PATTERN.test(String(orderId))||
    !['prodamus','cloudpayments'].includes(provider))
    throw new UpgradePromoReservationError('Некорректный промокод доплаты');
  const email=normalizedEmail(buyerEmail);
  if(!email)throw new UpgradePromoReservationError('Некорректный email заказа');
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',['club-upgrade-promo-code:'+codeHash]);
  const competing=await client.query(
    `SELECT 1 FROM club_upgrade_promos
      WHERE reserved_email=$1 AND state='reserved' AND reserved_order_id<>$2 LIMIT 1`,
    [email,orderId],
  );
  if(competing.rowCount)throw new UpgradePromoReservationError('У покупателя уже есть открытая оплата доплаты');
  const orderResult=await client.query(
    `SELECT order_id,buyer_email,tariff,amount_cents,test_mode,status,
        to_jsonb(order_row)->>'payment_provider' AS payment_provider
       FROM club_cp_orders order_row WHERE order_id=$1 FOR UPDATE`,
    [orderId],
  );
  const order=orderResult.rows[0];
  if(!order||String(order.buyer_email).trim().toLowerCase()!==email||order.tariff!=='premium'||
    String(order.amount_cents)!==String(PRICE_CENTS)||order.test_mode!==false||
    order.status!=='pending'||order.payment_provider!==provider)
    throw new UpgradePromoReservationError('Не удалось закрепить промокод за заказом доплаты');
  const promoResult=await client.query(
    `SELECT state,reserved_order_id,reserved_email
       FROM club_upgrade_promos WHERE code_hash=$1 FOR UPDATE`,
    [codeHash],
  );
  const promo=promoResult.rows[0];
  if(!promo||(promo.state!=='issued'&&
    !(promo.state==='reserved'&&promo.reserved_order_id===orderId&&promo.reserved_email===email)))
    throw new UpgradePromoReservationError('Промокод уже использован или закреплён за другой оплатой');
  await client.query(
    `UPDATE club_upgrade_promos SET state='reserved',reserved_order_id=$2,reserved_email=$3
      WHERE code_hash=$1`,
    [codeHash,orderId,email],
  );
  await client.query('UPDATE club_cp_orders SET upgrade_promo_hash=$2 WHERE order_id=$1',[orderId,codeHash]);
}

export async function validateUpgradePromoForOrder(client,order){
  const codeHash=String(order?.upgrade_promo_hash??'').trim();
  if(!PROMO_HASH_SET.has(codeHash))return false;
  const promoResult=await client.query(
    `SELECT state,reserved_order_id,reserved_email
       FROM club_upgrade_promos WHERE code_hash=$1 FOR UPDATE`,
    [codeHash],
  );
  const promo=promoResult.rows[0];
  return Boolean(promo&&promo.state==='reserved'&&promo.reserved_order_id===order.order_id&&
    String(promo.reserved_email).trim().toLowerCase()===String(order.buyer_email).trim().toLowerCase()&&
    order.tariff==='premium'&&String(order.amount_cents)===String(PRICE_CENTS)&&order.test_mode===false);
}

export async function redeemUpgradePromo(client,order){
  const codeHash=String(order?.upgrade_promo_hash??'').trim();
  if(!PROMO_HASH_SET.has(codeHash))return false;
  const result=await client.query(
    `UPDATE club_upgrade_promos SET state='redeemed',redeemed_at=now()
      WHERE code_hash=$1 AND state='reserved' AND reserved_order_id=$2 AND reserved_email=$3
      RETURNING code_hash`,
    [codeHash,order.order_id,String(order.buyer_email).trim().toLowerCase()],
  );
  return result.rowCount===1;
}
