import test from 'node:test';
import assert from 'node:assert/strict';
import {createDatabaseHealthHandler} from './monitor-health.mjs';

function response() {
  return {
    headers:{},
    set(name,value){this.headers[name]=value;return this;},
    status(value){this.statusCode=value;return this;},
    json(value){this.body=value;return this;}
  };
}

test('database health rejects a missing or invalid token without querying the database',async()=>{
  let queries=0;
  const handler=createDatabaseHealthHandler({token:'monitor-token',query:async()=>{queries++;}});
  const res=response();
  await handler({get:()=>undefined},res);
  assert.equal(res.statusCode,401);
  assert.deepEqual(res.body,{ok:false});
  assert.equal(res.headers['Cache-Control'],'no-store');
  assert.equal(res.headers['X-Content-Type-Options'],'nosniff');
  assert.equal(queries,0);
});

test('database health reports only success after a protected SELECT succeeds',async()=>{
  let queries=0;
  const handler=createDatabaseHealthHandler({token:'monitor-token',query:async()=>{queries++;}});
  const res=response();
  await handler({get:name=>name==='x-club-monitor-token'?'monitor-token':undefined},res);
  assert.equal(res.statusCode,200);
  assert.deepEqual(res.body,{ok:true});
  assert.equal(queries,1);
});

test('database health fails closed when its token is not configured',async()=>{
  let queries=0;
  const handler=createDatabaseHealthHandler({token:'',query:async()=>{queries++;}});
  const res=response();
  await handler({get:()=> 'monitor-token'},res);
  assert.equal(res.statusCode,503);
  assert.deepEqual(res.body,{ok:false});
  assert.equal(queries,0);
});

test('database health does not expose database errors',async()=>{
  const handler=createDatabaseHealthHandler({
    token:'monitor-token',
    query:async()=>{throw new Error('private database failure detail');}
  });
  const res=response();
  await handler({get:()=> 'monitor-token'},res);
  assert.equal(res.statusCode,503);
  assert.deepEqual(res.body,{ok:false});
  assert.equal(JSON.stringify(res.body).includes('private database failure detail'),false);
});
