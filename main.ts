// BTC Ledger v7 — regime-conditional trend bot for agent-fun/btc-ledger/v1.
//
// Design in one paragraph: mirror the harness accounting exactly (orders
// fill at the next candle's open, 0.3% fee, equity marked at latest
// closes), classify the three-asset basket into four regimes from its
// drift since the window start plus 48/96-step momentum, and trade the
// 96-step leader on pullbacks (mild/down) or strength (up). Two leaders
// trending together split into a basket position; a fresh late-window
// leader gets one late shot. Positions bank part of their profit, ride
// behind regime trails that narrow as unrealised profit grows, and exit
// on trail, hard stop, 48-step momentum break, or rotation. v7 adds
// five structural levers on top of the v6 skeleton (endgame de-risk +
// profit ratchet): a mild-regime giveback exit, a fail circuit that
// blocks new entries while equity sits below 1.01 after a failed trade,
// a second profit bank at +8%, a basket-leg late lock that only locks
// gains when basket momentum has actually broken, and a later stage-3
// scale-up trigger for up-regime entries. A calm-asset guarantee trade
// late in the window guarantees at least one filled trade.
//
// Money is BigInt pBTC throughout; prices enter as BigInt and are kept
// as doubles (price / 1e12) for signal maths, matching the research
// harness bit for bit.

import { createInterface } from "node:readline";

const P = 1000000000000n;
const STEP_MS = 900000;
const ASSETS = ["ETH", "SOL", "RAY"];

type Action = { action: string; pct?: number };
const HOLD: Action = { action: "hold" };

function val(q: bigint, p: bigint): bigint {
  return (q * p) / P;
}
function fee(x: bigint): bigint {
  return (x * 9970n) / 10000n;
}
function mom(xs: number[], n: number): number | null {
  return xs.length > n ? xs[xs.length - 1] / xs[xs.length - 1 - n] - 1.0 : null;
}
function vol(xs: number[], n: number): number | null {
  if (xs.length <= n) return null;
  const rets: number[] = [];
  for (let i = xs.length - n; i < xs.length; i++) rets.push(Math.log(xs[i] / xs[i - 1]));
  let m = 0;
  for (const r of rets) m += r;
  m = m / n;
  let s = 0;
  for (const r of rets) s += (r - m) ** 2;
  return Math.sqrt(s / n);
}
function maxSlice(xs: number[], fromEnd: number): number {
  // max of xs[-fromEnd:-1] (the `fromEnd - 1` closes before the last)
  let m = -Infinity;
  for (let i = xs.length - fromEnd; i < xs.length - 1; i++) if (xs[i] > m) m = xs[i];
  return m;
}

class Bot {
  btc = P;
  qty = new Map<string, bigint>();
  latest = new Map<string, bigint>();
  pending = new Map<string, { side: string; amount: bigint; dt: number }>();
  closes = new Map<string, number[]>();
  step = -1;
  curT: number | null = null;
  trades = 0;
  entryPx = new Map<string, number>();
  peakPx = new Map<string, number>();
  stage = new Map<string, number>();
  eqPeak = 1.0;
  exitPeak = new Map<string, number>();
  fails = 0;
  entries = 0;
  lockedUntil = -1;
  coolUntil = -1;
  guaranteeDone = false;
  guaranteeSellStep: number | null = null;
  guaranteeAsset: string | null = null;
  banked = new Map<string, boolean>();
  banked2 = new Map<string, boolean>();
  wasHeld = new Map<string, boolean>();
  basketSecond: string | null = null;
  basketPs = false;
  entryB96 = new Map<string, number | null>();
  entryStep = new Map<string, number>();
  entryRegime = new Map<string, string>();
  entryKind = new Map<string, string>();
  lsEntry = new Map<string, number>();
  assetBanUntil = new Map<string, number>();
  lastExitUnreal = new Map<string, number>();
  eqHist: number[] = [];

  equity(): bigint {
    let e = this.btc;
    for (const [a, q] of this.qty) {
      if (q > 0n && this.latest.has(a)) e += val(q, this.latest.get(a)!);
    }
    return e;
  }

  resolve(asset: string, t: number, o: bigint): void {
    const p = this.pending.get(asset);
    if (!p) return;
    this.pending.delete(asset);
    if (t !== p.dt + STEP_MS) return;
    if (p.side === "buy") {
      const q = (fee(p.amount) * P) / o;
      if (q === 0n) return;
      const old = this.qty.get(asset) ?? 0n;
      this.btc -= p.amount;
      this.qty.set(asset, old + q);
      this.trades += 1;
      const px = Number(o) / 1e12;
      if (old > 0n && this.entryPx.has(asset)) {
        const oldN = Number(old);
        const qN = Number(q);
        this.entryPx.set(asset, (this.entryPx.get(asset)! * oldN + px * qN) / (oldN + qN));
      } else {
        this.entryPx.set(asset, px);
        this.peakPx.set(asset, px);
      }
    } else {
      const left = (this.qty.get(asset) ?? 0n) - p.amount;
      this.qty.set(asset, left);
      this.btc += fee(val(p.amount, o));
      this.trades += 1;
      if (left <= 0n) {
        this.qty.set(asset, 0n);
        this.entryPx.delete(asset);
        this.peakPx.delete(asset);
      }
    }
  }

  buy(asset: string, t: number, pct: number, E: bigint): Action {
    if (E > 0n) {
      const cap = Math.max(0, Math.trunc((100 * Number(this.btc)) / Number(E)) - 1);
      pct = Math.min(pct, cap);
    }
    if (pct < 20) return HOLD;
    const spend = (E * BigInt(pct)) / 100n;
    let waiting = 0n;
    for (const p of this.pending.values()) if (p.side === "buy") waiting += p.amount;
    if (spend <= 0n || spend > this.btc - waiting) return HOLD;
    this.pending.set(asset, { side: "buy", amount: spend, dt: t });
    return { action: "buy", pct };
  }

  sellPct(asset: string, t: number, pct: number): Action {
    const E = this.equity();
    const want = (E * BigInt(pct)) / 100n;
    let q = (want * P) / this.latest.get(asset)!;
    const held = this.qty.get(asset) ?? 0n;
    if (q >= held) q = held;
    if (q <= 0n) return HOLD;
    this.pending.set(asset, { side: "sell", amount: q, dt: t });
    return { action: "sell", pct };
  }

  sellAll(asset: string, t: number): Action {
    if (this.peakPx.has(asset)) this.exitPeak.set(asset, this.peakPx.get(asset)!);
    if ((this.qty.get(asset) ?? 0n) > 0n && this.entryPx.has(asset)) {
      const xs = this.closes.get(asset)!;
      const u = xs[xs.length - 1] / this.entryPx.get(asset)! - 1.0;
      if (u <= -0.02) this.assetBanUntil.set(asset, this.step + 999);
    }
    if ((this.qty.get(asset) ?? 0n) <= 0n) return HOLD;
    return this.sellPct(asset, t, 100);
  }

  begin(asset: string, t: number, o: bigint, c: bigint): number[] {
    if (t !== this.curT) {
      this.curT = t;
      this.step += 1;
    }
    this.resolve(asset, t, o);
    this.latest.set(asset, c);
    let xs = this.closes.get(asset);
    if (!xs) {
      xs = [];
      this.closes.set(asset, xs);
    }
    xs.push(Number(c) / 1e12);
    if ((this.qty.get(asset) ?? 0n) > 0n && xs[xs.length - 1] > (this.peakPx.get(asset) ?? 0)) {
      this.peakPx.set(asset, xs[xs.length - 1]);
    }
    return xs;
  }

  basketMom(n: number): number | null {
    const vals: number[] = [];
    for (const v of this.closes.values()) {
      const m = mom(v, n);
      if (m !== null) vals.push(m);
    }
    if (vals.length !== 3) return null;
    let s = 0;
    for (const v of vals) s += v;
    return s / vals.length;
  }

  bstart(): number {
    const vals: number[] = [];
    for (const xs of this.closes.values()) {
      if (xs.length >= 2) vals.push(xs[xs.length - 1] / xs[0] - 1);
    }
    if (!vals.length) return 0.0;
    let s = 0;
    for (const v of vals) s += v;
    return s / vals.length;
  }

  regime(basket = false): string {
    const bstart = this.bstart();
    const b48 = this.basketMom(48);
    const b96 = this.basketMom(96);
    const upBs = basket ? 0.03 : 0.02;
    if (bstart >= upBs && (b48 ?? 0) >= 0.01) return "up";
    if (bstart <= -0.015 || (b96 ?? 0) <= -0.01 || (b48 ?? 0) <= -0.02) return "down";
    return bstart >= 0.01 ? "mild_pos" : "mild_neg";
  }

  decide(asset: string, t: number, o: bigint, c: bigint): Action {
    const xs = this.begin(asset, t, o, c);
    const held = (this.qty.get(asset) ?? 0n) > 0n;
    if (held && !this.wasHeld.get(asset)) {
      this.entries += 1;
      this.entryStep.set(asset, this.step);
    }
    this.wasHeld.set(asset, held);
    const E = this.equity();
    const eq = Number(E) / 1e12;
    if (eq > this.eqPeak) this.eqPeak = eq;
    while (this.eqHist.length <= this.step) this.eqHist.push(eq);
    this.eqHist[this.step] = eq;

    if (this.guaranteeSellStep !== null && held && this.step >= this.guaranteeSellStep) {
      this.guaranteeSellStep = null;
      return this.sellAll(asset, t);
    }

    if (this.step >= this.lockedUntil && this.eqPeak > 1.05 && eq < this.eqPeak * (1 - 0.01)) {
      this.lockedUntil = this.step + 20;
      this.eqPeak = eq;
      if (held) return this.sellAll(asset, t);
    }
    if (held && this.step < this.lockedUntil) return this.sellAll(asset, t);

    const m96 = mom(xs, 96);
    const m48 = mom(xs, 48);
    const m32 = mom(xs, 32);
    const m16 = mom(xs, 16);
    const rank48 = new Map<string, number>();
    const rank96 = new Map<string, number>();
    for (const [a2, v2] of this.closes) {
      const mm48 = mom(v2, 48);
      if (mm48 !== null) rank48.set(a2, mm48);
      const mm96 = mom(v2, 96);
      if (mm96 !== null) rank96.set(a2, mm96);
    }
    const topOf = (rank: Map<string, number>): string | null => {
      let best: string | null = null;
      let bestV = -Infinity;
      for (const [a2, v] of rank) {
        if (v > bestV) {
          bestV = v;
          best = a2;
        }
      }
      return best;
    };
    const top48 = topOf(rank48);
    const top96 = topOf(rank96);
    const b96 = this.basketMom(96);

    if (held) return this.manageHeld(asset, t, xs, E, eq, m48, m32, m16, rank48, top48);

    // Guarantee trade: from step 255, buy 20% of the calmest asset once
    // so the entry always has at least one filled trade.
    if (this.trades === 0 && !this.guaranteeDone && this.step >= 255) {
      let calmest = "ETH";
      let calmV = Infinity;
      for (const a2 of ASSETS) {
        const s = vol(this.closes.get(a2) ?? [], 16) ?? 9.9;
        if (s < calmV) {
          calmV = s;
          calmest = a2;
        }
      }
      this.guaranteeAsset = calmest;
      if (asset === this.guaranteeAsset) {
        this.guaranteeDone = true;
        this.guaranteeSellStep = this.step + 1;
        this.stage.set(asset, 2);
        this.banked.set(asset, true);
        return this.buy(asset, t, 20, E);
      }
    }

    if (this.step < this.coolUntil || this.step < this.lockedUntil) return HOLD;
    if (this.step < (this.assetBanUntil.get(asset) ?? -1)) return HOLD;

    if (this.basketSecond === asset && (this.qty.get(asset) ?? 0n) === 0n && !this.pending.has(asset)) {
      this.basketSecond = null;
      this.entryB96.set(asset, b96);
      this.entryKind.set(asset, "basket");
      this.entryRegime.set(asset, this.regime(true));
      if (this.basketPs) {
        this.stage.set(asset, 1);
        return this.buy(asset, t, 30, E);
      }
      this.stage.set(asset, 2);
      return this.buy(asset, t, 35, E);
    }

    for (const q of this.qty.values()) if (q > 0n) return HOLD;
    if (this.step >= 278) return HOLD;
    // Fail circuit: after a failed trade, no new entries while equity
    // is still below 1.01 — second entries after a fail were the
    // catastrophic windows in the v6 diagnosis.
    if (this.fails >= 1 && eq < 1.01) return HOLD;
    if (m16 !== null && m16 < -0.002) return HOLD;

    let gateMult = this.step >= 260 ? 1.3 : 1.0;
    gateMult *= Math.min(3.0, 1.0 + 0.6 * this.fails);
    const exceptional = m96 !== null && m96 >= 0.08;
    if (this.entries >= 3 && !exceptional) return HOLD;

    const regime = this.regime();
    const gate96 = { down: 0.045, mild_pos: 0.035, mild_neg: 0.045, up: 0.04 }[regime]!;
    const spread = { down: 0.03, mild_pos: 0.02, mild_neg: 0.03, up: 0.025 }[regime]!;

    // Tier B: established 96-step leader, regime-scaled z gate.
    if (m96 !== null && asset === top96 && m96 >= gate96 * gateMult) {
      let ok = true;
      if (b96 === null || m96 - b96 < spread) ok = false;
      if (ok) {
        const zreq = { down: 2.2, mild_pos: 0.85, mild_neg: 1.8, up: 1.2 }[regime]! * gateMult;
        const sigma = vol(xs, 96);
        if (sigma === null || sigma <= 0) ok = false;
        else ok = m96 / (sigma * Math.sqrt(96)) >= zreq;
      }
      if (ok && xs.length > 48 && xs[xs.length - 1] < maxSlice(xs, 49)) {
        if (xs[xs.length - 1] < (1 - 0.01) * maxSlice(xs, 49)) ok = false;
        else if (m16 !== null && m16 > 0.002) ok = false;
      }
      if (ok && m16 !== null && m16 > -0.002 && regime !== "up") ok = false;
      if (ok && this.exitPeak.has(asset) && xs[xs.length - 1] < this.exitPeak.get(asset)! && m96 < 0.05) ok = false;
      if (ok && rank96.size === 3) {
        const others = [...rank96.entries()].filter(([a2]) => a2 !== asset).map(([, v]) => v).sort((x, y) => y - x);
        if (m96 - others[0] < 0.03) ok = false;
      }
      if (ok) {
        this.entryB96.set(asset, b96);
        this.entryKind.set(asset, "tierb");
        this.entryRegime.set(asset, regime);
        if (regime === "down" || regime === "mild_neg") {
          this.stage.set(asset, 1);
          return this.buy(asset, t, 55, E);
        }
        this.stage.set(asset, 2);
        return this.buy(asset, t, regime === "up" ? 92 : 88, E);
      }
    }

    // Late shot: a fresh late trend after step 240 while flat.
    const lsRegimeOk = ["up", "mild_pos", "mild_neg"].includes(regime) && this.bstart() >= -0.002;
    if (
      lsRegimeOk &&
      this.step >= 240 &&
      asset === top48 &&
      m48 !== null &&
      eq >= 0.995 &&
      m48 >= 0.035 &&
      xs.length > 32 &&
      xs[xs.length - 1] >= maxSlice(xs, 33)
    ) {
      const sig48 = vol(xs, 48);
      let lsOk = sig48 !== null && sig48 > 0 && m48 / (sig48 * Math.sqrt(48)) >= 1.0;
      if (lsOk) lsOk = m16 !== null && m16 >= 0.0;
      if (lsOk && !(this.exitPeak.has(asset) && xs[xs.length - 1] < this.exitPeak.get(asset)!)) {
        this.entryB96.set(asset, b96);
        this.entryKind.set(asset, "tierb");
        this.entryRegime.set(asset, regime);
        this.lsEntry.set(asset, this.step);
        this.stage.set(asset, 2);
        return this.buy(asset, t, 88, E);
      }
    }

    // Basket tier: two leaders trending together split the position.
    const regimeB = this.regime(true);
    const b2m96 = { down: 0.045, mild_pos: 0.035, mild_neg: 0.045, up: 0.04 }[regimeB]!;
    const b2second = { down: 0.04, mild_pos: 0.035, mild_neg: 0.04, up: 0.035 }[regimeB]!;
    const b48v = this.basketMom(48);
    if (b48v === null || b48v < 0.005) return HOLD;
    if (m96 !== null && asset === top96 && m96 >= b2m96 * gateMult) {
      const others = [...rank96.entries()].filter(([a2, v]) => a2 !== asset && v >= b2second).map(([a2]) => a2);
      if (others.length && xs.length > 48 && xs[xs.length - 1] >= maxSlice(xs, 49)) {
        const zreq = { down: 2.2, mild_pos: 0.85, mild_neg: 1.8, up: 1.2 }[regimeB]! * gateMult;
        const sigma = vol(xs, 96);
        if (sigma === null || sigma <= 0) return HOLD;
        if (m96 / (sigma * Math.sqrt(96)) < zreq) return HOLD;
        this.entryB96.set(asset, b96);
        this.entryKind.set(asset, "basket1");
        let second = others[0];
        for (const a2 of others) if (rank96.get(a2)! > rank96.get(second)!) second = a2;
        this.basketSecond = second;
        this.entryRegime.set(asset, regimeB);
        this.basketPs = regimeB === "down" || regimeB === "mild_neg";
        if (this.basketPs) {
          this.stage.set(asset, 1);
          return this.buy(asset, t, 40, E);
        }
        this.stage.set(asset, 2);
        return this.buy(asset, t, 55, E);
      }
      return HOLD;
    }
    return HOLD;
  }

  manageHeld(
    asset: string,
    t: number,
    xs: number[],
    E: bigint,
    eq: number,
    m48: number | null,
    m32: number | null,
    m16: number | null,
    rank48: Map<string, number>,
    top48: string | null,
  ): Action {
    const last = xs[xs.length - 1];
    const unreal = this.entryPx.has(asset) ? last / this.entryPx.get(asset)! - 1.0 : 0.0;
    const peak = this.peakPx.get(asset) ?? last;
    const stage = this.stage.get(asset) ?? 1;
    const ereg = this.entryRegime.get(asset) ?? null;
    const kind = this.entryKind.get(asset) ?? null;

    if (stage === 1) {
      if (unreal < -0.015 || (m32 !== null && m32 < -0.015)) {
        this.fails += 1;
        this.coolUntil = this.step + 6;
        return this.sellAll(asset, t);
      }
      let scaleOk = unreal >= 0.015 && xs.length > 24 && last >= maxSlice(xs, 25) && this.step < 278;
      if (scaleOk) scaleOk = m48 !== null && m48 >= 0.015;
      if (scaleOk) {
        this.stage.set(asset, 2);
        return this.buy(asset, t, 40, E);
      }
      return HOLD;
    }

    // Late lock: bank the whole window once equity reaches 1.04 after
    // step 240 — except basket legs, which only lock when basket
    // 48-step momentum has actually broken below zero.
    if (this.step >= 240 && eq >= 1.04) {
      const isBasket = kind === "basket" || kind === "basket1";
      let lock = true;
      if (isBasket) {
        const b48v = this.basketMom(48);
        lock = b48v !== null && b48v < 0.0;
      }
      if (lock) {
        this.lockedUntil = 999;
        return this.sellAll(asset, t);
      }
    }

    // Late-shot take-profit in mild_neg entries (fast pop locks harder).
    if (this.lsEntry.has(asset) && ereg === "mild_neg") {
      let tp = 0.03;
      if (this.step - (this.entryStep.get(asset) ?? this.step) <= 3) tp = Math.min(tp, 0.02);
      if (unreal >= tp) {
        this.lsEntry.delete(asset);
        this.coolUntil = this.step + 6;
        this.lockedUntil = 999;
        this.banked.delete(asset);
        this.banked2.delete(asset);
        return this.sellAll(asset, t);
      }
    }

    // Profit banks: regime bank, then a second bank at +8%.
    let bankAt = { down: 0.04, mild_pos: 0.05, mild_neg: 0.04, up: 0.06 }[ereg ?? ""] ?? 0.05;
    let bankFrac = { down: 0.65, mild_pos: 0.75, mild_neg: 0.65, up: 0.85 }[ereg ?? ""] ?? 0.5;
    if (ereg === "mild_pos" && kind === "tierb") bankAt = 0.03;
    if (ereg === "up" && this.step - (this.entryStep.get(asset) ?? this.step) <= 5) bankAt = 0.03;
    const posFrac = E > 0n ? Number(val(this.qty.get(asset)!, this.latest.get(asset)!)) / Number(E) : 0;
    if (!this.banked.get(asset) && unreal >= bankAt) {
      this.banked.set(asset, true);
      const pct = Math.trunc(100 * posFrac * bankFrac);
      if (pct >= 20) return this.sellPct(asset, t, pct);
      return HOLD;
    }
    if (this.banked.get(asset) && !this.banked2.get(asset) && unreal >= 0.08) {
      this.banked2.set(asset, true);
      const pct = Math.trunc(100 * posFrac * 0.5);
      if (pct >= 20) return this.sellPct(asset, t, pct);
      return HOLD;
    }

    // Trail: regime base, shrunk by unrealised profit, capped after
    // banking, ratcheted late at high equity, capped in the endgame.
    let trail = { down: 0.08, mild_pos: 0.09, mild_neg: 0.08, up: 0.11 }[ereg ?? ""] ?? 0.09;
    if (unreal > 0.06) trail = Math.max(0.03, trail - 0.6 * (unreal - 0.06));
    if (this.banked.get(asset)) {
      trail = Math.min(trail, 0.028);
      if (eq >= 1.025 && this.step >= 240) trail = Math.min(trail, 0.012);
    }
    if (this.step >= 250) trail = Math.min(trail, 0.022);

    const hardStop = { down: 0.018, mild_pos: 0.02, mild_neg: 0.018, up: 0.025 }[ereg ?? ""] ?? 0.025;
    const momExit = ereg === "down" || ereg === "mild_neg" ? -0.01 : -0.015;
    const peakUnreal = this.entryPx.has(asset) ? peak / this.entryPx.get(asset)! - 1.0 : 0.0;

    let exitNow = false;
    let rotate = false;
    // Mild-regime giveback exit: a mild entry that peaked at +3% and
    // gave back 1.4% is done — mild windows rarely run twice.
    if ((ereg === "mild_neg" || ereg === "mild_pos") && peakUnreal >= 0.03 && unreal <= peakUnreal - 0.014) {
      exitNow = true;
    } else if (last < peak * (1 - trail)) {
      exitNow = true;
    } else if (unreal < -hardStop) {
      exitNow = true;
    } else if (m48 !== null && m48 < momExit && this.step < 272) {
      exitNow = true;
    } else if (
      top48 !== null &&
      top48 !== asset &&
      rank48.has(asset) &&
      rank48.get(top48)! > rank48.get(asset)! + 0.03 &&
      rank48.get(asset)! < 0.01 &&
      this.step < 250
    ) {
      exitNow = true;
      rotate = true;
    }

    if (exitNow) {
      this.lastExitUnreal.set(asset, unreal);
      if (unreal < 0) this.fails += 1;
      this.coolUntil = this.step + (rotate ? 2 : 6);
      if (ereg === "up" && this.banked.get(asset)) this.lockedUntil = 999;
      this.banked.delete(asset);
      this.banked2.delete(asset);
      return this.sellAll(asset, t);
    }

    // Scale-ups: stage 3 then 4 on fresh 24-step highs, guarded by
    // equity below 1.025 and stopped entirely in the endgame.
    let s3Unreal = 0.04;
    let s3Pct = 25;
    let s4Unreal: number | null = null;
    const s4Pct = 35;
    if (ereg === "mild_pos" || ereg === "up") {
      s3Unreal = 0.03;
      s3Pct = 40;
      s4Unreal = 0.05;
      if (ereg === "mild_pos") s3Unreal = 0.02;
      if (this.lsEntry.has(asset)) {
        s3Unreal = 0.015;
        s3Pct = 55;
      }
    }
    const fresh24 = xs.length > 24 && last >= maxSlice(xs, 25);
    if (stage === 2 && unreal >= s3Unreal && fresh24 && this.step < 278 && eq < 1.025 && this.step < 250) {
      this.stage.set(asset, 3);
      return this.buy(asset, t, s3Pct, E);
    }
    if (stage === 3 && s4Unreal !== null && unreal >= s4Unreal && fresh24 && this.step < 278 && eq < 1.025 && this.step < 250) {
      this.stage.set(asset, 4);
      return this.buy(asset, t, s4Pct, E);
    }
    return HOLD;
  }
}

const bot = new Bot();
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line: string) => {
  let out: Action = HOLD;
  try {
    const row = JSON.parse(line);
    out = bot.decide(String(row.asset), Number(row.t), BigInt(row.open), BigInt(row.close));
  } catch {
    out = HOLD;
  }
  process.stdout.write(JSON.stringify(out) + "\n");
});
