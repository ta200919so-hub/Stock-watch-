const KEY="stock-watch-ai-v1";
const BACKUP_KEY="stock-watch-ai-backup-v1";
// Snapshot used for optimistic concurrency across tabs on the same device.
let lastKnownPrimary=null;
let filter="ALL";
let searchTimer=null;
let addSearchRequestId=0;
let addSubmissionId=0;
let addSubmissionPending=false;
let portfolioRevision=0;
let detailFromSearch=false;
const $=s=>document.querySelector(s);
const yen=n=>"¥"+new Intl.NumberFormat("ja-JP",{maximumFractionDigits:0}).format(Number(n)||0);
const num=n=>new Intl.NumberFormat("ja-JP",{maximumFractionDigits:4}).format(Number(n)||0);
const escapeHtml=x=>String(x??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#039;"}[c]));
// Only allow browser-safe news destinations; HTML escaping alone does not block javascript: links.
function safeNewsUrl(value){
  if(typeof value!=="string")return "#";
  try{
    const url=new URL(value);
    return url.protocol==="https:"||url.protocol==="http:"?url.href:"#";
  }catch{return "#"}
}
const safeNewsImpact=value=>value==="positive"?"positive":value==="negative"?"negative":"neutral";
// News from old localStorage snapshots or external APIs may contain non-article values.
const usableNewsItems=value=>Array.isArray(value)?value.filter(n=>n&&typeof n==="object"&&!Array.isArray(n)&&typeof n.title==="string"&&n.title.trim().length>0):[];

function migrate(s){
  if("purchasePriceJPY" in s) return s;
  return {
    market:s.market||"JP", name:s.name||"", symbol:s.ticker||"",
    purchasePriceJPY:Number(s.start)||0, shares:null, purchaseDate:"",
    currentPriceJPY:Number(s.current)||0, memo:s.memo||"",
    view:s.view||"—", ai:s.ai||"", updatedAt:null, legacy:true
  };
}
const validStoredHolding=x=>x!==null&&typeof x==="object"&&!Array.isArray(x)&&["symbol","ticker","name"].some(k=>typeof x[k]==="string"&&x[k].trim().length>0);
const validStoredPortfolio=x=>Array.isArray(x)&&(x.length===0||x.every(validStoredHolding));
function readStocks(){
  let partial=null;
  for(const key of [KEY,BACKUP_KEY]){
    try{
      const raw=localStorage.getItem(key);
      if(key===KEY)lastKnownPrimary=raw;
      if(raw===null)continue;
      const parsed=JSON.parse(raw);
      if(Array.isArray(parsed)){
        if(parsed.length===0){if(key===KEY||partial===null)return [];continue}
        const valid=parsed.filter(validStoredHolding);
        if(valid.length===parsed.length)return valid.map(migrate);
        // Prefer a complete backup over a primary that would silently drop entries.
        if(valid.length&&partial===null)partial=valid.map(migrate);
      }
    }catch(e){console.warn("Portfolio recovery failed for",key,e)}
  }
  // Show recognizable entries if no complete snapshot exists, but save() will
  // refuse to overwrite the incomplete source until recovery is possible.
  return partial||[];
}
let stocks=readStocks();
function save({preserveBackup=false}={}){
  let oldBackup=null,backupUpdated=false;
  try{
    const previous=localStorage.getItem(KEY);
    // Another tab may have added/edited/deleted holdings since this tab loaded.
    // Never replace that newer portfolio (or rotate its backup) with stale data.
    if(previous!==lastKnownPrimary){
      alert("別のタブで保有データが更新されています。データを守るため保存を中止しました。この画面を再読み込みしてから編集してください。");
      return false;
    }
    if(previous!==null){
      let prior;
      try{prior=JSON.parse(previous)}catch{}
      const validPrimary=validStoredPortfolio(prior);
      if(!validPrimary){
        // Do not destroy the only copy of a potentially recoverable portfolio.
        let validBackup=false;
        try{const backup=JSON.parse(localStorage.getItem(BACKUP_KEY));validBackup=Array.isArray(backup)&&backup.length>0&&backup.every(validStoredHolding)}catch{}
        if(!validBackup){
          alert("保有データを安全に復元できないため、既存の保存内容を上書きせず中止しました。");
          return false;
        }
      }
      if(Array.isArray(prior)&&prior.length>0&&prior.every(validStoredHolding)){
        oldBackup=localStorage.getItem(BACKUP_KEY);
        // Background quote refreshes must not erase the last recovery point
        // for an actual holding edit. Seed or repair a missing/corrupt backup.
        let healthyBackup=false;
        try{
          const parsedBackup=JSON.parse(oldBackup);
          healthyBackup=Array.isArray(parsedBackup)&&parsedBackup.length>0&&parsedBackup.every(validStoredHolding);
        }catch{}
        if(!preserveBackup||!healthyBackup){
          localStorage.setItem(BACKUP_KEY,previous);
          backupUpdated=true;
        }
      }
    }
    const serialized=JSON.stringify(stocks);
    localStorage.setItem(KEY,serialized);
    lastKnownPrimary=serialized;
    // Sync failures must never undo a successful local save.
    try{if(typeof queueDoPortfolioSync==="function")queueDoPortfolioSync()}catch{}
    return true;
  }catch(e){
    // If writing the new primary failed, retain the older recovery snapshot.
    // localStorage writes are atomic per key, but not across both keys.
    if(backupUpdated){
      try{
        if(oldBackup===null)localStorage.removeItem(BACKUP_KEY);
        else localStorage.setItem(BACKUP_KEY,oldBackup);
      }catch(rollbackError){console.error("Portfolio backup rollback failed",rollbackError)}
    }
    console.error("Portfolio save failed",e);
    alert("保有データを保存できませんでした。端末の空き容量とブラウザ設定を確認してください。");
    return false;
  }
}
// Restore is explicit: never replace holdings silently on page load.
function restorePortfolioBackup(){
  let recovered;
  try{
    const raw=localStorage.getItem(BACKUP_KEY);
    if(raw===null)return {ok:false,reason:"missing"};
    const parsed=JSON.parse(raw);
    if(!Array.isArray(parsed)||!parsed.length||!parsed.every(validStoredHolding))return {ok:false,reason:"invalid"};
    recovered=parsed.map(migrate);
  }catch{return {ok:false,reason:"invalid"}}
  if(!confirm("バックアップから保有銘柄を復元しますか？現在の保有一覧は置き換わります。"))return {ok:false,reason:"cancelled"};
  const original=stocks;
  stocks=recovered;
  // A valid backup must survive the restore itself; save() also rejects
  // stale tabs and failed primary writes before accepting the new snapshot.
  if(!save({preserveBackup:true})){stocks=original;return {ok:false,reason:"save_failed"}}
  portfolioRevision++;
  return {ok:true,count:stocks.length};
}

function pnlPct(s){
  if(!s.shares||!s.purchasePriceJPY||!s.currentPriceJPY)return null;
  return (s.currentPriceJPY/s.purchasePriceJPY-1)*100;
}
const JA_NAMES={
  "NVDA":"エヌビディア","AMAT":"アプライド マテリアルズ","AAPL":"アップル","MSFT":"マイクロソフト","GOOGL":"アルファベット","GOOG":"アルファベット","AMZN":"アマゾン","META":"メタ・プラットフォームズ","TSLA":"テスラ","AVGO":"ブロードコム","QCOM":"クアルコム",
  "8035.T":"東京エレクトロン","7974.T":"任天堂","2802.T":"味の素","8001.T":"伊藤忠商事","7011.T":"三菱重工業","7012.T":"川崎重工業","7701.T":"島津製作所","5332.T":"TOTO","7203.T":"トヨタ自動車","6758.T":"ソニーグループ","6501.T":"日立製作所","6702.T":"富士通","6502.T":"東芝"
};
function displayName(s){return JA_NAMES[s.symbol]||s.name||s.symbol||"銘柄"}
const COMPANY_THEMES={
 "7012.T":["防衛・航空宇宙の受注","エネルギー・水素関連","大型案件の採算と受注残"],
 "7011.T":["防衛予算と受注残","GTCC・エネルギー需要","航空宇宙・原子力"],
 "8035.T":["AI/HBM向け半導体投資","先端ロジック・メモリ設備投資","中国向け規制と需要"],
 "5332.T":["半導体向け静電チャック","住宅設備需要","セラミック事業の採算"],
 "7701.T":["分析・計測機器需要","半導体・製薬向け設備投資","海外売上と利益率"],
 "7974.T":["Switchプラットフォーム","マリオ・ポケモン等IP収益","ハード移行期の販売動向"],
 "2802.T":["ABFなど電子材料","食品の価格改定","海外成長と利益率"],
 "8001.T":["非資源事業の利益成長","消費関連・ファミリーマート","株主還元と資本効率"],
 "AMAT":["AI/HBM向け装置需要","先端ロジック・メモリ投資","中国規制とサービス収益"],
 "NVDA":["AIアクセラレータ需要","次世代GPU供給","データセンター投資と競争"],
 "QCOM":["スマホ半導体需要","車載・IoT成長","エッジAIとライセンス収益"],
 "7203.T":["HV・EV販売構成","為替と北米収益","自動運転・ソフトウェア投資"],
 "6758.T":["ゲーム・音楽・映画IP","イメージセンサー需要","PlayStation収益"],
 "6501.T":["デジタル・Lumada","送配電・エネルギー投資","鉄道・社会インフラ"],
 "6702.T":["AI・データセンター","MONAKAプロセッサ","国内DX・モダナイゼーション"]
};
function companyThemes(s){return COMPANY_THEMES[s.symbol]||[`${SECTORS[s.symbol]||"主力事業"}の需要`,"次回決算の売上・利益","会社予想と重要ニュース"]}

const SECTORS={"NVDA":"半導体","AMAT":"半導体","QCOM":"半導体","AVGO":"半導体","8035.T":"半導体","7974.T":"ゲーム","2802.T":"食品","8001.T":"商社","7011.T":"重工","7012.T":"重工","7701.T":"精密機器","5332.T":"住宅設備","7203.T":"自動車","6758.T":"エンタメ","6501.T":"IT・インフラ","6702.T":"IT","AAPL":"テクノロジー","MSFT":"テクノロジー","GOOGL":"インターネット","AMZN":"消費・クラウド","META":"インターネット","TSLA":"自動車"};
function stockScore(s){
  const p=pnlPct(s),d=Number.isFinite(s.dayChangePct)?s.dayChangePct:0;
  if(p===null)return null;
  let score=50+Math.max(-15,Math.min(15,p/2))+Math.max(-10,Math.min(10,d*2));
  if(p>35)score-=8;if(p<-20)score-=8;
  if(Number.isFinite(s.fundamentals?.profitMargin))score+=s.fundamentals.profitMargin>0.15?6:s.fundamentals.profitMargin<0? -8:2;
  if(Number.isFinite(s.fundamentals?.revenueGrowth))score+=s.fundamentals.revenueGrowth>0.1?6:s.fundamentals.revenueGrowth<0? -6:0;
  if(Number.isFinite(s.fundamentals?.trailingPE)&&s.fundamentals.trailingPE>60)score-=5;
  return Math.max(0,Math.min(100,Math.round(score)));
}
// Only compute concentration when every held position has a valid quote.
function portfolioWeight(s){
  const held=stocks.filter(x=>x.shares>0&&x.purchasePriceJPY>0);
  if(held.some(x=>!Number.isFinite(x.currentPriceJPY)||x.currentPriceJPY<=0))return null;
  const total=held.reduce((a,x)=>a+x.shares*x.currentPriceJPY,0);
  return total>0&&s.shares>0&&s.purchasePriceJPY>0?s.shares*s.currentPriceJPY/total:null;
}
function decision(s){
  const base=stockScore(s);if(base===null)return {label:"データ待ち",kind:"neutral",score:null,reasons:["株価と保有情報を更新してください。"]};
  let score=base,reasons=[];const f=s.fundamentals||{},news=usableNewsItems(s.news);
  const weight=portfolioWeight(s);
  const pos=news.filter(n=>n.impact==="positive").length,neg=news.filter(n=>n.impact==="negative").length;
  if(pos>neg){score+=5;reasons.push("直近ニュースは好材料が優勢");}else if(neg>pos){score-=7;reasons.push("直近ニュースは悪材料が優勢");}
  if(Number.isFinite(f.revenueGrowth)){if(f.revenueGrowth>0.1)reasons.push("売上成長率が10%超");else if(f.revenueGrowth<0)reasons.push("売上成長率がマイナス");}
  if(Number.isFinite(f.profitMargin)&&f.profitMargin>0.15)reasons.push("利益率が比較的高い");
  if(Number.isFinite(f.trailingPE)&&f.trailingPE>60){score-=4;reasons.push("PERが高水準");}
  if(weight!==null&&weight>0.35){score-=10;reasons.push("ポートフォリオ比率が35%超");}
  score=Math.max(0,Math.min(100,Math.round(score)));
  const label=score>=68?"買い増し検討":score<45?"注意":"様子見",kind=score>=68?"positive":score<45?"negative":"neutral";
  if(!reasons.length)reasons.push("価格・企業指標を総合すると中立圏");
  return {label,kind,score,reasons:reasons.slice(0,3)};
}
function autoComment(s){
 const d=Number.isFinite(s.dayChangePct)?s.dayChangePct:null,f=s.fundamentals||{},news=usableNewsItems(s.news),name=displayName(s),sector=SECTORS[s.symbol]||"事業";
 const pos=news.filter(n=>n.impact==="positive"),neg=news.filter(n=>n.impact==="negative");let score=50,evidence=[],drivers=[];
 if(Number.isFinite(f.revenueGrowth)){score+=f.revenueGrowth>0.1?12:f.revenueGrowth<0?-12:3;evidence.push(`売上 ${f.revenueGrowth>=0?"+":""}${(f.revenueGrowth*100).toFixed(1)}%`);drivers.push(f.revenueGrowth>0?`売上が前年比${(f.revenueGrowth*100).toFixed(1)}%伸びている`:`売上が前年比${Math.abs(f.revenueGrowth*100).toFixed(1)}%減っている`)}
 if(Number.isFinite(f.earningsGrowth)){score+=f.earningsGrowth>0.1?12:f.earningsGrowth<0?-12:2;evidence.push(`利益 ${f.earningsGrowth>=0?"+":""}${(f.earningsGrowth*100).toFixed(1)}%`);drivers.push(f.earningsGrowth>0?"利益成長が売上の伸びを支えている":"利益成長が弱く採算の確認が必要")}
 if(Number.isFinite(f.profitMargin)){score+=f.profitMargin>0.15?7:f.profitMargin<0?-10:1;evidence.push(`利益率 ${(f.profitMargin*100).toFixed(1)}%`)}
 const pe=Number.isFinite(f.forwardPE)?f.forwardPE:f.trailingPE;if(Number.isFinite(pe)){score+=pe<15?6:pe>45?-8:0;evidence.push(`${Number.isFinite(f.forwardPE)?"予想":""}PER ${pe.toFixed(1)}倍`);drivers.push(pe>45?"成長期待を織り込んだ高い評価が下落リスク":"バリュエーションは極端な割高圏ではない")}
 if(d!==null){score+=Math.max(-7,Math.min(7,d*1.4));evidence.push(`前日比 ${d>=0?"+":""}${d.toFixed(1)}%`)}
 if(pos.length>neg.length){score+=8;drivers.push(`直近ニュースでは「${pos[0].title}」がプラス材料`)}else if(neg.length>pos.length){score-=10;drivers.push(`直近ニュースでは「${neg[0].title}」がリスク材料`)}
 // Quarterly revenue and operating-income signals must affect the label too.
 if(Number.isFinite(f.quarterRevenueGrowth)){score+=f.quarterRevenueGrowth>0.1?7:f.quarterRevenueGrowth<0?-7:1;evidence.push(`四半期売上 ${f.quarterRevenueGrowth>=0?"+":""}${(f.quarterRevenueGrowth*100).toFixed(1)}%`)} if(Number.isFinite(f.quarterOperatingIncomeGrowth)){score+=f.quarterOperatingIncomeGrowth>0.1?8:f.quarterOperatingIncomeGrowth<0?-8:1;evidence.push(`営業利益 ${f.quarterOperatingIncomeGrowth>=0?"+":""}${(f.quarterOperatingIncomeGrowth*100).toFixed(1)}%`)} score=Math.max(0,Math.min(100,Math.round(score)));
 const view=score>=67?"強気寄り":score<40?"慎重":"中立";
 const confidence=[f.revenueGrowth,f.earningsGrowth,f.profitMargin,pe,d,f.quarterRevenueGrowth,f.quarterOperatingIncomeGrowth].filter(Number.isFinite).length+(news.length?1:0),quality=confidence>=6?"高":confidence>=3?"中":"低";
 const short=d===null?`${name}は短期価格データが不足。ニュース材料を優先して確認。`:`${name}の短期は前日比${d>=0?"+":""}${d.toFixed(1)}%。${Math.abs(d)>=3?"値動きが大きいため材料の継続性を確認したい。":"価格だけでは方向を決めにくく、次の材料待ち。"}`;
 const themes=companyThemes(s); const base=`${name}は「${themes[0]}」「${themes[1]}」を中心に確認。${drivers.slice(0,2).join("一方、")||sector+"の業績推移が中心材料"}。現在は${view}。`;
 const bull=`${themes[0]}が想定以上に伸び、${pos.length?pos[0].title+"のような好材料が業績に反映され":"売上・利益が市場予想を上回れば"}上振れ余地。`;
 const bear=`${themes[2]}に悪化が見られ、${neg.length?neg[0].title+"の影響が長引くか、":"売上または利益成長が鈍化し、"}${Number.isFinite(pe)&&pe>30?"高いPERの修正が起きる":"採算が悪化する"}場合は下振れ。`;
 const change=`次の決算で売上・利益の方向が現在の想定と逆転する、または重要ニュースの材料方向が変われば見通しを再評価。`;
 return {view,score,short,base,bull,bear,change,evidence:evidence.slice(0,5),quality};
}
function focusScore(s){
  let score=0,reasons=[];const d=Number.isFinite(s.dayChangePct)?s.dayChangePct:0,dec=decision(s),news=usableNewsItems(s.news);
  const weight=portfolioWeight(s);
  if(Math.abs(d)>=3){score+=25+Math.min(15,Math.abs(d)*2);reasons.push(`前日比 ${d>=0?"+":""}${d.toFixed(1)}% と値動き大`);}
  const neg=news.filter(n=>n.impact==="negative").length,pos=news.filter(n=>n.impact==="positive").length;
  if(neg){score+=20+neg*5;reasons.push("悪材料ニュースを確認");}else if(pos){score+=10+pos*3;reasons.push("好材料ニュースあり");}
  if(dec.kind==="negative"){score+=20;reasons.push("総合判定が注意");}
  if(weight!==null&&weight>=0.25){score+=Math.round(weight*30);reasons.push(`保有比率 ${(weight*100).toFixed(0)}%`);}
  const p=pnlPct(s);if(p!==null&&Math.abs(p)>=20){score+=10;reasons.push(`買値比 ${p>=0?"+":""}${p.toFixed(0)}%`);}
  if(!reasons.length)reasons.push("大きな警戒材料は少なめ");
  return {score,reasons:reasons.slice(0,2),decision:dec};
}
function renderTodayFocus(){
  const box=$("#todayFocus");if(!box)return;
  const items=stocks.filter(s=>s.shares>0&&s.currentPriceJPY>0).map(s=>({s,...focusScore(s)})).sort((a,b)=>b.score-a.score).slice(0,3);
  box.innerHTML=items.length?items.map((x,i)=>`<div class="focus-card"><b>#${i+1}</b><div><strong>${escapeHtml(displayName(x.s))}</strong><p>${x.reasons.map(escapeHtml).join(" ・ ")}</p></div><span class="${x.decision.kind}">${escapeHtml(x.decision.label)}</span></div>`).join(""):'<div class="muted">保有銘柄を登録・更新すると表示されます。</div>';
}
function portfolio(){
  const held=stocks.filter(s=>s.shares>0&&s.purchasePriceJPY>0);
  const cost=held.reduce((a,s)=>a+s.purchasePriceJPY*s.shares,0);
  // Unknown prices must not be treated as zero: that would invent a loss.
  const hasUnknownPrice=held.some(s=>!Number.isFinite(s.currentPriceJPY)||s.currentPriceJPY<=0);
  const value=hasUnknownPrice?null:held.reduce((a,s)=>a+s.currentPriceJPY*s.shares,0);
  return {cost,value,pnl:value===null?null:value-cost,pct:value===null||!cost?null:((value/cost)-1)*100};
}
function renderDetail(i){
  detailFromSearch=false;
  const s=stocks[i];if(!s)return;const c=autoComment(s),dec=decision(s),f=s.fundamentals||{};
  // Older saved records and malformed upstream responses must not break detail rendering.
  const newsItems=usableNewsItems(s.news);
  $("#detailTitle").textContent=displayName(s);$("#detailPrice").textContent=s.currentPriceJPY?yen(s.currentPriceJPY):"—";
  $("#detailBody").innerHTML=`
    <div class="decision ${dec.kind}"><div><span>総合判定</span><strong>${escapeHtml(dec.label)}</strong></div><p>${dec.reasons.map(escapeHtml).join(" ・ ")}</p></div>
    <section id="financialDetailSection" class="detail-section"><h3>決算分析</h3><div class="fundamentals detail-metrics"><div><span>次回決算</span><strong>${Number.isFinite(f.nextEarningsDate)?new Date(f.nextEarningsDate*1000).toLocaleDateString("ja-JP"):"—"}</strong></div><div><span>四半期売上</span><strong>${Number.isFinite(f.quarterRevenueJPY)?new Intl.NumberFormat("ja-JP",{notation:"compact",maximumFractionDigits:1}).format(f.quarterRevenueJPY)+"円":"—"}</strong></div><div><span>売上 前年比</span><strong>${Number.isFinite(f.quarterRevenueGrowth)?(f.quarterRevenueGrowth>=0?"+":"")+(f.quarterRevenueGrowth*100).toFixed(1)+"%":"—"}</strong></div><div><span>営業利益</span><strong>${Number.isFinite(f.quarterOperatingIncomeJPY)?new Intl.NumberFormat("ja-JP",{notation:"compact",maximumFractionDigits:1}).format(f.quarterOperatingIncomeJPY)+"円":"—"}</strong></div><div><span>営業利益 前年比</span><strong>${Number.isFinite(f.quarterOperatingIncomeGrowth)?(f.quarterOperatingIncomeGrowth>=0?"+":"")+(f.quarterOperatingIncomeGrowth*100).toFixed(1)+"%":"—"}</strong></div><div><span>EPSサプライズ</span><strong>${Number.isFinite(f.earningsSurprisePct)?(f.earningsSurprisePct>=0?"+":"")+(f.earningsSurprisePct*100).toFixed(1)+"%":"—"}</strong></div></div><p class="muted">最新四半期と前年同期を比較。金額は日本円表示。${f.quarterFinancialCurrency&&Number.isFinite(f.quarterFxRateJPY)?`換算: 1 ${escapeHtml(f.quarterFinancialCurrency)} = ${num(f.quarterFxRateJPY)}円${f.quarterFxDate?`（${escapeHtml(f.quarterFxDate)}時点）`:"" }。`:"為替レートや決算通貨が不明な金額は — 表示。"}</p></section><section class="detail-section"><h3>企業指標</h3><div class="fundamentals detail-metrics"><div><span>PER</span><strong>${Number.isFinite(f.trailingPE)?f.trailingPE.toFixed(1)+"倍":"—"}</strong></div><div><span>予想PER</span><strong>${Number.isFinite(f.forwardPE)?f.forwardPE.toFixed(1)+"倍":"—"}</strong></div><div><span>売上成長</span><strong>${Number.isFinite(f.revenueGrowth)?(f.revenueGrowth*100).toFixed(1)+"%":"—"}</strong></div><div><span>利益率</span><strong>${Number.isFinite(f.profitMargin)?(f.profitMargin*100).toFixed(1)+"%":"—"}</strong></div><div><span>利益成長</span><strong>${Number.isFinite(f.earningsGrowth)?(f.earningsGrowth*100).toFixed(1)+"%":"—"}</strong></div><div><span>目標株価</span><strong>${Number.isFinite(f.targetMeanPriceJPY)?yen(f.targetMeanPriceJPY):"—"}</strong></div></div></section>
    <section class="detail-section"><h3>注目テーマ</h3><div class="evidence">${companyThemes(s).map(x=>`<span>${escapeHtml(x)}</span>`).join("")}</div></section><section class="detail-section"><h3>AI見通し</h3><div class="ai outlook"><div class="ai-head"><span class="badge">${escapeHtml(c.view)}</span><span class="badge">データ信頼度 ${c.quality}</span></div><div class="evidence">${c.evidence.length?c.evidence.map(x=>`<span>${escapeHtml(x)}</span>`).join(""):'<span>取得データ待ち</span>'}</div><div class="ai-grid"><div><b>短期</b><span>${escapeHtml(c.short)}</span></div><div><b>基本</b><span>${escapeHtml(c.base)}</span></div><div><b>強気</b><span>${escapeHtml(c.bull)}</span></div><div><b>弱気</b><span>${escapeHtml(c.bear)}</span></div><div><b>変更条件</b><span>${escapeHtml(c.change)}</span></div></div></div></section>
    <section class="detail-section"><h3>最新ニュース</h3>${newsItems.length?`<div class="news-box">${newsItems.slice(0,5).map(n=>`<a class="news-item" href="${escapeHtml(safeNewsUrl(n.url))}" target="_blank" rel="noopener noreferrer"><div><span class="impact ${safeNewsImpact(n.impact)}">${n.impact==="positive"?"好材料":n.impact==="negative"?"悪材料":"中立"}</span><small>${escapeHtml(n.publisher||"News")}</small></div><strong>${escapeHtml(n.title)}</strong><p>${escapeHtml(n.reason)}</p></a>`).join("")}</div>`:'<p class="muted">ニュースデータ待ち</p>'}</section>`;
  showAnalytics(s);
  $("#homeView").hidden=true;$("#detailView").hidden=false;window.scrollTo(0,0);
  // Existing holdings can contain pre-upgrade fundamentals in localStorage.
  // Refresh the financial panel without touching the saved portfolio or its backup.
  if((Number.isFinite(f.quarterRevenue)&&!Number.isFinite(f.quarterRevenueJPY))||
     (Number.isFinite(f.quarterOperatingIncome)&&!Number.isFinite(f.quarterOperatingIncomeJPY))){
    const symbol=s.symbol,financialSection=$("#financialDetailSection");
    fetchTimeout("/api/fundamentals?symbol="+encodeURIComponent(symbol)+"&market="+encodeURIComponent(s.market))
      .then(r=>r.ok?r.json():null).then(next=>{
        // Only update the exact panel that initiated the request. Never overwrite
        // another holding's detail, and never reset the selected chart range.
        if(!next||typeof next!=="object"||Array.isArray(next)||next.unavailable===true||
           !((Number.isFinite(next.quarterRevenue)&&Number.isFinite(next.quarterRevenueJPY))||
             (Number.isFinite(next.quarterOperatingIncome)&&Number.isFinite(next.quarterOperatingIncomeJPY)))||
           stocks[i]!==s||s.symbol!==symbol||$("#detailView").hidden||
           detailFromSearch||!financialSection?.isConnected||
           $("#financialDetailSection")!==financialSection)return;
        s.fundamentals=mergeFundamentals(s.fundamentals,next);
        const latest=s.fundamentals,metrics=financialSection.querySelectorAll(".detail-metrics > div > strong");
        const compactJPY=value=>Number.isFinite(value)?
          new Intl.NumberFormat("ja-JP",{notation:"compact",maximumFractionDigits:1}).format(value)+"円":"—";
        const growth=value=>Number.isFinite(value)?
          (value>=0?"+":"")+(value*100).toFixed(1)+"%":"—";
        if(metrics.length>=6){
          metrics[0].textContent=Number.isFinite(latest.nextEarningsDate)?
            new Date(latest.nextEarningsDate*1000).toLocaleDateString("ja-JP"):"—";
          metrics[1].textContent=compactJPY(latest.quarterRevenueJPY);
          metrics[2].textContent=growth(latest.quarterRevenueGrowth);
          metrics[3].textContent=compactJPY(latest.quarterOperatingIncomeJPY);
          metrics[4].textContent=growth(latest.quarterOperatingIncomeGrowth);
          metrics[5].textContent=growth(latest.earningsSurprisePct);
        }
        const note=financialSection.querySelector("p.muted");
        if(note)note.textContent="最新四半期と前年同期を比較。金額は日本円表示。"+
          (latest.quarterFinancialCurrency&&Number.isFinite(latest.quarterFxRateJPY)?
            "換算: 1 "+latest.quarterFinancialCurrency+" = "+num(latest.quarterFxRateJPY)+"円"+
            (latest.quarterFxDate?"（"+latest.quarterFxDate+"時点）":"")+"。":
            "為替レートや決算通貨が不明な金額は — 表示。");
      }).catch(()=>{});
  }
}
function render(){
  const shown=stocks.filter(s=>filter==="ALL"||s.market===filter);
  $("#list").innerHTML=shown.length?shown.map(s=>{
    const i=stocks.indexOf(s),p=pnlPct(s),cls=p===null?"":p>=0?"up":"down";
    // Legacy or partially recovered holdings can have shares but no valid buy price.
    // Never format a null percentage or invent a profit for those records.
    const hasCost=Number.isFinite(s.purchasePriceJPY)&&s.purchasePriceJPY>0&&Number.isFinite(s.shares)&&s.shares>0;
    const hasPrice=Number.isFinite(s.currentPriceJPY)&&s.currentPriceJPY>0;
    const cost=hasCost?s.purchasePriceJPY*s.shares:null;
    const value=hasCost&&hasPrice?s.currentPriceJPY*s.shares:null;
    const pl=cost!==null&&value!==null?value-cost:null,dec=decision(s),c=autoComment(s);
    return `<article class="card compact-card" data-detail="${i}"><div class="top"><div><div class="name">${escapeHtml(displayName(s))}</div><div class="market">${s.market==="JP"?"🇯🇵 日本株":"🇺🇸 米国株"}</div></div><div class="price">${s.currentPriceJPY?yen(s.currentPriceJPY):"—"}<div class="price-label">現在株価</div></div></div>
    ${s.shares?`<div class="holding-grid compact-holding"><div><span>購入価格</span><strong>${hasCost?yen(s.purchasePriceJPY):"—"}</strong></div><div><span>保有株数</span><strong>${num(s.shares)}株</strong></div></div><div class="pnl-row"><span>含み損益</span><strong class="${cls}">${pl===null||p===null?"—":`${pl>=0?"+":""}${yen(pl)}　${p>=0?"+":""}${p.toFixed(1)}%`}</strong></div>`:""}
    <div class="compact-decision"><span class="${dec.kind}">${escapeHtml(dec.label)}</span></div>
    <div class="bottom"><div class="small">${s.updatedAt?`更新 ${new Date(s.updatedAt).toLocaleString("ja-JP")}`:""}</div><div class="card-actions"><button class="edit" data-edit="${i}">編集</button><button class="delete" data-del="${i}">削除</button><span class="detail-arrow">分析を見る ›</span></div></div></article>`;
  }).join(""):`<div class="empty">保有銘柄を追加してポートフォリオ管理を始めよう。</div>`;
  const t=portfolio();$("#totalCost").textContent=yen(t.cost);$("#totalValue").textContent=t.value===null?"—":yen(t.value);$("#totalPnl").textContent=t.pnl===null?"—":(t.pnl>=0?"+":"")+yen(t.pnl);$("#totalPnl").className=t.pnl===null?"":t.pnl>=0?"up":"down";$("#totalPnlPct").textContent=t.pct===null?"—":`${t.pct>=0?"+":""}${t.pct.toFixed(1)}%`;$("#totalPnlPct").className=t.pct===null?"":t.pct>=0?"up":"down";renderTodayFocus();renderAllocation();renderRecommendations();
}
function renderRecommendations(){
  const box=$("#recommendations"); if(!box)return;
  const held=new Set(stocks.map(s=>s.symbol));
  const sectorCounts={};stocks.forEach(s=>{const sec=SECTORS[s.symbol]||"その他";sectorCounts[sec]=(sectorCounts[sec]||0)+1});
  const candidates=[
    {symbol:"2802.T",name:"味の素",sector:"食品",why:"景気敏感・半導体への偏りを和らげる候補"},
    {symbol:"8001.T",name:"伊藤忠商事",sector:"商社",why:"事業分散が広く、単一テーマへの集中を抑えやすい"},
    {symbol:"7203.T",name:"トヨタ自動車",sector:"自動車",why:"製造業の中でも半導体装置とは異なる収益源"},
    {symbol:"6758.T",name:"ソニーグループ",sector:"エンタメ",why:"ゲーム・音楽・映像などIP収益を組み合わせられる"},
    {symbol:"MSFT",name:"マイクロソフト",sector:"テクノロジー",why:"AI需要を取り込みつつクラウド・ソフトの継続収益も持つ"}
  ].filter(x=>!held.has(x.symbol)).map(x=>({...x,fit:sectorCounts[x.sector]?72:86})).sort((a,b)=>b.fit-a.fit).slice(0,3);
  box.innerHTML=candidates.length?candidates.map(x=>`<div class="recommend"><div><strong>${escapeHtml(x.name)}</strong><span>${escapeHtml(x.sector)}</span></div><b>${x.fit}点</b><p>${escapeHtml(x.why)}</p><small>候補スコアはポートフォリオ分散を中心に算出。買い推奨ではありません。</small></div>`).join(""):'<div class="muted">候補を計算するには保有銘柄を登録してください。</div>';
}
function renderAllocation(){
  // Match portfolio() eligibility: missing buy prices must not inflate the
  // allocation chart while those same positions are absent from total value.
  const eligible=stocks.filter(s=>Number.isFinite(s.shares)&&s.shares>0&&Number.isFinite(s.purchasePriceJPY)&&s.purchasePriceJPY>0);
  const unpriced=eligible.filter(s=>!Number.isFinite(s.currentPriceJPY)||s.currentPriceJPY<=0);
  const held=eligible.filter(s=>Number.isFinite(s.currentPriceJPY)&&s.currentPriceJPY>0).map(s=>({...s,value:s.shares*s.currentPriceJPY})).sort((a,b)=>b.value-a.value);
  const total=held.reduce((a,s)=>a+s.value,0);
  $("#donutTotal").textContent=yen(total); $("#holdingCount").textContent=eligible.length?eligible.length+"銘柄":"";
  if(unpriced.length){
    $("#donutTotal").textContent="—";
    $("#donut").style.background="var(--panel2)";
    $("#legend").innerHTML='<span class="muted">株価未取得の銘柄があるため、構成比は表示できません</span>';
    $("#concentration").textContent="株価を更新すると全銘柄の構成比を表示します。";
    return;
  }
  if(!total){$("#donut").style.background="var(--panel2)";$("#legend").innerHTML='<span class="muted">現在株価を取得すると表示されます</span>';$("#concentration").textContent="保有データが揃うと構成比を分析します。";return}
  const colors=["#7c8cff","#4ade80","#fbbf24","#fb7185","#38bdf8","#c084fc","#fb923c","#94a3b8"];
  let at=0,stops=[];held.forEach((s,i)=>{const p=s.value/total*100;stops.push(`${colors[i%colors.length]} ${at}% ${at+p}%`);at+=p});
  $("#donut").style.background=`conic-gradient(${stops.join(",")})`;
  $("#legend").innerHTML=held.map((s,i)=>`<div class="legend-row"><i style="background:${colors[i%colors.length]}"></i><span>${escapeHtml(displayName(s))}</span><strong>${(s.value/total*100).toFixed(1)}%</strong></div>`).join("");
  const top=held[0],pct=top.value/total*100,name=displayName(top);
  $("#concentration").textContent=pct>=40?`⚠️ ${name}が${pct.toFixed(0)}%を占めています。1銘柄への集中度は高めです。`:`✓ 最大比率は${name}の${pct.toFixed(0)}%。銘柄別の偏りをここで確認できます。`;
}
function status(msg,type=""){
  const el=$("#status"); el.hidden=!msg; el.textContent=msg; el.className=`status ${type}`;
}
async function fetchTimeout(url,ms=8000){const c=new AbortController(),t=setTimeout(()=>c.abort(),ms);try{return await fetch(url,{signal:c.signal})}finally{clearTimeout(t)}}
function mergeFundamentals(previous,next){
  const old=previous&&typeof previous==="object"&&!Array.isArray(previous)?previous:{};
  const merged={...old};
  // Partial successful API responses must not null out previously saved metrics.
  for(const key of ["trailingPE","forwardPE","marketCap","profitMargin","revenueGrowth","earningsGrowth","nextEarningsDate","earningsSurprisePct"]){
    if(Number.isFinite(next[key]))merged[key]=next[key];
  }
  if(Number.isFinite(next.targetMeanPrice)){
    merged.targetMeanPrice=next.targetMeanPrice;
    merged.targetMeanPriceJPY=Number.isFinite(next.targetMeanPriceJPY)?next.targetMeanPriceJPY:null;
  }
  for(const [raw,converted,growth] of [
    ["quarterRevenue","quarterRevenueJPY","quarterRevenueGrowth"],
    ["quarterOperatingIncome","quarterOperatingIncomeJPY","quarterOperatingIncomeGrowth"]
  ]){
    if(Number.isFinite(next[raw])){
      merged[raw]=next[raw];
      // A new raw quarter must never reuse an old yen conversion or growth figure.
      merged[converted]=Number.isFinite(next[converted])?next[converted]:null;
      merged[growth]=Number.isFinite(next[growth])?next[growth]:null;
    }
  }
  if(Number.isFinite(next.quarterRevenue)||Number.isFinite(next.quarterOperatingIncome)){
    const currency=next.quarterFinancialCurrency;
    merged.quarterFinancialCurrency=typeof currency==="string"&&/^[A-Z]{3}$/.test(currency)?currency:null;
    merged.quarterFxRateJPY=Number.isFinite(next.quarterFxRateJPY)&&next.quarterFxRateJPY>0?next.quarterFxRateJPY:null;
    const date=next.quarterFxDate;
    merged.quarterFxDate=typeof date==="string"&&/^\d{4}-\d{2}-\d{2}$/.test(date)?date:null;
  }
  if(typeof next.recommendationKey==="string"&&next.recommendationKey.trim())merged.recommendationKey=next.recommendationKey;
  if(Array.isArray(next.source)){
    const sources=next.source.filter(x=>typeof x==="string"&&x.trim()).slice(0,5);
    if(sources.length)merged.source=sources;
  }
  merged.unavailable=false;
  return merged;
}

async function refreshOne(s){
  if(!s.symbol)return s;
  const r=await fetchTimeout(`/api/quote?symbol=${encodeURIComponent(s.symbol)}&market=${s.market}`);
  if(!r.ok)throw new Error("quote");
  const q=await r.json();
  // A malformed successful response must not erase a previously saved valuation.
  if(!Number.isFinite(q?.priceJPY)||q.priceJPY<=0)throw new Error("invalid_quote");
  s.currentPriceJPY=q.priceJPY;
  s.dayChangePct=Number.isFinite(q.dayChangePct)?q.dayChangePct:null;
  // These independent requests can run together after the quote succeeds.
  // Failure of either must not prevent the other or erase a valid quote.
  await Promise.all([
    (async()=>{try{
      const fr=await fetchTimeout(`/api/fundamentals?symbol=${encodeURIComponent(s.symbol)}&market=${s.market}`);
      if(fr.ok){
        const data=await fr.json();
        // A malformed HTTP 200 payload must not erase previously saved metrics.
        if(data&&typeof data==="object"&&!Array.isArray(data)){
          // Yahoo may return HTTP 200 with unavailable:true and null metrics.
          // Keep last-known valid analysis instead of replacing it with an outage.
          const hasMetrics=["trailingPE","forwardPE","marketCap","profitMargin",
            "revenueGrowth","earningsGrowth","targetMeanPrice","quarterRevenue",
            "quarterOperatingIncome","quarterRevenueJPY","quarterOperatingIncomeJPY",
            "quarterRevenueGrowth","quarterOperatingIncomeGrowth","earningsSurprisePct"]
            .some(key=>Number.isFinite(data[key]));
          if(data.unavailable===true){
            if(!s.fundamentals)s.fundamentals=data;
          }else if(hasMetrics)s.fundamentals=mergeFundamentals(s.fundamentals,data);
        }
      }
    }catch(e){}})(),
    (async()=>{try{
      const nr=await fetchTimeout(`/api/news?symbol=${encodeURIComponent(s.symbol)}`);
      if(nr.ok){
        const nd=await nr.json();
        if(Array.isArray(nd?.items)){
          const items=usableNewsItems(nd.items);
          // A genuinely empty feed clears old news, but malformed nonempty
          // payloads must not erase the last usable saved articles.
          if(nd.unavailable!==true&&(nd.items.length===0||items.length>0))s.news=items;
        }
      }
    }catch(e){}})()
  ]);
  s.updatedAt=Date.now();
  return s;
}
async function refreshAll(){
  if(!stocks.length){status("保有銘柄がありません。","error");return}
  const btn=$("#refreshBtn");if(btn.dataset.loading==="1")return;
  btn.dataset.loading="1";btn.disabled=true;status("株価を更新中…");
  // Work on copies: a pending quote must not mutate holdings before persistence.
  const originalStocks=stocks,revision=portfolioRevision;
  const refreshed=originalStocks.map(s=>({...s}));
  let ok=0;
  try{
    // Bound network concurrency on iPhone: avoid one slow ticker blocking
    // every later holding without flooding the upstream quote API.
    let cursor=0;
    const worker=async()=>{
      while(cursor<refreshed.length){
        const s=refreshed[cursor++];
        if(!s.symbol)continue;
        try{await refreshOne(s);ok++}catch(e){}
      }
    };
    await Promise.all(Array.from({length:Math.min(3,refreshed.length)},()=>worker()));
    // Editing, adding or deleting holdings during network requests wins over
    // the stale refresh snapshot, including its backup rotation.
    if(revision!==portfolioRevision||stocks!==originalStocks){
      render();status("更新中に保有情報が変更されたため、古い株価の保存を中止しました。","error");return;
    }
    if(!ok){render();status("株価を取得できませんでした。もう一度お試しください。","error");return}
    stocks=refreshed;
    const saved=save({preserveBackup:true});
    if(!saved)stocks=originalStocks;
    else portfolioRevision++;
    render();
    status(!saved?"株価は取得しましたが、保有データを保存できませんでした。":`${ok}銘柄の株価を更新しました`,saved?"ok":"error");
  }finally{
    btn.disabled=false;btn.dataset.loading="0";
    setTimeout(()=>status(""),2500);
  }
}
async function searchStocks(){
  const requestId=++addSearchRequestId;
  const q=$("#name").value.trim(),market=$("#market").value,box=$("#suggestions");
  $("#symbol").value="";$("#selectedStock").hidden=true;
  if(!q){box.innerHTML="";box.hidden=true;return}
  // The add-holding search must be bounded just like global search on iPhone.
  box.innerHTML='<div class="no-result">候補を検索中…</div>';box.hidden=false;
  const isCurrent=()=>requestId===addSearchRequestId&&
    q===$("#name").value.trim()&&market===$("#market").value;
  try{
    const r=await fetchTimeout(`/api/search?q=${encodeURIComponent(q)}&market=${market}`,7000);
    if(!r.ok)throw new Error("search_unavailable");
    const data=await r.json();
    if(!isCurrent())return;
    const results=(Array.isArray(data?.results)?data.results:[])
      .filter(x=>x&&typeof x.symbol==="string"&&x.symbol.trim()&&typeof x.name==="string")
      .slice(0,10);
    box.innerHTML=results.length?results.map(x=>`<button type="button" class="suggestion" data-symbol="${escapeHtml(x.symbol)}" data-name="${escapeHtml(x.name)}"><strong>${escapeHtml(x.name)}</strong><span>${market==="JP"?"🇯🇵 日本株":"🇺🇸 米国株"}</span></button>`).join(""):
      '<div class="no-result">候補が見つかりません</div>';
    box.hidden=false;
  }catch(e){
    if(!isCurrent())return;
    box.innerHTML='<div class="no-result">検索に失敗しました。通信状態を確認して再入力してください。</div>';
    box.hidden=false;
  }
}
document.querySelectorAll(".filter").forEach(b=>b.addEventListener("click",()=>{filter=b.dataset.filter;document.querySelectorAll(".filter").forEach(x=>x.classList.remove("active"));b.classList.add("active");render()}));
$("#openAdd").addEventListener("click",()=>$("#addDialog").showModal());
function invalidatePendingAdd(){addSubmissionId++;addSubmissionPending=false}
// Changing purchase details while a quote is pending cancels the old snapshot.
["#purchasePrice","#shares","#memo"].forEach(selector=>$(selector).addEventListener("input",invalidatePendingAdd));
$("#closeAdd").addEventListener("click",()=>{invalidatePendingAdd();addSearchRequestId++;clearTimeout(searchTimer);$("#addDialog").close()});
// Native Escape, form completion and programmatic closes must also invalidate pending searches.
$("#addDialog").addEventListener("close",()=>{invalidatePendingAdd();addSearchRequestId++;clearTimeout(searchTimer);$("#suggestions").hidden=true});
$("#name").addEventListener("input",()=>{invalidatePendingAdd();addSearchRequestId++;$("#symbol").value="";$("#selectedStock").hidden=true;$("#suggestions").hidden=true;clearTimeout(searchTimer);searchTimer=setTimeout(searchStocks,350)});
$("#market").addEventListener("change",()=>{invalidatePendingAdd();addSearchRequestId++;clearTimeout(searchTimer);$("#symbol").value="";$("#selectedStock").hidden=true;$("#suggestions").hidden=true;if($("#name").value.trim())searchStocks()});
$("#suggestions").addEventListener("click",e=>{
  const b=e.target.closest(".suggestion"); if(!b)return;
  invalidatePendingAdd();addSearchRequestId++;clearTimeout(searchTimer);
  $("#name").value=b.dataset.name; $("#symbol").value=b.dataset.symbol;
  $("#selectedStock").textContent=`✓ ${b.dataset.name} を選択`; $("#selectedStock").hidden=false; $("#suggestions").hidden=true;
});
$("#addForm").addEventListener("submit",async e=>{
  e.preventDefault();
  // Ignore rapid double taps while the quote is loading.
  if(addSubmissionPending)return;
  if(!$("#symbol").value){status("銘柄名を検索し、候補から選択してください。","error");return}
  const requestId=++addSubmissionId;
  addSubmissionPending=true;
  const s={market:$("#market").value,name:$("#name").value.trim(),symbol:$("#symbol").value,purchasePriceJPY:Number($("#purchasePrice").value),shares:Number($("#shares").value),purchaseDate:"",currentPriceJPY:0,memo:$("#memo").value.trim(),updatedAt:null};
  status("現在株価を取得中…");
  try{
    let quoteFailed=false;
    try{await refreshOne(s)}catch(err){quoteFailed=true}
    // A closed/reopened dialog or changed selection must never save a stale submission.
    if(requestId!==addSubmissionId||!$("#addDialog").open)return;
    if(quoteFailed)status("銘柄は追加しましたが、現在株価を取得できませんでした。","error");
    stocks.unshift(s);
    if(!save()){stocks.shift();return}
    portfolioRevision++;
    render();e.target.reset();$("#symbol").value="";$("#selectedStock").hidden=true;$("#addDialog").close();
    if(s.currentPriceJPY)status("追加しました。現在株価も取得済みです。","ok");
    setTimeout(()=>status(""),2500);
  }finally{
    if(requestId===addSubmissionId)addSubmissionPending=false;
  }
});
$("#list").addEventListener("click",e=>{
  const edit=e.target.closest("[data-edit]");
  if(edit){const i=Number(edit.dataset.edit),s=stocks[i];$("#editIndex").value=i;$("#editStockName").textContent=displayName(s);$("#editPurchasePrice").value=s.purchasePriceJPY||"";$("#editShares").value=s.shares||"";$("#editPurchaseDate").value=s.purchaseDate||"";$("#editMemo").value=s.memo||"";$("#editDialog").showModal();return}
  const b=e.target.closest("[data-del]");if(b){if(confirm("この銘柄を削除しますか？")){const old=stocks.slice();stocks.splice(Number(b.dataset.del),1);if(!save())stocks=old;else portfolioRevision++;render()}return}
  const card=e.target.closest("[data-detail]");if(card)renderDetail(Number(card.dataset.detail));
});
$("#backHome").addEventListener("click",()=>{$("#detailView").hidden=true;const sv=$("#searchView");if(sv&&detailFromSearch){sv.hidden=false;$("#homeView").hidden=true}else{$("#homeView").hidden=false}detailFromSearch=false;window.scrollTo(0,0)});
$("#closeEdit").addEventListener("click",()=>$("#editDialog").close());
$("#editForm").addEventListener("submit",e=>{e.preventDefault();const i=Number($("#editIndex").value),s=stocks[i];if(!s)return;const old={purchasePriceJPY:s.purchasePriceJPY,shares:s.shares,purchaseDate:s.purchaseDate,memo:s.memo};s.purchasePriceJPY=Number($("#editPurchasePrice").value);s.shares=Number($("#editShares").value);s.purchaseDate=$("#editPurchaseDate").value;s.memo=$("#editMemo").value.trim();if(!save()){Object.assign(s,old);return}portfolioRevision++;render();$("#editDialog").close();status("保有情報を更新しました。","ok");setTimeout(()=>status(""),2000)});

let globalSearchTimer=null;let globalSearchRequestId=0;let globalDetailRequestId=0;
function showSearch(){const v=$("#searchView");if(!v)return;$("#homeView").hidden=true;$("#detailView").hidden=true;v.hidden=false;window.scrollTo(0,0);setTimeout(()=>$("#globalSearch")?.focus(),50)}
function closeSearch(){globalDetailRequestId++;globalSearchRequestId++;clearTimeout(globalSearchTimer);const v=$("#searchView");if(v)v.hidden=true;$("#globalSuggestions").innerHTML="";$("#globalSearch").value="";$("#detailView").hidden=true;$("#homeView").hidden=false;window.scrollTo(0,0)}
async function globalSearch(){
 const input=$("#globalSearch"),box=$("#globalSuggestions");if(!input||!box)return;
 const q=input.value.trim(),requestId=++globalSearchRequestId;
 if(!q){box.innerHTML="";return}
 // Show whichever market answers first; do not wait for the slower API.
 // Keep already displayed results in arrival order to avoid moving tap targets.
 const results=[];let settled=0,failed=0;
 const isCurrent=()=>requestId===globalSearchRequestId&&q===input.value.trim()&&!$("#searchView").hidden;
 const renderResults=()=>{
  if(!isCurrent())return;
  const seen=new Set();
  const all=results.filter(x=>x&&typeof x.symbol==="string"&&x.symbol.trim()&&typeof x.name==="string"&&!seen.has(x.symbol)&&(seen.add(x.symbol),true)).slice(0,10);
  const loading=settled<2;
  // An unavailable market is not the same as a confirmed empty result.
  const error=failed===2?"日本株・米国株の検索に失敗しました。通信状態を確認して再入力してください。":
    failed?"一部の市場を検索できませんでした。表示中の候補は取得できた市場のみです。":"";
  box.innerHTML=(all.length?all.map(x=>`<button type="button" class="suggestion global-result" data-symbol="${escapeHtml(x.symbol)}" data-name="${escapeHtml(x.name)}" data-market="${x.market}"><strong>${escapeHtml(x.name)}</strong><span>${x.market==="JP"?"🇯🇵 日本株":"🇺🇸 米国株"} · ${escapeHtml(x.symbol)}</span></button>`).join(""):"")+
   (loading?'<div class="no-result">他の市場も検索中…</div>':error?`<div class="no-result" role="status">${error}</div>`:all.length?"":'<div class="no-result">候補が見つかりません</div>');
 };
 renderResults();
 await Promise.all(["JP","US"].map(async market=>{
  try{
   const r=await fetchTimeout(`/api/search?q=${encodeURIComponent(q)}&market=${market}`,7000);
   if(!r.ok)throw new Error("search_unavailable");
   const d=await r.json();
   if(!Array.isArray(d?.results))throw new Error("invalid_search_results");
   if(isCurrent())results.push(...d.results.map(x=>({...x,market})));
  }catch{failed++}finally{settled++;renderResults()}
 }));
}
async function renderExternalDetail(temp){
 detailFromSearch=true;
 const c=autoComment(temp),f=temp.fundamentals||{};$("#detailTitle").textContent=displayName(temp);$("#detailPrice").textContent=temp.currentPriceJPY?yen(temp.currentPriceJPY):"—";
 $("#detailBody").innerHTML=`<section class="detail-section"><h3>企業指標</h3><div class="fundamentals detail-metrics"><div><span>PER</span><strong>${Number.isFinite(f.trailingPE)?f.trailingPE.toFixed(1)+"倍":"—"}</strong></div><div><span>予想PER</span><strong>${Number.isFinite(f.forwardPE)?f.forwardPE.toFixed(1)+"倍":"—"}</strong></div><div><span>売上成長</span><strong>${Number.isFinite(f.revenueGrowth)?(f.revenueGrowth*100).toFixed(1)+"%":"—"}</strong></div><div><span>利益率</span><strong>${Number.isFinite(f.profitMargin)?(f.profitMargin*100).toFixed(1)+"%":"—"}</strong></div></div></section><section class="detail-section"><h3>AI見通し</h3><div class="ai outlook"><div class="ai-head"><span class="badge">${escapeHtml(c.view)}</span><span class="badge">データ信頼度 ${c.quality}</span></div><div class="evidence">${c.evidence.map(x=>`<span>${escapeHtml(x)}</span>`).join("")}</div><div class="ai-grid"><div><b>短期</b><span>${escapeHtml(c.short)}</span></div><div><b>基本</b><span>${escapeHtml(c.base)}</span></div><div><b>強気</b><span>${escapeHtml(c.bull)}</span></div><div><b>弱気</b><span>${escapeHtml(c.bear)}</span></div></div></div></section>`;
 showAnalytics(temp);
 $("#searchView").hidden=true;$("#homeView").hidden=true;$("#detailView").hidden=false;window.scrollTo(0,0);
}
$("#openSearch")?.addEventListener("click",showSearch);
$("#searchBack")?.addEventListener("click",closeSearch);
$("#globalSearch")?.addEventListener("input",()=>{globalDetailRequestId++;globalSearchRequestId++;$("#globalSuggestions").innerHTML="";clearTimeout(globalSearchTimer);globalSearchTimer=setTimeout(globalSearch,300)});
$("#globalSuggestions")?.addEventListener("click",async e=>{
 const b=e.target.closest(".global-result");if(!b)return;
 const requestId=++globalDetailRequestId;
 const temp={market:b.dataset.market,name:b.dataset.name,symbol:b.dataset.symbol,purchasePriceJPY:0,shares:null,currentPriceJPY:0,updatedAt:null};
 try{
  await refreshOne(temp);
  // The user may have changed the query, selected another stock or left search.
  if(requestId!==globalDetailRequestId||$("#searchView").hidden)return;
  await renderExternalDetail(temp);
 }catch{
  if(requestId===globalDetailRequestId&&!$("#searchView").hidden)alert("分析データを取得できませんでした。");
 }
});

$("#restoreBackup").addEventListener("click",()=>{
  const result=restorePortfolioBackup();
  if(result.ok){render();status(`バックアップから${result.count}銘柄を復元しました。`,"ok");return}
  if(result.reason==="cancelled"||result.reason==="save_failed")return;
  status(result.reason==="missing"?"復元できるバックアップがありません。":"バックアップが破損しているため復元できません。","error");
});
$("#refreshBtn").addEventListener("click",refreshAll);

if("serviceWorker"in navigator){
  navigator.serviceWorker.register("./sw.js").then(reg=>reg.update()).catch(()=>{});
}
render();
setTimeout(()=>{if(stocks.some(s=>s.symbol))refreshAll()},500);

const PEERS={"AMAT":["LRCX","KLAC","ASML"],"NVDA":["AMD","AVGO","INTC"],"8035.T":["6857.T","6920.T","7735.T"],"7203.T":["7267.T","7201.T"],"7011.T":["7012.T","7013.T"],"7012.T":["7011.T","7013.T"],"7974.T":["6758.T","7832.T"],"2802.T":["2914.T","2801.T"],"8001.T":["8058.T","8031.T"],"QCOM":["AVGO","TXN","NVDA"]};
let analyticsRequest=0;
function formatPriceAxis(min,max){
 if(!Number.isFinite(min)||!Number.isFinite(max)||max<=min||min<0)throw RangeError("invalid_axis");
 const step=(max-min)/4;
 const prices=Array.from({length:5},(_,i)=>max-step*i);
 const compact=new Intl.NumberFormat("ja-JP",{notation:"compact",maximumSignificantDigits:6});
 const absolute=prices.map(x=>compact.format(x));
 if(new Set(absolute).size===5&&absolute.every(x=>[...x].length<=8))return {labels:absolute,caption:"円",offset:false};
 const exponent=Math.floor(Math.log10(step)),unit=10**exponent;
 if(!Number.isFinite(unit)||unit<=0)throw RangeError("invalid_axis_unit");
 const formatter=new Intl.NumberFormat("ja-JP",{maximumFractionDigits:4});
 const labels=Array.from({length:5},(_,i)=>"+"+formatter.format(Number(((4-i)*step/unit).toPrecision(7))));
 const baseline=new Intl.NumberFormat("ja-JP",{maximumSignificantDigits:15}).format(min);
 return {labels,caption:`基準 ¥${baseline}、縦軸の数字は基準からの増分（×10^${exponent}円）`,offset:true};
}
function showAnalytics(s){
 const token=++analyticsRequest;
 const container=document.createElement("section");container.className="detail-section";
 container.innerHTML='<h3>株価推移</h3><div class="period-buttons"><button data-range="1mo">1か月</button><button data-range="3mo">3か月</button><button data-range="1y">1年</button><button data-range="5y">5年</button></div><div class="history-chart muted">株価データを読み込み中…</div><h3>競合比較</h3><div class="peer-comparison muted">競合銘柄を読み込み中…</div>';
 $("#detailBody").prepend(container);
 async function history(range){
   const target=container.querySelector(".history-chart");target.textContent="読み込み中…";
   const seq=++analyticsRequest;
   try{
     const r=await fetchTimeout("/api/history?symbol="+encodeURIComponent(s.symbol)+"&market="+s.market+"&range="+range,12000);
     if(!r.ok)throw Error("history");const data=await r.json();
     if(seq!==analyticsRequest||!container.isConnected)return;
     const points=data.points||[];if(points.length<2)throw Error("empty");
     const values=points.map(x=>x.priceJPY);if(values.some(x=>!Number.isFinite(x)||x<=0))throw Error("invalid_price");
     let min=Math.min(...values),max=Math.max(...values);if(max===min){const pad=Math.max(max*.02,.01);min=Math.max(0,max-pad);max+=pad;}const spread=max-min;
     const axis=formatPriceAxis(min,max);
     const chartLeft=106,chartRight=340,chartTop=12,chartBottom=172;
     const coords=points.map((p,i)=>(chartLeft+(i/(points.length-1))*(chartRight-chartLeft)).toFixed(2)+","+(chartBottom-((p.priceJPY-min)/spread)*(chartBottom-chartTop)).toFixed(2)).join(" ");
     const ticks=Array.from({length:5},(_,i)=>{const y=chartTop+(chartBottom-chartTop)*i/4;return '<line x1="'+chartLeft+'" y1="'+y+'" x2="'+chartRight+'" y2="'+y+'" stroke="#929bb3" stroke-opacity=".22" stroke-dasharray="3 4"/><text x="'+(chartLeft-7)+'" y="'+(y+4)+'" text-anchor="end" fill="#b8c0d6" font-size="11">'+escapeHtml(axis.labels[i])+'</text>'}).join("");
     target.innerHTML='<svg viewBox="0 0 358 190" role="img" aria-label="株価推移。縦軸は円、横軸は日付"><text x="5" y="11" fill="#b8c0d6" font-size="10">円</text>'+ticks+'<polyline points="'+coords+'" fill="none" stroke="#7c8cff" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round"/></svg><div class="chart-labels"><span>'+escapeHtml(points[0].date)+'</span><span>'+escapeHtml(points[Math.floor((points.length-1)/2)].date)+'</span><span>'+escapeHtml(points[points.length-1].date)+'</span></div><p class="muted">'+escapeHtml(axis.caption)+'</p>';
   }catch{if(seq===analyticsRequest)target.textContent="株価推移を取得できませんでした。"}
 }
 container.querySelectorAll("[data-range]").forEach(b=>b.addEventListener("click",()=>history(b.dataset.range)));
 history("1mo");
 const peers=PEERS[s.symbol]||[];
 const target=container.querySelector(".peer-comparison");
 if(!peers.length){target.textContent="この銘柄の比較候補はまだ登録されていません。";return}
 Promise.all(peers.map(async symbol=>{
   try{const market=symbol.endsWith(".T")?"JP":"US";const r=await fetchTimeout("/api/quote?symbol="+encodeURIComponent(symbol)+"&market="+market,10000);if(!r.ok)throw Error();return {symbol,...await r.json()}}catch{return {symbol}}
 })).then(rows=>{
   if(!container.isConnected)return;
   target.innerHTML='<p class="muted">参考比較（株価・前日比）。株価の絶対値は企業間の割安度を示しません。</p>'+rows.map(x=>'<div class="peer-row"><strong>'+escapeHtml(x.symbol)+'</strong><span>'+(Number.isFinite(x.priceJPY)?yen(x.priceJPY):"取得不可")+'</span><span>'+(Number.isFinite(x.dayChangePct)?x.dayChangePct.toFixed(2)+"%":"—")+'</span></div>').join("");
 });
}


/* Do private portfolio sync: one-way, opt-in, no changes to local holdings. */
const DO_DEVICE_KEY="stock-watch-do-device-v1";
const DO_SYNC_STATE="stock-watch-do-sync-v1";
let doSyncTimer=null,doSyncBusy=false,doSyncQueued=false;
function doState(){
  try{return JSON.parse(localStorage.getItem(DO_SYNC_STATE)||"null")||{}}catch{return {}}
}
function doSetState(state){
  try{localStorage.setItem(DO_SYNC_STATE,JSON.stringify(state));return true}catch{return false}
}
function doStatus(message){
  const el=$("#doSyncStatus");if(el)el.textContent=message;
}
function doRenderState(){
  const enabled=doState().enabled===true;
  const form=$("#doSyncForm"),actions=$("#doSyncActions");
  if(form)form.hidden=enabled;
  if(actions)actions.hidden=!enabled;
  if(enabled){
    const at=doState().updatedAt;
    doStatus(at?"自動同期中・最終保有データ更新 "+new Date(at).toLocaleString("ja-JP"):"自動同期を準備中");
  }else doStatus("未連携（保有データはこの端末に保存）");
}
function doSnapshot(){
  // Do not export a partial recovery, an uninitialized device or stale tab.
  const raw=localStorage.getItem(KEY);
  if(raw===null||raw!==lastKnownPrimary)throw Error("local_unverified");
  const parsed=JSON.parse(raw);
  if(!validStoredPortfolio(parsed))throw Error("local_unverified");
  const n=x=>typeof x==="number"&&Number.isFinite(x)&&x>0?x:null;
  return parsed.map(migrate).map(s=>{
    if(typeof s.symbol!=="string"||!s.symbol.trim()||!["JP","US"].includes(s.market))throw Error("invalid_holding");
    return {symbol:s.symbol,market:s.market,name:String(s.name||s.symbol).slice(0,100),shares:n(s.shares),purchasePriceJPY:n(s.purchasePriceJPY)};
  });
}
async function doDigest(holdings){
  const digest=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify(holdings)));
  return Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,"0")).join("");
}
async function doRequest(body){
  const r=await fetch("/api/portfolio-sync",{method:"POST",headers:{"Content-Type":"application/json"},credentials:"same-origin",cache:"no-store",body:JSON.stringify(body)});
  const data=await r.json().catch(()=>({}));
  if(!r.ok)throw Object.assign(Error(data.error||"sync_failed"),{row:data.row,field:data.field});
  return data;
}
function doError(error){
  if(error.message==="invalid_holdings"&&Number.isInteger(error.row)){
    const fields={symbol:"銘柄コード",market:"市場",name:"銘柄名",shares:"保有株数",purchasePriceJPY:"購入単価",record:"保有情報"};
    const field=fields[error.field]||"保有情報";
    return `保有一覧の${error.row}番目の${field}を同期できませんでした。端末のデータは保持されています。`;
  }
  const messages={unauthorized:"連携コードを確認してください。",another_device:"別端末が連携中です。連携済み端末で解除してください。",pair_required:"認証が切れました。連携コードを再入力してください。",initial_empty:"保有銘柄がある端末から連携してください。",local_unverified:"端末の保有データを確認できません。再読み込みまたはバックアップ復元後にお試しください。",invalid_holding:"銘柄コードが確認できない保有銘柄があります。同期は中止しました。",invalid_holdings:"一部の保有情報が同期形式に合いません。端末の記録は保持されています。"};
  return messages[error.message]||"同期に失敗しました。端末のデータは保持されています。通信回復後に再試行します。";
}
function queueDoPortfolioSync(){
  // In an unpaired browser no portfolio is ever sent anywhere.
  if(!doState().enabled)return;
  doSyncQueued=true;
  clearTimeout(doSyncTimer);
  doSyncTimer=setTimeout(()=>syncDoPortfolio(),500);
}
async function syncDoPortfolio(force=false){
  if(!doState().enabled)return;
  if(doSyncBusy){doSyncQueued=true;return}
  doSyncBusy=true;doSyncQueued=false;
  try{
    const holdings=doSnapshot(),digest=await doDigest(holdings);
    if(!force&&digest===doState().digest)return;
    doStatus("保有データを同期中…");
    const data=await doRequest({action:"update",holdings});
    doSetState({enabled:true,digest,updatedAt:data.updatedAt});
    doRenderState();
  }catch(error){
    if(error.message==="pair_required"){doSetState({enabled:false});doRenderState()}
    doStatus(doError(error));
  }finally{
    doSyncBusy=false;
    if(doSyncQueued&&doState().enabled)queueDoPortfolioSync();
  }
}
$("#doSyncForm")?.addEventListener("submit",async event=>{
  event.preventDefault();if(doSyncBusy)return;
  const button=$("#doSyncConnect"),input=$("#doSyncCode");
  doSyncBusy=true;button.disabled=true;
  try{
    const holdings=doSnapshot();
    if(!holdings.length)throw Error("initial_empty");
    let device=localStorage.getItem(DO_DEVICE_KEY);
    if(!device){device=crypto.randomUUID();localStorage.setItem(DO_DEVICE_KEY,device)}
    // Verify that this browser can record the pairing before uploading.
    if(!doSetState({enabled:false}))throw Error("local_unverified");
    doStatus("安全なクラウドに接続中…");
    const data=await doRequest({action:"pair",device,code:input.value.trim(),holdings});
    doSetState({enabled:true,digest:await doDigest(holdings),updatedAt:data.updatedAt});
    input.value="";
    doRenderState();
  }catch(error){doStatus(doError(error))}
  finally{button.disabled=false;doSyncBusy=false;if(doState().enabled)queueDoPortfolioSync()}
});
$("#doSyncNow")?.addEventListener("click",()=>syncDoPortfolio(true));
$("#doSyncDisconnect")?.addEventListener("click",async()=>{
  if(doSyncBusy||!confirm("Doとの連携を解除し、クラウド上の保有データを削除しますか？この端末内の保有データは残ります。"))return;
  doSyncBusy=true;
  try{
    await doRequest({action:"disconnect"});
    doSetState({enabled:false});doSyncQueued=false;
    clearTimeout(doSyncTimer);doRenderState();
  }catch(error){doStatus(doError(error))}
  finally{doSyncBusy=false}
});
if($("#doSyncStatus")){
  doRenderState();
  if(doState().enabled)queueDoPortfolioSync();
  window.addEventListener?.("online",()=>queueDoPortfolioSync());
}
