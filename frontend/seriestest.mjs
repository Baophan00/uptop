import { fetchMarketSeries, fetchTrades, fetchCurveParams } from "./src/lib/data.ts";
const C = "0xfb15fb97a0af67d1588afe343f74c801efc929c51c839d0b1676181c6a375e84";
const p = await fetchCurveParams(C);
console.log("curve_params:", p && { vq0: p.vq0.toString(), vt0: p.vt0.toString() });
const tr = await fetchTrades(C, 50);
console.log("trades:", tr.length, tr.map(t => `${t.type} amt=${t.amount} price=${t.price} ts=${t.timestamp}`).join(" | "));
for (const tf of ["1m","5m","15m","1h","4h"]) {
  const s = await fetchMarketSeries(C, 8, tf);
  console.log(`series ${tf}:`, s.length, JSON.stringify(s.slice(0,4)));
}
