// Issuer-verified JP listings and US-listed shares/ADS used for offline search fallback.
const JA_NAMES={"285A.T":"キオクシアホールディングス","ASML":"ASML","LRCX":"ラムリサーチ","KLAC":"KLA","MU":"マイクロン・テクノロジー","TSM":"TSMC","NVDA":"エヌビディア","AMAT":"アプライド マテリアルズ","AAPL":"アップル","MSFT":"マイクロソフト","GOOGL":"アルファベット","AMZN":"アマゾン","META":"メタ・プラットフォームズ","TSLA":"テスラ","AVGO":"ブロードコム","QCOM":"クアルコム","8035.T":"東京エレクトロン","7974.T":"任天堂","2802.T":"味の素","8001.T":"伊藤忠商事","7011.T":"三菱重工業","7012.T":"川崎重工業","7701.T":"島津製作所","5332.T":"TOTO","7203.T":"トヨタ自動車","6758.T":"ソニーグループ","6501.T":"日立製作所","6702.T":"富士通","6502.T":"東芝"};
const ALIASES={"キオクシア":"285A.T","Kioxia":"285A.T","Kioxia Holdings":"285A.T","エーエスエムエル":"ASML","Lam Research":"LRCX","ケーエルエー":"KLAC","Micron":"MU","マイクロン":"MU","台湾積体電路製造":"TSM","トヨタ":"7203.T","ソニー":"6758.T","東京エレクトロン":"8035.T","東エレ":"8035.T","任天堂":"7974.T","味の素":"2802.T","伊藤忠":"8001.T","三菱重工":"7011.T","川崎重工":"7012.T","島津":"7701.T","toto":"5332.T","日立":"6501.T","富士通":"6702.T","エヌビディア":"NVDA","アプライドマテリアルズ":"AMAT","クアルコム":"QCOM"};
function normalize(s){return String(s).normalize("NFKC").toLowerCase().replace(/[\s・　]/g,"")}
export default async function handler(req, res) {
  const q = String(req.query.q || "").trim();
  const market = String(req.query.market || "JP");
  if (market !== "JP" && market !== "US") return res.status(400).json({error:"invalid_market",results:[]});
  const alias=Object.entries(ALIASES).find(([name])=>normalize(q)===normalize(name));
  const normalized=normalize(q);
  const knownSymbol=alias?.[1] || Object.keys(JA_NAMES).find(s=>normalize(s)===normalized || normalize(JA_NAMES[s])===normalized || (s.endsWith(".T")&&normalize(s.slice(0,-2))===normalized));
  const lookup=knownSymbol||q;
  const matchesMarket=s=>market==="JP"?s.endsWith(".T"):market==="US"?!s.includes("."):false;

  if (!q) {
    return res.status(200).json({ results: [] });
  }

  try {
    const url =
      `https://query1.finance.yahoo.com/v1/finance/search` +
      `?q=${encodeURIComponent(lookup)}` +
      `&quotesCount=12&newsCount=0`;

    const r = await fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0"
      }
    });

    if (!r.ok) {
      throw new Error("upstream");
    }

    const data = await r.json();
    // Malformed upstream payloads are failures, not genuine zero-result searches.
    // Never offer a malformed ticker for saving in the user's portfolio.
    if (!Array.isArray(data?.quotes)) throw new Error("invalid_search_response");
    const validSymbol = (symbol) => typeof symbol === "string" &&
      /^[A-Z0-9.^=-]{1,20}$/.test(symbol) &&
      (market === "JP" ? /^[A-Z0-9]{4,5}\.T$/.test(symbol) : !symbol.includes("."));
    const seen = new Set();
    let results = data.quotes.filter(
      (x) => x && typeof x === "object" &&
        x.quoteType === "EQUITY" && validSymbol(x.symbol) &&
        !seen.has(x.symbol) && Boolean(seen.add(x.symbol))
    );

    if(knownSymbol&&matchesMarket(knownSymbol)&&!results.some(x=>x.symbol===knownSymbol))results.unshift({symbol:knownSymbol,quoteType:"EQUITY"});
    results = results.slice(0, 8).map((x) => ({
      symbol: x.symbol,
      name: JA_NAMES[x.symbol] ||
        (typeof x.longname === "string" && x.longname.trim()) ||
        (typeof x.shortname === "string" && x.shortname.trim()) || x.symbol
    }));

    res.setHeader(
      "Cache-Control",
      "s-maxage=300, stale-while-revalidate=600"
    );

    return res.status(200).json({ results });

  } catch (e) {
    if(knownSymbol&&matchesMarket(knownSymbol)){
      res.setHeader("Cache-Control","no-store");
      return res.status(200).json({results:[{symbol:knownSymbol,name:JA_NAMES[knownSymbol]||knownSymbol}],degraded:true});
    }
    return res.status(502).json({
      error: "search_failed",
      results: []
    });
  }
}
