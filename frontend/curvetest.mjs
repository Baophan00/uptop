import { replayCurve, marketCapOf, TOKEN_SCALE } from "./src/lib/curve.ts";
const vq0 = 3000000000n, vt0 = 1073000000000000n;
const events = [
  { amount: 32262851600387, isBuy: true },   // create_coin + dev buy
  { amount: 32602592407955, isBuy: true },   // buy
  { amount: 30621991128961, isBuy: true },   // buy
];
const states = replayCurve(vq0, vt0, events);
const last = states[states.length - 1];
console.log("replay final vq   =", last.vq.toString(), "(chain: 3000000000 + 293052300 = 3293052300)");
console.log("replay tokensSold =", (vt0 - last.vt).toString(), "(chain: 95487435137303)");
console.log("replay price      =", last.price.toString(), "(chain: 3)");
console.log("mcap APT          =", marketCapOf(last.price, 8).toFixed(6));
