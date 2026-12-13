import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {rejectClosedSales,isSaleClosedForNewOrders} from './sales-closure.mjs';

const OPEN_AT=Date.parse('2026-12-10T12:00:00+03:00');
function requestAt(now,method='POST',path='/session') {
  let nextCalled=false;
  const res={
    headers:{},set(k,v){this.headers[k]=v;return this;},
    status(v){this.statusCode=v;return this;},
    json(v){this.body=v;return this;}
  };
  rejectClosedSales({method,path},res,()=>{nextCalled=true;},now);
  return {res,nextCalled};
}

test('Checkout is blocked before the Moscow opening time',()=>{
  const {res,nextCalled}=requestAt(OPEN_AT-1);
  assert.equal(res.statusCode,403);
  assert.equal(res.body.code,'SALES_NOT_OPEN');
  assert.equal(res.headers['Cache-Control'],'no-store');
  assert.equal(nextCalled,false);
});
test('Checkout opens at the exact Moscow opening time',()=>{
  const {res,nextCalled}=requestAt(OPEN_AT);
  assert.equal(res.statusCode,undefined);
  assert.equal(nextCalled,true);
});
test('The opening guard passes after closing so existing-order recovery can continue',()=>{
  const formerClose=Date.parse('2026-12-12T21:00:00+03:00');
  const {res,nextCalled}=requestAt(formerClose+1);
  assert.equal(res.statusCode,undefined);
  assert.equal(nextCalled,true);
});
test('Fresh order creation closes at the exact Moscow deadline',()=>{
  const closesAt=Date.parse('2026-12-12T21:00:00+03:00');
  assert.equal(isSaleClosedForNewOrders(closesAt-1),false);
  assert.equal(isSaleClosedForNewOrders(closesAt),true);
  assert.equal(isSaleClosedForNewOrders(closesAt+1),true);
  assert.equal(isSaleClosedForNewOrders(Number.NaN),true);
});
test('Server checks closure only after handling existing reserved orders',async()=>{
  const source=await readFile(new URL('./server.mjs',import.meta.url),'utf8');
  const route=source.indexOf("app.post('/api/checkout/session'");
  const restore=source.indexOf('if(reservedOrderId){',route);
  const closed=source.indexOf('if(isSaleClosedForNewOrders())',restore);
  const create=source.indexOf('const checkout=createCheckout(',restore);
  assert.ok(route>=0&&restore>route&&closed>restore&&create>closed);
});
test('Checkout fails closed if the server clock is invalid',()=>{
  const {res,nextCalled}=requestAt(Number.NaN);
  assert.equal(res.statusCode,503);
  assert.equal(res.body.code,'SALES_SCHEDULE_UNAVAILABLE');
  assert.equal(res.headers['Cache-Control'],'no-store');
  assert.equal(nextCalled,false);
});
test('Recovery for an already-issued order stays available after closing',()=>{
  const {res,nextCalled}=requestAt(Date.parse('2026-12-13T00:00:00+03:00'),'POST','/direct');
  assert.equal(res.statusCode,undefined);
  assert.equal(nextCalled,true);
});
test('CORS preflight is not blocked',()=>{
  let called=false;
  rejectClosedSales({method:'OPTIONS'},{},()=>{called=true;},OPEN_AT-1);
  assert.equal(called,true);
});
test('Guard is mounted before both checkout routes, not on payment webhooks',async()=>{
  const source=await readFile(new URL('./server.mjs',import.meta.url),'utf8');
  const guard=source.indexOf("app.use('/api/checkout',rejectClosedSales)");
  assert.ok(guard>0);
  for(const endpoint of ['session','direct']){
    assert.ok(source.indexOf(`app.post('/api/checkout/${endpoint}'`)>guard);
  }
  assert.equal((source.match(/rejectClosedSales\)/g)||[]).length,1);
});
