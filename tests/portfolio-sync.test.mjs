import test from "node:test";
import assert from "node:assert/strict";
import { makeHandler,validateHoldings } from "../api/portfolio-sync.js";

const env={VERCEL_ENV:"production",DO_SYNC_PAIR_KEY:"P".repeat(43),DO_SYNC_READ_KEY:"R".repeat(43),DO_SYNC_COOKIE_SECRET:"S".repeat(43)};
const holding={symbol:"AMAT",market:"US",name:"Applied Materials",shares:2,purchasePriceJPY:12345,memo:"must not be uploaded"};
const device="11111111-1111-4111-8111-111111111111";
const other="22222222-2222-4222-8222-222222222222";
const origin="https://stocks.example";
function setup(overrides={}){
 let saved=null,writes=0,reads=0,clock=Date.parse("2027-01-01T03:00:00Z");
 const store={
  read:async()=>{reads++;return saved},
  write:async(snapshot,previous)=>{
   assert.equal(previous,saved); writes++;saved={snapshot,etag:"e"+writes}
  },
  remove:async previous=>{assert.equal(previous,saved);saved=null}
 };
 const handler=makeHandler({env:{...env,...overrides},getStore:async()=>store,now:()=>clock});
 const run=async(method,body,headers={})=>{
  const res={headers:{},setHeader(k,v){this.headers[k]=v;return this},status(n){this.code=n;return this},json(v){this.body=v;return this}};
  await handler({method,body,headers:{host:"stocks.example",origin,"content-type":"application/json",...headers}},res);
  return res
 };
 return {run,snapshot:()=>saved,counts:()=>({writes,reads}),advance:ms=>{clock+=ms}}
}
async function pair(ctx,holdings=[holding]){
 const result=await ctx.run("POST",{action:"pair",device,code:env.DO_SYNC_PAIR_KEY,holdings});
 assert.equal(result.code,200);assert.match(result.headers["Set-Cookie"],/Secure; HttpOnly; SameSite=Strict/);
 return result.headers["Set-Cookie"].split(";")[0]
}
const readHeaders={authorization:"Bearer "+env.DO_SYNC_READ_KEY};
test("not configured or preview fails closed",async()=>{
 for(const overrides of [{VERCEL_ENV:"preview"},{DO_SYNC_COOKIE_SECRET:""}]){
  const ctx=setup(overrides);
  assert.equal((await ctx.run("GET",null,readHeaders)).code,503);
  assert.deepEqual(ctx.counts(),{writes:0,reads:0});
 }
});
test("no public read, no write with reader credential, no cross-origin pair",async()=>{
 const ctx=setup();
 assert.equal((await ctx.run("GET")).code,401);
 assert.equal((await ctx.run("POST",{action:"update",holdings:[holding]},readHeaders)).code,401);
 assert.equal((await ctx.run("POST",{action:"pair",device,holdings:[holding],code:env.DO_SYNC_PAIR_KEY},{origin:"https://evil.test"})).code,403);
 assert.equal((await ctx.run("POST",{action:"pair",device,holdings:[holding],code:"bad"})).code,401);
 assert.equal((await ctx.run("POST",{action:"pair",device,holdings:[],code:env.DO_SYNC_PAIR_KEY})).code,400);
 assert.deepEqual(ctx.counts(),{writes:0,reads:0})
});
test("pair, routine update, reader sees holdings, then explicit delete; never exports memo or device",async()=>{
 const ctx=setup();const cookie=await pair(ctx);
 let r=await ctx.run("GET",null,readHeaders);
 assert.equal(r.code,200);assert.equal(r.body.holdings[0].symbol,"AMAT");
 assert.equal(r.body.holdings[0].memo,undefined);assert.equal(r.body.device,undefined);
 assert.match(r.headers["Cache-Control"],/no-store/);
 assert.equal((await ctx.run("GET",null,{cookie})).code,401);
 const n=ctx.counts().writes;
 assert.equal((await ctx.run("POST",{action:"update",holdings:[holding]},{cookie})).code,200);
 assert.equal(ctx.counts().writes,n,"same portfolio must not add writes");
 ctx.advance(2000);
 assert.equal((await ctx.run("POST",{action:"update",holdings:[{...holding,shares:3}]},{cookie})).code,200);
 r=await ctx.run("GET",null,readHeaders);
 assert.equal(r.body.holdings[0].shares,3);
 assert.equal(r.body.updatedAt,"2027-01-01T03:00:02.000Z");
 assert.equal((await ctx.run("POST",{action:"update",holdings:[]},{cookie})).code,200);
 assert.deepEqual((await ctx.run("GET",null,readHeaders)).body.holdings,[]);
 assert.equal((await ctx.run("POST",{action:"disconnect"},{cookie})).code,200);
 assert.equal((await ctx.run("GET",null,readHeaders)).code,404);
 assert.equal((await ctx.run("POST",{action:"update",holdings:[holding]},{cookie})).code,409);
});
test("other device cannot replace paired holdings; invalid payload and forged cookies fail",async()=>{
 const ctx=setup();const cookie=await pair(ctx);
 assert.equal((await ctx.run("POST",{action:"pair",device:other,code:env.DO_SYNC_PAIR_KEY,holdings:[holding]})).code,409);
 assert.equal((await ctx.run("POST",{action:"update",holdings:[{...holding,shares:"3"}]},{cookie})).code,400);
 assert.equal((await ctx.run("POST",{action:"update",holdings:[holding]},{cookie:cookie+"a"})).code,401);
 assert.equal(ctx.counts().writes,1);
});
test("schema allows unknown legacy shares, rejects nonnumeric values and extra fields",()=>{
 assert.equal(validateHoldings([{...holding,shares:null}])[0].shares,null);
 assert.equal(validateHoldings([holding])[0].memo,undefined);
 for(const shares of [0,-1,Infinity,NaN,"1",undefined])assert.throws(()=>validateHoldings([{...holding,shares}]));
});

test("legacy international and exchange-qualified ticker labels sync without losing records",async()=>{
 const ctx=setup();
 const rows=[
  {...holding,symbol:" TYO:8035 ",name:"東京エレクトロン\n株式会社",market:"JP"},
  {...holding,symbol:"NASDAQ:ASML",name:"ASML Holding N.V.",shares:0.025},
  {...holding,symbol:"東京エレクトロン",name:"",market:"JP",shares:null},
  {...holding,symbol:"EXCHANGE:EXAMPLE.WITH-A-LONG-LEGACY-SYMBOL",name:"Legacy imported"}
 ];
 const cookie=await pair(ctx,rows);
 const response=await ctx.run("GET",null,readHeaders);
 assert.equal(response.code,200);
 assert.equal(response.body.holdings.length,4);
 assert.deepEqual(response.body.holdings.map(h=>h.symbol),["TYO:8035","NASDAQ:ASML","東京エレクトロン","EXCHANGE:EXAMPLE.WITH-A-LONG-LEGACY-SYMBOL"]);
 assert.equal(response.body.holdings[0].name,"東京エレクトロン 株式会社");
 assert.equal(response.body.holdings[1].shares,0.025);
 assert.equal(response.body.holdings[2].shares,null);
 assert.equal(response.body.holdings[2].name,"東京エレクトロン");
 const bad=await ctx.run("POST",{action:"update",holdings:[holding,{...holding,shares:"not a number"}]},{cookie});
 assert.equal(bad.code,400);assert.deepEqual(bad.body,{error:"invalid_holdings",row:2,field:"shares"});
 assert.equal(ctx.snapshot().snapshot.holdings.length,4,"invalid update must preserve cloud snapshot");
});
