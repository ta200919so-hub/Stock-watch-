import test from "node:test";
import assert from "node:assert/strict";
import {createServer} from "node:http";
import {readFile} from "node:fs/promises";
import {resolve,extname} from "node:path";
import {fileURLToPath} from "node:url";
import {chromium} from "playwright";
const root=fileURLToPath(new URL("../",import.meta.url));
const initial=[{symbol:"AMAT",market:"US",name:"Applied Materials",shares:2,purchasePriceJPY:12345,currentPriceJPY:14000,memo:"private memo"}];
test("phone pairing, stock edit, cloud disconnect and local data preservation",async()=>{
 const calls=[];
 const json=(res,status,data)=>{res.writeHead(status,{"content-type":"application/json","cache-control":"no-store"});res.end(JSON.stringify(data))};
 const server=createServer(async(req,res)=>{
  const path=new URL(req.url,"http://localhost").pathname;
  if(path==="/api/portfolio-sync"){
   let raw="";for await(const chunk of req)raw+=chunk;
   calls.push(JSON.parse(raw));
   return json(res,200,calls.at(-1).action==="disconnect"?{disconnected:true}:{updatedAt:"2027-01-01T03:00:00.000Z"});
  }
  if(path.startsWith("/api/"))return json(res,200,path==="/api/quote"?{priceJPY:15000}:path==="/api/news"?{items:[]}:{});
  const file=path==="/"?"/index.html":path;
  if(!/^\/(index\.html|app\.js|style\.css|sw\.js|manifest\.webmanifest|icon\.svg)$/.test(file)){res.writeHead(404);res.end();return}
  try{const body=await readFile(resolve(root,file.slice(1)));res.writeHead(200,{"content-type":({".html":"text/html",".js":"text/javascript",".css":"text/css",".svg":"image/svg+xml"})[extname(file)]||"text/plain"});res.end(body)}catch{res.writeHead(404);res.end()}
 });
 await new Promise(r=>server.listen(0,"127.0.0.1",r));
 let browser;
 try {
  browser=await chromium.launch({headless:true,...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE?{executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE}:{})});
  const context=await browser.newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true,serviceWorkers:"block"});
  const page=await context.newPage();
  await page.addInitScript(data=>localStorage.setItem("stock-watch-ai-v1",JSON.stringify(data)),initial);
  const base="http://127.0.0.1:"+server.address().port;
  await page.goto(base);await page.waitForTimeout(1200);assert.equal(calls.length,0,"unpaired phone must not transmit funds");
  await page.getByText("連携の設定",{exact:true}).click();
  await page.locator("#doSyncCode").fill("example test credential");
  await page.locator("#doSyncConnect").click();
  await page.waitForFunction(()=>document.querySelector("#doSyncStatus").textContent.includes("自動同期中"));
  assert.equal(calls[0].action,"pair");
  assert.deepEqual(calls[0].holdings,[{symbol:"AMAT",market:"US",name:"Applied Materials",shares:2,purchasePriceJPY:12345}]);
  assert.equal(await page.locator("#doSyncCode").inputValue(),"");
  assert.equal(await page.evaluate(()=>JSON.stringify(localStorage).includes("example test credential")),false);
  await page.locator("[data-edit]").first().click();
  await page.locator("#editShares").fill("3");
  await page.locator("#editForm button[type=submit]").click();
  await page.waitForFunction(()=>document.querySelector("#doSyncStatus").textContent.includes("自動同期中"));
  await page.waitForTimeout(1200);
  const latest=calls.filter(x=>x.action==="update").at(-1);
  assert.equal(latest.holdings[0].shares,3);
  assert.equal(latest.code,undefined);
  page.once("dialog",dialog=>dialog.accept());
  await page.locator("#doSyncDisconnect").click();
  await page.waitForFunction(()=>document.querySelector("#doSyncStatus").textContent.includes("未連携"));
  assert.equal(calls.at(-1).action,"disconnect");
  assert.equal(await page.evaluate(()=>JSON.parse(localStorage.getItem("stock-watch-ai-v1"))[0].shares),3);
  await context.close();
 }finally{if(browser)await browser.close();await new Promise(r=>server.close(r))}
});
