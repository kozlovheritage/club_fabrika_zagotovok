import test from 'node:test';
import assert from 'node:assert/strict';
import {fulfillProdamusMailOrder} from './prodamus-mail.mjs';

test('Prodamus upgrade webhook grants and redeems only a still-valid personal code',async()=>{
  for(const valid of [true,false]){
    const state={outcome:null,status:'pending',grants:0,redemptions:0,commits:0};
    const orderId='fz4-p-150000-0123456789abcdef-0123456789abcdef01234567-0123456789abcdef01234567';
    const client={
      release(){},
      async query(sql,args=[]){
        if(sql==='BEGIN'||sql.includes('pg_advisory_xact_lock'))return {rows:[],rowCount:0};
        if(sql==='COMMIT'){state.commits++;return {rows:[],rowCount:0};}
        if(sql==='ROLLBACK')return {rows:[],rowCount:0};
        if(sql.startsWith('SELECT * FROM club_cp_orders'))return {rows:[{
          order_id:orderId,test_mode:false,buyer_email:'buyer@example.org',
          amount_cents:'150000',tariff:'premium',status:'pending',
          payment_provider:'prodamus',access_delivery_provider:'platform',
          upgrade_promo_hash:'a'.repeat(64)
        }],rowCount:1};
        if(sql.includes('AS required')&&sql.includes('club_cp_orders o'))return {rows:[{required:false}],rowCount:1};
        if(sql.startsWith('SELECT order_id FROM club_cp_payments'))return {rows:[],rowCount:0};
        if(sql.startsWith('SELECT 1 FROM club_webhook_events'))return {rows:[],rowCount:0};
        if(sql.startsWith('INSERT INTO club_cp_payments'))state.outcome=args[2];
        if(sql.startsWith('INSERT INTO club_cp_payment_events'))return {rows:[],rowCount:1};
        if(sql.startsWith('INSERT INTO club_webhook_events'))return {rows:[],rowCount:1};
        if(sql.startsWith('INSERT INTO club_cp_access_mail'))return {rows:[],rowCount:1};
        if(sql.startsWith('UPDATE club_cp_orders SET status='))state.status=args[1];
        return {rows:[],rowCount:1};
      }
    };
    const payload={
      order_id:'provider-upgrade-payment',
      customer_email:'buyer@example.org',
      sum:'1500.00',
      currency:'rub'
    };
    await fulfillProdamusMailOrder({connect:async()=>client},orderId,payload,{
      validateUpgradePromo:async()=>valid,
      redeemUpgradePromo:async()=>{state.redemptions++;return true;},
      grantPremium:async()=>{state.grants++;return {userKey:'order:'+orderId,ciphertext:'encrypted-fixture'};}
    });
    assert.equal(state.commits,1);
    assert.equal(state.grants,valid?1:0);
    assert.equal(state.redemptions,valid?1:0);
    assert.equal(state.outcome,valid?'fulfilled':'review');
    assert.equal(state.status,valid?'paid':'review');
  }
});
