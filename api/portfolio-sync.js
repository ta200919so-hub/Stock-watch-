import { createHash, createHmac, timingSafeEqual } from "node:crypto";

const FILE = "do-portfolio-v1.json";
const COOKIE = "__Host-do_portfolio_session";
const MAX_AGE = 60 * 60 * 24 * 180;
const DEVICE = /^[a-f0-9-]{36}$/i;

function safeEqual(a,b) {
  if(typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
  const hash = s => createHash("sha256").update(s).digest();
  return timingSafeEqual(hash(a),hash(b));
}
function sign(payload,key) {
  return createHmac("sha256",key).update(payload).digest("base64url");
}
function sessionValue(device,key,now) {
  const payload=device+"."+Math.floor(now/1000+MAX_AGE);
  return payload+"."+sign(payload,key);
}
function deviceFromRequest(req,key,now) {
  const value=String(req.headers.cookie||"").split(";").map(x=>x.trim()).find(x=>x.startsWith(COOKIE+"="))?.slice(COOKIE.length+1);
  if(!value)return null;
  const [device,expiry,sig,...other]=value.split(".");
  if(other.length||!DEVICE.test(device)||!/^[0-9]+$/.test(expiry)||Number(expiry)<=now/1000||!safeEqual(sig,sign(device+"."+expiry,key)))return null;
  return device;
}
function cookie(value,maxAge=MAX_AGE) {
  return COOKIE+"="+value+"; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age="+maxAge;
}
function sameOrigin(req) {
  try{
    const u=new URL(req.headers.origin||"");
    return u.protocol==="https:"&&u.host===req.headers.host&&u.origin===req.headers.origin;
  }catch{return false}
}
function badHolding(row,field) {
  return Object.assign(Error("invalid_holdings"),{row,field});
}
function holdingText(value,row,field,{required=false}={}) {
  if(typeof value!=="string"||value.length>256)throw badHolding(row,field);
  // Existing portfolios may use exchange-qualified, international, or legacy
  // ticker strings. Treat them as opaque labels, never executable instructions.
  const clean=value.replace(/[\p{Cc}\p{Cf}]+/gu," ").trim();
  if(required&&!clean)throw badHolding(row,field);
  return clean;
}
function numberOrNull(n,row,field) {
  if(n===null)return null;
  if(typeof n!=="number"||!Number.isFinite(n)||n<=0||n>Number.MAX_SAFE_INTEGER)throw badHolding(row,field);
  return n;
}
export function validateHoldings(value) {
  if(!Array.isArray(value)||value.length>250)throw badHolding(null,"count");
  return value.map((h,index)=>{
    const row=index+1;
    if(!h||typeof h!=="object"||Array.isArray(h))throw badHolding(row,"record");
    const symbol=holdingText(h.symbol,row,"symbol",{required:true});
    if(!["JP","US"].includes(h.market))throw badHolding(row,"market");
    const name=holdingText(h.name,row,"name")||symbol;
    return {symbol,market:h.market,name,shares:numberOrNull(h.shares,row,"shares"),purchasePriceJPY:numberOrNull(h.purchasePriceJPY,row,"purchasePriceJPY")};
  });
}
function validationResponse(error){
  // Only return which field failed, never the contents of a user's holding.
  return {error:"invalid_holdings",row:Number.isInteger(error?.row)?error.row:null,field:typeof error?.field==="string"?error.field:"record"};
}

async function blobStore() {
  const { get, put, del }=await import("@vercel/blob");
  return {
    async read() {
      const result=await get(FILE,{access:"private",useCache:false});
      if(!result)return null;
      if(result.statusCode!==200||!result.stream)throw Error("read_failed");
      const snapshot=await new Response(result.stream).json();
      return {snapshot,etag:result.blob.etag};
    },
    async write(snapshot,previous) {
      return put(FILE,JSON.stringify(snapshot),{access:"private",addRandomSuffix:false,allowOverwrite:!!previous,
        ...(previous?.etag?{ifMatch:previous.etag}:{}),contentType:"application/json",cacheControlMaxAge:60});
    },
    async remove(previous) { await del(FILE,{ifMatch:previous.etag}); }
  };
}

// This endpoint only uploads an explicitly paired device's holdings; reporting
// has a separate read credential. There is no public download or cloud restore.
export function makeHandler({env=process.env,getStore=blobStore,now=Date.now}={}) {
  return async function handler(req,res) {
    res.setHeader("Cache-Control","private, no-store, max-age=0");
    res.setHeader("X-Content-Type-Options","nosniff");
    res.setHeader("Referrer-Policy","no-referrer");
    const send=(code,body)=>res.status(code).json(body);
    const {DO_SYNC_PAIR_KEY:pairKey,DO_SYNC_READ_KEY:readKey,DO_SYNC_COOKIE_SECRET:cookieKey}=env;
    if(env.VERCEL_ENV!=="production"||![pairKey,readKey,cookieKey].every(k=>typeof k==="string"&&k.length>=32))return send(503,{error:"sync_unavailable"});
    try{
      if(req.method==="GET"){
        if(!safeEqual(req.headers.authorization,"Bearer "+readKey))return send(401,{error:"unauthorized"});
        const result=await (await getStore()).read();
        if(!result)return send(404,{error:"not_paired"});
        const {holdings,updatedAt}=result.snapshot;
        return send(200,{schemaVersion:1,holdings:validateHoldings(holdings),updatedAt});
      }
      if(req.method!=="POST"){res.setHeader("Allow","GET, POST");return send(405,{error:"method_not_allowed"})}
      if(!sameOrigin(req))return send(403,{error:"origin"});
      if(!String(req.headers["content-type"]||"").toLowerCase().startsWith("application/json"))return send(415,{error:"content_type"});
      let body;
      try{body=typeof req.body==="string"?JSON.parse(req.body):req.body;if(!body||typeof body!=="object"||Array.isArray(body)||JSON.stringify(body).length>120000)throw Error()}catch{return send(400,{error:"invalid_request"})}
      const device=deviceFromRequest(req,cookieKey,now());
      if(body.action==="pair"){
        if(!safeEqual(body.code,pairKey))return send(401,{error:"unauthorized"});
        if(typeof body.device!=="string"||!DEVICE.test(body.device))return send(400,{error:"invalid_device"});
        let holdings;
        try{holdings=validateHoldings(body.holdings)}catch(error){return send(400,validationResponse(error))}
        if(!holdings.length)return send(400,{error:"initial_empty"});
        const store=await getStore(),previous=await store.read();
        if(previous&&previous.snapshot.device!==body.device)return send(409,{error:"another_device"});
        const updatedAt=new Date(now()).toISOString();
        await store.write({schemaVersion:1,device:body.device,holdings,updatedAt},previous);
        res.setHeader("Set-Cookie",cookie(sessionValue(body.device,cookieKey,now())));
        return send(200,{updatedAt});
      }
      if(!device)return send(401,{error:"pair_required"});
      const store=await getStore(),previous=await store.read();
      if(!previous||previous.snapshot.device!==device)return send(409,{error:"pair_required"});
      if(body.action==="disconnect"){
        await store.remove(previous);
        res.setHeader("Set-Cookie",cookie("",0));
        return send(200,{disconnected:true});
      }
      if(body.action!=="update")return send(400,{error:"invalid_action"});
      let holdings;
      try{holdings=validateHoldings(body.holdings)}catch(error){return send(400,validationResponse(error))}
      if(JSON.stringify(holdings)===JSON.stringify(previous.snapshot.holdings)){
        res.setHeader("Set-Cookie",cookie(sessionValue(device,cookieKey,now())));
        return send(200,{updatedAt:previous.snapshot.updatedAt});
      }
      const updatedAt=new Date(now()).toISOString();
      await store.write({schemaVersion:1,device,holdings,updatedAt},previous);
      res.setHeader("Set-Cookie",cookie(sessionValue(device,cookieKey,now())));
      return send(200,{updatedAt});
    }catch(err){
      // Never log personal holdings or credentials.
      return send(err?.name==="BlobPreconditionFailedError"?409:503,{error:"sync_failed"});
    }
  };
}
export default makeHandler();
