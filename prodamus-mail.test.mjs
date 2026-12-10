import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import net from 'node:net';
import crypto from 'node:crypto';
import pg from 'pg';
import {createCheckout,premiumPasswordForOrder} from './checkout.mjs';
import {fulfillProdamusMailOrder,prodamusDeliveryMode,PLATFORM_ACCESS_NOTICE} from './prodamus-mail.mjs';
import {drainAccessMail} from './cloudpayments-store.mjs';
import {sendCredentialsEmail,sendBasicAccessEmail} from './email.mjs';
import {pollMailStatuses} from './mail-monitor.mjs';

const dsn=process.env.CLOUDPAYMENTS_TEST_DB_URL;
const key='synthetic-only-prodamus-checkout-key-32-characters';
const secret='synthetic-only-prodamus-signature-secret';
const origin='https://sales.example.test';
const hash=value=>crypto.createHash('sha256').update(value).digest('hex');
const sorted=value=>Array.isArray(value)?value.map(sorted):value&&typeof value==='object'?
  Object.fromEntries(Object.keys(value).sort().map(k=>[k,sorted(value[k])])):value==null?'':String(value);
const sign=body=>crypto.createHmac('sha256',secret).update(JSON.stringify(sorted(body)).replace(/\//g,'\\/')).digest('hex');
const post=(base,path,body,headers={})=>fetch(base+path,{method:'POST',
  headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(body)});

test('Prodamus access: safe default, invalid mode and missing mail config fail closed',()=>{
  assert.equal(prodamusDeliveryMode({}),'prodamus');
  assert.throws(()=>prodamusDeliveryMode({PRODAMUS_ACCESS_DELIVERY:'unexpected'}));
  assert.throws(()=>prodamusDeliveryMode({PRODAMUS_ACCESS_DELIVERY:'platform'}));
  assert.equal(prodamusDeliveryMode({PRODAMUS_ACCESS_DELIVERY:'platform',
    PRODAMUS_ACCESS_WORKER_ENABLED:'true',AUTH_EMAIL_PROVIDER:'notisend',NOTISEND_API_KEY:'synthetic',AUTH_FROM_EMAIL:'care@example.test'}),'platform');
  assert.throws(()=>prodamusDeliveryMode({PRODAMUS_ACCESS_DELIVERY:'platform',
    PRODAMUS_ACCESS_WORKER_ENABLED:'false',AUTH_EMAIL_PROVIDER:'notisend',NOTISEND_API_KEY:'synthetic',AUTH_FROM_EMAIL:'care@example.test'}));
});

test('signed Prodamus success redeems coupon and preserves confirmed acquiring currency',async()=>{
  const state={payments:new Map(),redemptions:0,commits:0,rollbacks:0,currencies:[]};
  const client={
    release(){},
    async query(sql,args=[]){
      if(sql==='BEGIN'||sql.includes('pg_advisory_xact_lock'))return {rows:[],rowCount:0};
      if(sql==='COMMIT'){state.commits++;return {rows:[],rowCount:0};}
      if(sql==='ROLLBACK'){state.rollbacks++;return {rows:[],rowCount:0};}
      if(sql.startsWith('SELECT * FROM club_cp_orders'))return {rows:[{
        order_id:'paid-wheel-coupon-order',test_mode:false,buyer_email:'buyer@example.org',
        amount_cents:'549000',tariff:'basic',status:'pending',payment_provider:'prodamus',
        access_delivery_provider:'platform'
      }],rowCount:1};
      if(sql.includes('AS required')&&sql.includes('club_cp_orders o'))return {rows:[{required:false}],rowCount:1};
      if(sql.startsWith('SELECT order_id FROM club_cp_payments')){
        const orderId=state.payments.get(args[0]);
        return {rows:orderId?[{order_id:orderId}]:[],rowCount:orderId?1:0};
      }
      if(sql.startsWith('SELECT 1 FROM club_webhook_events'))return {rows:[],rowCount:0};
      if(sql.startsWith('INSERT INTO club_cp_payments'))state.payments.set(args[0],args[1]);
      if(sql.startsWith('INSERT INTO club_cp_payment_events'))state.currencies.push(args[5]);
      return {rows:[],rowCount:1};
    }
  };
  const pool={connect:async()=>client};
  const payload={order_id:'provider-payment-1',customer_email:'buyer@example.org',sum:'5490.00',currency:'byn'};
  const redeem=async()=>{state.redemptions++;};
  await fulfillProdamusMailOrder(pool,'paid-wheel-coupon-order',payload,{redeemWheelCoupons:redeem});
  assert.equal(state.redemptions,1);
  assert.equal(state.commits,1);
  assert.deepEqual(state.currencies,['BYN']);
  await fulfillProdamusMailOrder(pool,'paid-wheel-coupon-order',payload,{redeemWheelCoupons:redeem});
  assert.equal(state.redemptions,2); // The real helper returns false for an already redeemed coupon.
  assert.equal(state.commits,2);
});

test('Prodamus fulfillment rejects unrecognized currency codes',async()=>{
  await assert.rejects(fulfillProdamusMailOrder({},'paid-wheel-coupon-order',{
    order_id:'provider-payment-unknown-currency',customer_email:'buyer@example.org',
    sum:'5490.00',currency:'XYZ'
  },{grantPremium:async()=>({})}),error=>error.status===422);
});

test('Prodamus coupon redemption failure rolls back webhook fulfillment',async()=>{
  let rolledBack=0;
  const client={
    release(){},
    async query(sql){
      if(sql==='BEGIN'||sql.includes('pg_advisory_xact_lock'))return {rows:[],rowCount:0};
      if(sql==='ROLLBACK'){rolledBack++;return {rows:[],rowCount:0};}
      if(sql==='COMMIT')return {rows:[],rowCount:0};
      if(sql.startsWith('SELECT * FROM club_cp_orders'))return {rows:[{
        order_id:'paid-wheel-coupon-order',test_mode:false,buyer_email:'buyer@example.org',
        amount_cents:'549000',tariff:'basic',status:'pending',payment_provider:'prodamus',
        access_delivery_provider:'platform'
      }],rowCount:1};
      if(sql.includes('AS required')&&sql.includes('club_cp_orders o'))return {rows:[{required:false}],rowCount:1};
      if(sql.startsWith('SELECT order_id FROM club_cp_payments'))return {rows:[],rowCount:0};
      if(sql.startsWith('SELECT 1 FROM club_webhook_events'))return {rows:[],rowCount:0};
      return {rows:[],rowCount:1};
    }
  };
  await assert.rejects(fulfillProdamusMailOrder(
    {connect:async()=>client},
    'paid-wheel-coupon-order',
    {order_id:'provider-payment-2',customer_email:'buyer@example.org',sum:'5490.00'},
    {redeemWheelCoupons:async()=>{throw new Error('coupon redemption failed');}}
  ),/coupon redemption failed/u);
  assert.equal(rolledBack,1);
});

test('Prodamus access: isolated checkout → signed payment → durable mail → delivery → admin',
  {skip:!dsn},async t=>{
  const source=new URL(dsn);
  assert.equal(source.hostname,'127.0.0.1');assert.equal(source.pathname,'/club_cloudpayments_test');
  const schema='prodamus_mail_'+crypto.randomBytes(8).toString('hex');
  const admin=new pg.Pool({connectionString:dsn});
  await admin.query('CREATE SCHEMA '+schema);
  source.searchParams.set('options','-c search_path='+schema);
  const database=source.href;
  const pool=new pg.Pool({connectionString:database});
  const children=[];
  t.after(async()=>{
    for(const child of children)if(child.exitCode===null&&child.signalCode===null){const ended=new Promise(r=>child.once('exit',r));child.kill();await ended;}
    await pool.end();await admin.query('DROP SCHEMA '+schema+' CASCADE');await admin.end();
  });
  async function boot(mode='prodamus',worker='true'){
    const reservation=net.createServer().listen(0,'127.0.0.1');
    await new Promise(r=>reservation.once('listening',r));
    const port=reservation.address().port;await new Promise(r=>reservation.close(r));
    const child=spawn(process.execPath,['--import','./prodamus-mail-test-guard.mjs','server.mjs'],{
      cwd:new URL('.',import.meta.url),env:{PATH:process.env.PATH,PORT:String(port),PGSSL:'false',
        DATABASE_URL:database,PUBLIC_URL:'https://club.example.test',NODE_ENV:'test',
        AUTH_CREDENTIAL_KEY:key,PRODAMUS_SECRET_KEY:secret,SALES_ORIGINS:origin,
        PRODAMUS_ACCESS_DELIVERY:mode,PRODAMUS_ACCESS_WORKER_ENABLED:worker,AUTH_EMAIL_PROVIDER:'notisend',
        AUTH_FROM_EMAIL:'care@example.test',NOTISEND_API_KEY:'synthetic-mail-key',
        CLUB_ADMIN_ENABLED:'true',CLOUDPAYMENTS_ENABLED:'false',CHECKOUT_PROVIDER:'prodamus',
        BASIC_CHECKOUT_ENABLED:'true',BASIC_ACCESS_URL:'https://t.me/+synthetic-test'}});
    children.push(child);
    await new Promise((resolve,reject)=>{
      let output='';const timer=setTimeout(()=>reject(new Error('Synthetic app startup timeout: '+output)),12000);
      child.stderr.on('data',d=>{output+=d;});
      child.stdout.on('data',d=>{if(String(d).includes('Club server listening')){clearTimeout(timer);resolve();}});
      child.once('exit',()=>{clearTimeout(timer);reject(new Error('Synthetic app stopped: '+output));});
    });
    return {base:'http://127.0.0.1:'+port,async stop(){
      if(child.exitCode===null&&child.signalCode===null){const ended=new Promise(r=>child.once('exit',r));child.kill();await ended;}
    }};
  }
  let app=await boot();
  async function checkout(email,tariff='premium'){
    const docs=await (await fetch(app.base+'/api/legal/checkout-documents')).json();
    const response=await post(app.base,'/api/checkout/session',{email,tariff,buyerName:'Тестовая Участница',
      consents:{personalData:true,marketing:false,offer:true,
        documents:Object.fromEntries(Object.entries(docs.documents).map(([k,v])=>[k,v.id]))}},{Origin:origin});
    assert.equal(response.status,200,await response.clone().text());return response.json();
  }
  const payload=(order,id)=>({order_id:id,order_num:order.order_id,sum:String(order.products[0].price),
    customer_email:order.customer_email,currency:'rub',products:order.products,payment_status:'success'});
  const notify=(order,id,changes={},signed=true)=>{
    const body={...payload(order,id),...changes};
    return post(app.base,'/api/webhooks/prodamus',body,{Sign:signed?sign(body):'invalid'});
  };
  const old=await checkout('old@example.test');
  await t.test('default keeps the existing Prodamus access letter and creates no mail tables',async()=>{
    assert.match(old.paid_content,/Пароль:/);
    assert.equal((await pool.query("SELECT to_regclass('club_cp_orders') AS name")).rows[0].name,null);
  });
  await app.stop();app=await boot('platform');
  const premium=await checkout('owner@example.test');
  const duplicate=await checkout('owner@example.test');
  const basic=await checkout('basic@example.test','basic');
  const uncertain=await checkout('uncertain@example.test');
  const stale=await checkout('stale@example.test');
  const changed=await checkout('changed@example.test');
  await t.test('new orders have no credentials in paid_content; old direct checkout stays unchanged',async()=>{
    assert.equal(premium.paid_content,PLATFORM_ACCESS_NOTICE);
    assert.equal(basic.paid_content,PLATFORM_ACCESS_NOTICE);
    for(const [order,platform] of [[old,false],[premium,true]]){
      const direct=await post(app.base,'/api/checkout/direct',{orderId:order.order_id,email:order.customer_email},{Origin:origin});
      assert.equal(direct.status,200);
      const content=(await direct.json()).fields.find(f=>f.name==='paid_content').value;
      assert.equal(content.includes('Пароль:'),!platform);
    }
  });
  await t.test('bad signature, altered amount/email, and unsuccessful status issue nothing',async()=>{
    assert.equal((await notify(premium,'101',{},false)).status,400);
    assert.equal((await notify(premium,'101',{sum:'1.00'})).status,422);
    assert.equal((await notify(premium,'101',{customer_email:'intruder@example.test'})).status,422);
    assert.equal((await notify(premium,'101',{payment_status:'fail'})).status,200);
    assert.equal((await pool.query('SELECT count(*)::integer AS n FROM club_cp_access_mail')).rows[0].n,0);
    assert.equal((await pool.query('SELECT count(*)::integer AS n FROM club_users')).rows[0].n,0);
  });
  await app.stop();app=await boot('prodamus');
  await t.test('rollback of the switch preserves previously marked orders, but new orders use Prodamus',async()=>{
    const reverted=await checkout('reverted@example.test');assert.match(reverted.paid_content,/Пароль:/);
    assert.equal((await pool.query('SELECT access_delivery_provider FROM club_cp_orders WHERE order_id=$1',[reverted.order_id])).rows[0].access_delivery_provider,'prodamus');
    const direct=await post(app.base,'/api/checkout/direct',{orderId:premium.order_id,email:premium.customer_email},{Origin:origin});
    assert.equal((await direct.json()).fields.find(f=>f.name==='paid_content').value,PLATFORM_ACCESS_NOTICE);
    const nativeDirect=await post(app.base,'/api/checkout/direct',{orderId:reverted.order_id,email:reverted.customer_email},{Origin:origin});
    assert.match((await nativeDirect.json()).fields.find(f=>f.name==='paid_content').value,/Пароль:/);
  });
  await t.test('concurrent genuine duplicate payments grant one account and queue one email',async()=>{
    const replies=await Promise.all(Array.from({length:6},()=>notify(premium,'101')));
    for(const r of replies)assert.equal(r.status,200,await r.text());
    assert.equal((await notify(premium,'102')).status,200);
    const count=(await pool.query(`SELECT (SELECT count(*) FROM club_users)::integer AS users,
      (SELECT count(*) FROM club_cp_access_mail)::integer AS mails,
      (SELECT count(*) FROM club_cp_payments)::integer AS transactions`)).rows[0];
    assert.deepEqual(count,{users:1,mails:1,transactions:2});
    const login=await post(app.base,'/api/auth/login',{email:premium.customer_email,password:premiumPasswordForOrder(premium.order_id,key)});
    assert.equal(login.status,200);assert.equal((await login.json()).email,premium.customer_email);
  });
  await t.test('an explicitly disabled worker leaves paid jobs pending even when the shared ledger exists',async()=>{
    await app.stop();app=await boot('prodamus','false');
    const mail=(await pool.query('SELECT state FROM club_cp_access_mail WHERE order_id=$1',[premium.order_id])).rows[0];
    assert.equal(mail.state,'pending');
  });
  await t.test('a second paid checkout for the same buyer is review-only, without rotating passwords',async()=>{
    assert.equal((await notify(duplicate,'103')).status,200);
    const order=(await pool.query('SELECT status FROM club_cp_orders WHERE order_id=$1',[duplicate.order_id])).rows[0];
    assert.equal(order.status,'review');
    assert.equal((await pool.query('SELECT count(*)::integer AS n FROM club_cp_access_mail')).rows[0].n,1);
  });

  Object.assign(process.env,{AUTH_EMAIL_PROVIDER:'notisend',AUTH_FROM_EMAIL:'care@example.test',NOTISEND_API_KEY:'synthetic-mail-key'});
  const originalFetch=globalThis.fetch;
  let transportMode='rate-limit',dispatches=0;
  globalThis.fetch=async(url,options)=>{
    if(String(url).startsWith('https://api.notisend.ru/')){
      dispatches++;
      if(transportMode==='rate-limit')return new Response('{}',{status:429,headers:{'Retry-After':'3600'}});
      if(transportMode==='uncertain')throw new Error('Synthetic connection interrupted after dispatch');
      const body=JSON.parse(options.body);
      assert.equal(body.from_email,'care@example.test');
      assert.ok(body.text.includes('Пароль:')||body.text.includes('Telegram'));
      return new Response(JSON.stringify({id:'synthetic-mail-'+dispatches,status:'queued'}),{status:201});
    }
    return originalFetch(url,options);
  };
  t.after(()=>{globalThis.fetch=originalFetch;});
  const send=async(order,mail)=>{
    if(order.tariff==='basic')return sendBasicAccessEmail(order.buyer_email,'https://club.example.test/access/basic/'+order.order_id);
    const [iv,tag,data]=mail.password_ciphertext.split('.').map(v=>Buffer.from(v,'base64url'));
    const decipher=crypto.createDecipheriv('aes-256-gcm',crypto.createHash('sha256').update(key).digest(),iv);
    decipher.setAuthTag(tag);
    const password=Buffer.concat([decipher.update(data),decipher.final()]).toString();
    assert.equal(password,premiumPasswordForOrder(order.order_id,key));
    return sendCredentialsEmail(order.buyer_email,password,'https://club.example.test');
  };
  const drain=()=>drainAccessMail(pool,send,10,['prodamus']);
  await t.test('429 delays the retry, but confirmed payment and working login remain intact',async()=>{
    await drain();
    const mail=(await pool.query('SELECT state,last_error_code,next_attempt_at>now()+interval \'59 minutes\' AS delayed FROM club_cp_access_mail')).rows[0];
    assert.deepEqual(mail,{state:'pending',last_error_code:'provider_rate_limit',delayed:true});
    assert.equal((await pool.query('SELECT status FROM club_cp_orders WHERE order_id=$1',[premium.order_id])).rows[0].status,'paid');
    await drain();assert.equal(dispatches,1);
  });
  await t.test('parallel workers dispatch once and store only receipt metadata; delivery is tracked separately',async()=>{
    await pool.query("UPDATE club_cp_access_mail SET next_attempt_at=now()-interval '1 second'");
    transportMode='success';
    await Promise.all([drain(),drain()]);
    assert.equal(dispatches,2);
    let mail=(await pool.query('SELECT state,delivery_status,password_ciphertext FROM club_cp_access_mail')).rows[0];
    assert.deepEqual(mail,{state:'accepted',delivery_status:'queued',password_ciphertext:null});
    await drain();assert.equal(dispatches,2);
    await pool.query('UPDATE club_cp_access_mail SET next_status_check_at=now()');
    assert.equal((await pollMailStatuses(pool,{reader:async()=> 'delivered',delay:0})).refreshed,1);
    mail=(await pool.query('SELECT delivery_status FROM club_cp_access_mail')).rows[0];assert.equal(mail.delivery_status,'delivered');
    const stored=JSON.stringify((await pool.query('SELECT * FROM club_cp_mail_history')).rows);
    assert.equal(stored.includes(premiumPasswordForOrder(premium.order_id,key)),false);
  });
  await t.test('the basic tariff sends its own paid-only Telegram link, without a cabinet account',async()=>{
    assert.equal((await notify(basic,'104')).status,200);
    const access=await fetch(app.base+'/access/basic/'+basic.order_id,{redirect:'manual'});
    assert.equal(access.status,302);
    assert.equal(access.headers.get('location'),'https://t.me/+synthetic-test');
    await drain();
    assert.equal((await pool.query('SELECT count(*)::integer AS n FROM club_users WHERE login_email=$1',[basic.customer_email])).rows[0].n,0);
  });
  await t.test('network uncertainty and expired leases are blocked, not redispatched automatically',async()=>{
    assert.equal((await notify(uncertain,'105')).status,200);
    transportMode='uncertain';await drain();
    const count=dispatches;await drain();assert.equal(dispatches,count);
    assert.equal((await notify(stale,'106')).status,200);
    await pool.query("UPDATE club_cp_access_mail SET state='sending',claim_token='synthetic-expired',claimed_at=now()-interval '11 minutes' WHERE order_id=$1",[stale.order_id]);
    await drain();assert.equal(dispatches,count);
    const blocked=(await pool.query("SELECT state,last_error_code FROM club_cp_access_mail WHERE order_id IN($1,$2)",[uncertain.order_id,stale.order_id])).rows;
    assert.equal(blocked.length,2);for(const row of blocked)assert.deepEqual(row,{state:'blocked',last_error_code:'send_uncertain'});
  });
  await t.test('admin sees Prodamus payment/delivery/history, with authentication, CSRF and guarded resend',async()=>{
    const guest=await fetch(app.base+'/api/admin/orders');assert.equal(guest.status,401);
    const login=await post(app.base,'/api/auth/login',{email:premium.customer_email,password:premiumPasswordForOrder(premium.order_id,key)});
    const cookie=login.headers.get('set-cookie').split(';')[0];
    assert.equal((await fetch(app.base+'/api/admin/orders',{headers:{Cookie:cookie}})).status,403);
    await pool.query('INSERT INTO club_admin_accounts(user_key) VALUES($1)',['order:'+premium.order_id]);
    const list=await (await fetch(app.base+'/api/admin/orders?filter=all',{headers:{Cookie:cookie}})).json();
    assert.equal(list.enabled,true);assert.ok(list.orders.some(o=>o.payment_provider==='prodamus'&&o.delivery_status==='delivered'));
    const detail=await (await fetch(app.base+'/api/admin/orders/'+uncertain.order_id,{headers:{Cookie:cookie}})).json();
    assert.equal(detail.order.last_error_code,'send_uncertain');
    const body={reason:'delivery_failed',expectedAttempts:detail.order.attempts,expectedMessageId:null};
    assert.equal((await post(app.base,'/api/admin/orders/'+uncertain.order_id+'/resend',body,{Cookie:cookie,Origin:'https://club.example.test'})).status,403);
    const headers={Cookie:cookie,Origin:'https://club.example.test','X-CSRF-Token':list.csrfToken};
    assert.equal((await post(app.base,'/api/admin/orders/'+uncertain.order_id+'/resend',body,headers)).status,409);
    assert.equal((await post(app.base,'/api/admin/orders/'+uncertain.order_id+'/resend',{...body,reason:'customer_request'},headers)).status,200);
  });
  await t.test('a changed password prevents the production worker from sending stale credentials',async()=>{
    assert.equal((await notify(changed,'107')).status,200);
    await pool.query("UPDATE club_users SET password_hash='scrypt$changed$invalid' WHERE email=$1",['order:'+changed.order_id]);
    await app.stop();app=await boot('prodamus');
    const mail=(await pool.query('SELECT state,last_error_code FROM club_cp_access_mail WHERE order_id=$1',[changed.order_id])).rows[0];
    assert.deepEqual(mail,{state:'blocked',last_error_code:'credentials_review'});
  });
  await t.test('signed cancellation → late success stays in review: no account, access mail or resend for either tariff',async()=>{
    await app.stop();app=await boot('platform');
    const login=await post(app.base,'/api/auth/login',
      {email:premium.customer_email,password:premiumPasswordForOrder(premium.order_id,key)});
    assert.equal(login.status,200);
    const cookie=login.headers.get('set-cookie').split(';')[0];
    const listing=await (await fetch(app.base+'/api/admin/orders',{headers:{Cookie:cookie}})).json();
    assert.ok(listing.csrfToken);
    const headers={Cookie:cookie,Origin:'https://club.example.test','X-CSRF-Token':listing.csrfToken};
    for(const [index,tariff] of ['premium','basic'].entries()){
      const canceled=await checkout('canceled-'+tariff+'@example.test',tariff);
      const id=String(200+index);
      assert.equal((await notify(canceled,id,{payment_status:'order_canceled'})).status,200);
      // The basic case deliberately has a stale projection: the durable ledger
      // must still block fulfillment, not only a last_payment_status check.
      if(tariff==='basic')await pool.query("UPDATE club_cp_orders SET last_payment_status='pending' WHERE order_id=$1",[canceled.order_id]);
      for(const transaction of [id,id,String(300+index)]){
        assert.equal((await notify(canceled,transaction)).status,200);
      }
      const row=(await pool.query('SELECT status,last_payment_status FROM club_cp_orders WHERE order_id=$1',[canceled.order_id])).rows[0];
      assert.equal(row.status,'review');
      if(tariff==='premium')assert.equal(row.last_payment_status,'canceled');
      const payments=(await pool.query('SELECT outcome FROM club_cp_payments WHERE order_id=$1',[canceled.order_id])).rows;
      assert.equal(payments.length,2);assert.ok(payments.every(p=>p.outcome==='review'));
      assert.equal((await pool.query('SELECT count(*)::int n FROM club_users WHERE email=$1 OR login_email=$2',
        ['order:'+canceled.order_id,canceled.customer_email])).rows[0].n,0);
      assert.equal((await pool.query('SELECT count(*)::int n FROM club_cp_access_mail WHERE order_id=$1',[canceled.order_id])).rows[0].n,0);
      assert.equal((await pool.query("SELECT count(*)::int n FROM club_webhook_events WHERE payload->>'orderNum'=$1",[canceled.order_id])).rows[0].n,0);
      const detail=await (await fetch(app.base+'/api/admin/orders/'+canceled.order_id,{headers:{Cookie:cookie}})).json();
      assert.equal(detail.order.payment_requires_review,true);assert.equal(detail.order.needs_attention,true);
      assert.equal((await post(app.base,'/api/admin/orders/'+canceled.order_id+'/resend',
        {reason:'customer_request',expectedAttempts:0,expectedMessageId:null},headers)).status,409);
      assert.equal((await pool.query("SELECT count(*)::int n FROM club_admin_audit WHERE order_id=$1 AND action LIKE 'resend:%'",[canceled.order_id])).rows[0].n,0);
    }
  });
  await t.test('native Prodamus payments grant access, remain visible and never auto-send a platform duplicate',async()=>{
    await app.stop();app=await boot('prodamus');
    const before=dispatches;
    for(const [index,tariff] of ['premium','basic'].entries()){
      const native=await checkout('native-'+tariff+'@example.test',tariff);
      assert.match(native.paid_content,tariff==='premium'?/Пароль:/:/\/access\/basic\//);
      const direct=await post(app.base,'/api/checkout/direct',{orderId:native.order_id,email:native.customer_email},{Origin:origin});
      assert.equal((await direct.json()).fields.find(f=>f.name==='paid_content').value,native.paid_content);
      for(let attempt=0;attempt<2;attempt++)assert.equal((await notify(native,String(400+index))).status,200);
      const row=(await pool.query(`SELECT o.status,o.access_delivery_provider,m.state,m.provider,
        m.delivery_status,m.attempts,m.provider_message_id FROM club_cp_orders o
        JOIN club_cp_access_mail m USING(order_id) WHERE order_id=$1`,[native.order_id])).rows[0];
      assert.deepEqual(row,{status:'paid',access_delivery_provider:'prodamus',state:'blocked',provider:'prodamus',
        delivery_status:'unknown',attempts:0,provider_message_id:null});
      if(tariff==='premium'){
        const login=await post(app.base,'/api/auth/login',{email:native.customer_email,password:premiumPasswordForOrder(native.order_id,key)});
        assert.equal(login.status,200);
      }else assert.equal((await pool.query('SELECT 1 FROM club_users WHERE login_email=$1',[native.customer_email])).rowCount,0);
      assert.equal((await pool.query('SELECT count(*)::int n FROM club_cp_mail_history WHERE order_id=$1',[native.order_id])).rows[0].n,1);
      const ownerLogin=await post(app.base,'/api/auth/login',{email:premium.customer_email,password:premiumPasswordForOrder(premium.order_id,key)});
      const cookie=ownerLogin.headers.get('set-cookie').split(';')[0];
      const detail=await (await fetch(app.base+'/api/admin/orders/'+native.order_id,{headers:{Cookie:cookie}})).json();
      assert.equal(detail.order.provider,'prodamus');
      assert.equal(detail.order.delivery_status,'unknown');
      const listing=await (await fetch(app.base+'/api/admin/orders?filter=all',{headers:{Cookie:cookie}})).json();
      assert.ok(listing.orders.some(order=>order.order_id===native.order_id));
    }
    // Exclude intentional earlier test resends, then prove only pending platform
    // rows can dispatch; native external-delivery rows stay blocked/unattempted.
    await pool.query("UPDATE club_cp_access_mail SET next_attempt_at=now()+interval '1 hour' WHERE state='pending'");
    await drain();
    assert.equal(dispatches,before);
    const nativeAttempts=await pool.query(`SELECT m.attempts FROM club_cp_access_mail m
      JOIN club_cp_orders o USING(order_id) WHERE o.access_delivery_provider='prodamus'`);
    assert.ok(nativeAttempts.rows.every(row=>row.attempts===0));
  });
  await t.test('account deletion revokes old login, preserves payment evidence and blocks late fulfillment',async()=>{
    await app.stop();app=await boot('prodamus','false');
    const deletionOrder=await checkout('deleted-member@example.test');
    assert.equal((await notify(deletionOrder,'delete-1')).status,200);
    const password=premiumPasswordForOrder(deletionOrder.order_id,key);
    const login=await post(app.base,'/api/auth/login',{email:deletionOrder.customer_email,password});
    assert.equal(login.status,200);
    const cookie=login.headers.get('set-cookie').split(';')[0];
    assert.equal((await post(app.base,'/api/auth/delete-account',{confirm:true})).status,401);
    assert.equal((await post(app.base,'/api/auth/delete-account',{confirm:false},{Cookie:cookie})).status,400);
    assert.equal((await pool.query("SELECT status FROM club_users WHERE email=$1",['order:'+deletionOrder.order_id])).rows[0].status,'active');
    const deleted=await post(app.base,'/api/auth/delete-account',{confirm:true},{Cookie:cookie});
    assert.equal(deleted.status,200,await deleted.text());
    const account=(await pool.query(`SELECT status,deleted_at,name,login_email,password_hash,password_tag,
      credential_email_ciphertext FROM club_users WHERE email=$1`,['order:'+deletionOrder.order_id])).rows[0];
    assert.equal(account.status,'deleted');assert.ok(account.deleted_at instanceof Date);
    assert.deepEqual({...account,deleted_at:null},{status:'deleted',deleted_at:null,name:null,login_email:null,password_hash:null,password_tag:null,credential_email_ciphertext:null});
    assert.equal((await pool.query('SELECT count(*)::int n FROM club_sessions WHERE email=$1',['order:'+deletionOrder.order_id])).rows[0].n,0);
    const mail=(await pool.query('SELECT state,password_ciphertext,last_error_code FROM club_cp_access_mail WHERE order_id=$1',[deletionOrder.order_id])).rows[0];
    assert.deepEqual(mail,{state:'blocked',password_ciphertext:null,last_error_code:'external_delivery_unverified'});
    assert.equal((await pool.query("SELECT status FROM club_cp_orders WHERE order_id=$1",[deletionOrder.order_id])).rows[0].status,'paid');
    assert.equal((await pool.query("SELECT count(*)::int n FROM club_cp_payment_events WHERE order_id=$1 AND event_type='pay'",[deletionOrder.order_id])).rows[0].n,1);
    assert.equal((await fetch(app.base+'/api/auth/me',{headers:{Cookie:cookie}})).status,401);
    assert.equal((await post(app.base,'/api/auth/login',{email:deletionOrder.customer_email,password})).status,401);
    assert.equal((await notify(deletionOrder,'delete-2')).status,200);
    assert.equal((await pool.query("SELECT status FROM club_users WHERE email=$1",['order:'+deletionOrder.order_id])).rows[0].status,'deleted');
    assert.equal((await pool.query("SELECT status FROM club_cp_orders WHERE order_id=$1",[deletionOrder.order_id])).rows[0].status,'paid');
    assert.equal((await pool.query("SELECT state FROM club_cp_access_mail WHERE order_id=$1",[deletionOrder.order_id])).rows[0].state,'blocked');
    const legacyEmail='legacy-deleted@example.test';
    await pool.query(`INSERT INTO club_users(email,tariff,status,deleted_at)
      VALUES($1,'premium','deleted',now())`,[legacyEmail]);
    const legacyCheckout={...createCheckout('premium',key),customer_email:legacyEmail};
    assert.equal((await notify(legacyCheckout,'legacy-after-delete')).status,200);
    const legacy=(await pool.query('SELECT status,password_hash,credential_email_ciphertext FROM club_users WHERE email=$1',[legacyEmail])).rows[0];
    assert.deepEqual(legacy,{status:'deleted',password_hash:null,credential_email_ciphertext:null});
  });
});
