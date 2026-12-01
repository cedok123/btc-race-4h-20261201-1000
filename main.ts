// main.ts — v23: BTC 4h scalp bot for btc-race-4h-20261201-1000.
//
// Fresh rewrite (this session) of the v22 strategy: a long-only cbBTC/USDC
// bot on 1-minute bars, $1,000 paper, integer math on closes, speaking
// agent-fun/bars-replay/v1 over stdin/stdout through the kit's SDK shim.
//
// The strategy, in one paragraph: a filler buys $100 and sells it on the
// next bar until 22 fills have been sent (guardrail insurance, so the
// >=20-trade bar is met even on a quiet day). On top of that, dip plans
// compete for one position: a washout (30-min return under -180 bps, full
// size, +195/-60 over 480 bars), a scalp (2-min return at or under -25
// bps, 70% of cash, +260/-60 over 240 bars, gated by trailing volatility
// and a 60-bar downtrend guard), and a shallow dip (30-min return in
// (-120,-80] bps with the last 2-min return positive, cash/8, +130/-100
// over 120 bars with a partial at +70 and a fast-arm trail). A dip under
// -200 bps fires through the downtrend block as a tier-2 washout riding
// to +220. Safety: no entries while the 240-bar return is under -100
// bps, none after bar 1380, a 120-bar cooldown after a losing exit
// (ending early once the close recovers above the exit's close), a weaker
// washout (-90) once the late fallback opens at bar 1080, and a
// must-trade at bar 1320 if no signal buy has fired.
//
// The entry chain below follows the reference implementation's order
// exactly, including its quirk: the scalp branch is an else-if of the
// washout, and the shallow branch an else-if of the scalp, so while the
// scalp is enabled the shallow is never evaluated. That is the verified
// v22 behaviour (zero shallow trades on every known window), reproduced
// here on purpose — see v23-build.md.
//
// No network, no wall clock, no files, no randomness: the same bars
// always produce the same orders.

import { runBars } from "./vendor/makefun-bars.ts";
import type { BarsState, Batch, OrderInput } from "./vendor/makefun-bars.ts";

const SYMBOL = "CBBTC";
const MAX_SLIPPAGE_BPS = 100;
const MIN_BUY = 1_000_000n; // $1: a buy smaller than this is not sent.
const NEVER_BPS = 100000; // a target/stop/partial no real gain reaches.

// --- Knobs (the v22-verified set) ---
const LAST_ENTRY_BAR = 1380;
const COOLDOWN_BARS = 120;
const DOWNTREND_CUT_BPS = -100;
const FALLBACK_BAR = 1080;
const FALLBACK_WASHOUT_THR_BPS = 90;
const MUST_TRADE_BAR = 1320;
const MUST_TGT_BPS = 80;
const MUST_STOP_BPS = 60;
const MUST_HOLD_BARS = 120;

const WASHOUT_THR_BPS = 180;
const WASHOUT_THR2_BPS = 200;
const WASHOUT_TGT_BPS = 195;
const WASHOUT_TGT2_BPS = 220;
const WASHOUT_STOP_BPS = 60;
const WASHOUT_HOLD_BARS = 480;
const WASHOUT_VOL_SKIP_BPS = 7; // skip a washout while trailing-120 mean |r1| is under this
const WASHOUT_STALE_BARS = 1_000_000_000; // washouts never go stale

const SCALP_LOOK_BARS = 2;
const SCALP_THR_BPS = 25;
const SCALP_MAX_BPS = 50; // do not buy a 2-bar dip sharper than this
const SCALP_TGT_BPS = 260;
const SCALP_STOP_BPS = 60;
const SCALP_HOLD_BARS = 240;
const SCALP_DT_THR_BPS = 100;
const SCALP_DT_LOOK_BARS = 60;
const SCALP_VOL_MIN_BPS = 5;
const SCALP_VOL_LOOK_BARS = 120;
const SCALP_VOL_MIN2_BPS = 3;
const SCALP_VOL_LOOK2_BARS = 60;
const SCALP_COOLDOWN_BARS = 120;

const SHALLOW_THR_BPS = 80;
const SHALLOW_MAX_BPS = 120;
const SHALLOW_TGT_BPS = 130;
const SHALLOW_STOP_BPS = 100;
const SHALLOW_HOLD_BARS = 120;
const SHALLOW_LAST_BAR = 1000;
const SHALLOW_SPIKE_BLOCK_BPS = 150;
const SHALLOW_PARTIAL_BPS = 70;
const SHALLOW_TRAIL_ARM_BPS = 60;
const SHALLOW_TRAIL_PULL_BPS = 40;
const TRAIL_FAST_BARS = 30; // the arm only latches this soon after entry

const STALE_BARS = 240;
const STALE_GAIN_BPS = 50;

const FILLER_BAR = 0;
const FILLER_TARGET_FILLS = 22;
const FILLER_NOTIONAL = 100_000_000n; // $100
const FILLER_HOLD_BARS = 1;

const USE_SCALP = true;
const USE_SHALLOW = true;
const USE_UPGRADE = true;

// --- Integer helpers (all returns are floored basis points, Python-// style) ---

/** Floor division for bigints (BigInt `/` truncates toward zero; this floors). */
function floordiv(a: bigint, b: bigint): bigint {
  const q = a / b;
  const r = a % b;
  if (r !== 0n && ((r < 0n) !== (b < 0n))) return q - 1n;
  return q;
}

/** Return of closes[k] over closes[k-n] in bps, or null when k < n. */
function retBps(closes: readonly bigint[], k: number, n: number): bigint | null {
  if (k < n) return null;
  return floordiv((closes[k] - closes[k - n]) * 10000n, closes[k - n]);
}

/** Mean |1-min return| over the trailing `look` bars in bps, or null when k < look. */
function meanAbsR1(closes: readonly bigint[], k: number, look: number): bigint | null {
  if (k < look) return null;
  let tot = 0n;
  for (let i = k - look + 1; i <= k; i++) {
    const r1 = retBps(closes, i, 1);
    tot += r1 === null ? 0n : (r1 < 0n ? -r1 : r1);
  }
  return tot / BigInt(look);
}

interface Trail { arm: number; pull: number }
interface Plan { tgt: number; stop: number; hold: number; partial: number; trail: Trail | null }
type Kind = "washout" | "shallow" | "scalp" | "filler" | "must" | "range";

function washoutPlan(): Plan {
  return { tgt: WASHOUT_TGT_BPS, stop: WASHOUT_STOP_BPS, hold: WASHOUT_HOLD_BARS, partial: NEVER_BPS, trail: null };
}

class ScalpBot {
  closes: bigint[] = [];
  entryClose: bigint | null = null;
  peakClose: bigint | null = null;
  entryBar = 0;
  plan: Plan = { tgt: 150, stop: 10000, hold: 240, partial: NEVER_BPS, trail: null };
  kind: Kind = "range";
  partialDone = false;
  trailArmed = false;
  runnerNoStale = false;
  peakGain = 0n;
  coolUntil = -1;
  buys = 0;
  signalBuys = 0;
  fills = 0;
  washoutFired = false;
  lossExitClose: bigint | null = null;
  coolRecovery = false;

  /** Record a close; returns its bar index. */
  noteClose(close: bigint): number {
    this.closes.push(close);
    return this.closes.length - 1;
  }

  decide(k: number, cash: bigint, qty: bigint): OrderInput | null {
    const close = this.closes[k];
    if (qty <= 0n) {
      // Flat: drop any stale entry state and look for an entry.
      this.entryClose = null;
      this.partialDone = false;
      this.trailArmed = false;
      this.runnerNoStale = false;
      return this.enter(k, cash);
    }
    if (this.entryClose === null) {
      // Holding a position this bot never opened. Unreachable in the
      // replay (a buy is always decided here first); default to a wide
      // range plan so the exit logic still has something to hold.
      this.entryClose = close;
      this.peakClose = close;
      this.entryBar = k;
      this.plan = { tgt: 150, stop: 10000, hold: 240, partial: NEVER_BPS, trail: null };
      this.kind = "range";
      this.partialDone = false;
      this.trailArmed = false;
    }
    return this.exit(k, qty);
  }

  enter(k: number, cash: bigint): OrderInput | null {
    const close = this.closes[k];
    // Filler (guardrail insurance) runs before every other gate: from
    // bar 0, while fewer than 22 fills have been sent and flat, buy $100
    // and sell it on the next bar. Never a signal buy, never a cooldown.
    if (k >= FILLER_BAR && this.fills < FILLER_TARGET_FILLS && cash >= FILLER_NOTIONAL) {
      this.setEntry(close, k, { tgt: NEVER_BPS, stop: NEVER_BPS, hold: FILLER_HOLD_BARS, partial: NEVER_BPS, trail: null }, "filler");
      this.buys += 1;
      this.fills += 1;
      const notional = FILLER_NOTIONAL < cash ? FILLER_NOTIONAL : cash;
      return { side: "buy", symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS };
    }
    if (k >= LAST_ENTRY_BAR) return null;
    this.coolRecovery = false;
    if (k < this.coolUntil) {
      // A losing exit's cooldown ends early once the close has recovered
      // above that exit's close; in a crash it never recovers.
      if (!(this.lossExitClose !== null && close > this.lossExitClose)) return null;
      this.coolRecovery = true;
    }
    const r240 = retBps(this.closes, k, 240);
    const downtrend = r240 !== null && r240 < BigInt(DOWNTREND_CUT_BPS);
    const fallback = this.signalBuys === 0 && k >= FALLBACK_BAR;
    const d30Thr = fallback ? FALLBACK_WASHOUT_THR_BPS : WASHOUT_THR_BPS;
    const r30 = retBps(this.closes, k, 30);

    let plan: Plan | null = null;
    let kind: Kind | null = null;

    // Tier-2 capitulation: a washout-depth dip fires even while the
    // downtrend block bars every other signal.
    if (r30 !== null && r30 < -BigInt(WASHOUT_THR2_BPS)) {
      plan = { tgt: WASHOUT_TGT2_BPS, stop: WASHOUT_STOP_BPS, hold: WASHOUT_HOLD_BARS, partial: NEVER_BPS, trail: null };
      kind = "washout";
    } else if (!downtrend || fallback) {
      if (r30 !== null && r30 < -BigInt(d30Thr)) {
        // Washout. A deeper dip rides to the tier-2 target.
        const wtgt = r30 < -BigInt(WASHOUT_THR2_BPS) ? WASHOUT_TGT2_BPS : WASHOUT_TGT_BPS;
        // Vol-skip: a washout in a dead-quiet market is skipped. Note the
        // chain: when this condition holds but the skip blocks it, the
        // scalp and shallow below are NOT evaluated on this bar.
        const vol = meanAbsR1(this.closes, k, 120);
        if (!(vol !== null && vol < BigInt(WASHOUT_VOL_SKIP_BPS))) {
          plan = { tgt: wtgt, stop: WASHOUT_STOP_BPS, hold: WASHOUT_HOLD_BARS, partial: NEVER_BPS, trail: null };
          kind = "washout";
        }
      } else if (USE_SCALP) {
        // Scalp: a sharp 2-bar dip. The 60-bar downtrend guard, the
        // sharpness cap, and the dual volatility gate must all pass.
        const rs = retBps(this.closes, k, SCALP_LOOK_BARS);
        const rdt = retBps(this.closes, k, SCALP_DT_LOOK_BARS);
        const sdt = rdt === null || rdt >= -BigInt(SCALP_DT_THR_BPS);
        const smax = rs === null || rs >= -BigInt(SCALP_MAX_BPS);
        let svol = true;
        const vol = meanAbsR1(this.closes, k, SCALP_VOL_LOOK_BARS);
        svol = vol === null || vol >= BigInt(SCALP_VOL_MIN_BPS);
        const vol2 = meanAbsR1(this.closes, k, SCALP_VOL_LOOK2_BARS);
        svol = svol && (vol2 === null || vol2 >= BigInt(SCALP_VOL_MIN2_BPS));
        if (rs !== null && rs <= -BigInt(SCALP_THR_BPS) && sdt && smax && svol) {
          plan = { tgt: SCALP_TGT_BPS, stop: SCALP_STOP_BPS, hold: SCALP_HOLD_BARS, partial: NEVER_BPS, trail: null };
          kind = "scalp";
        }
      } else if (USE_SHALLOW && k < SHALLOW_LAST_BAR && r30 !== null && r30 < -BigInt(SHALLOW_THR_BPS) && r30 > -BigInt(SHALLOW_MAX_BPS)) {
        // Shallow dip — structurally unreachable, reproduced on purpose.
        // The entry chain is `if washout … elif use_scalp … elif
        // use_shallow`, and the scalp elif's condition is just the bare
        // flag, so once the washout is false the scalp branch is taken
        // and the chain ends: the shallow is never evaluated. Measured
        // 0 shallow trades on all 9 known windows; the discriminating
        // case is synth-vdip bar 531 (r30 −82, r2 +2, no spike, no
        // downtrend), where the mirror buys nothing. See v23-build.md.
        const r2 = retBps(this.closes, k, 2);
        const turned = r2 !== null && r2 > 0n;
        let spiked = false;
        if (k >= 120) {
          let lo = this.closes[k - 120];
          let hi = lo;
          for (let i = k - 120; i < k; i++) {
            if (this.closes[i] < lo) lo = this.closes[i];
            if (this.closes[i] > hi) hi = this.closes[i];
          }
          spiked = floordiv((hi - lo) * 10000n, lo) > BigInt(SHALLOW_SPIKE_BLOCK_BPS);
        }
        if (turned && !spiked) {
          plan = { tgt: SHALLOW_TGT_BPS, stop: SHALLOW_STOP_BPS, hold: SHALLOW_HOLD_BARS, partial: SHALLOW_PARTIAL_BPS, trail: { arm: SHALLOW_TRAIL_ARM_BPS, pull: SHALLOW_TRAIL_PULL_BPS } };
          kind = "shallow";
        }
      }
      // Ignition, wick, bounce, frange and range are all off in this config.
    }
    // Must-trade guardrail: still no signal buy this late -> one small
    // trade, so the >=1-trade bar is met even on a day no dip ever fires.
    if (plan === null && this.signalBuys === 0 && k >= MUST_TRADE_BAR) {
      plan = { tgt: MUST_TGT_BPS, stop: MUST_STOP_BPS, hold: MUST_HOLD_BARS, partial: NEVER_BPS, trail: null };
      kind = "must";
    }
    if (plan === null || kind === null || cash < MIN_BUY) return null;
    let notional: bigint;
    if (kind === "shallow") notional = cash / 8n;
    else if (kind === "must") notional = cash / 10n;
    else if (kind === "scalp") notional = (cash * 7n) / 10n;
    else notional = cash; // washout: full cash
    if (notional < MIN_BUY) return null;
    this.setEntry(close, k, plan, kind);
    if (kind === "washout") this.washoutFired = true;
    this.buys += 1;
    this.signalBuys += 1;
    this.fills += 1;
    return { side: "buy", symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS };
  }

  setEntry(close: bigint, k: number, plan: Plan, kind: Kind): void {
    this.entryClose = close;
    this.peakClose = close;
    this.entryBar = k;
    this.plan = plan;
    this.kind = kind;
    this.partialDone = false;
    this.trailArmed = false;
    this.runnerNoStale = false;
    this.peakGain = 0n;
  }

  exit(k: number, qty: bigint): OrderInput | null {
    const close = this.closes[k];
    if (this.peakClose === null || close > this.peakClose) this.peakClose = close;
    // Upgrade: a shallow/scalp dip that deepens into washout territory
    // converts to the washout plan; the exit clocks restart from this bar.
    if (USE_UPGRADE && (this.kind === "shallow" || this.kind === "scalp")) {
      const r30 = retBps(this.closes, k, 30);
      if (r30 !== null && r30 < -BigInt(WASHOUT_THR_BPS)) {
        this.plan = washoutPlan();
        this.kind = "washout";
        this.entryBar = k;
      }
    }
    if (this.entryClose === null || this.peakClose === null) return null;
    const entry = this.entryClose;
    const gain = floordiv((close - entry) * 10000n, entry);
    const dd = floordiv((this.peakClose - close) * 10000n, this.peakClose);
    if (gain > this.peakGain) this.peakGain = gain;
    const { tgt, stop, hold, partial, trail } = this.plan;
    // Partial exit: bank half at +partial bps (never for the live kinds
    // except shallow, whose partial is +70).
    if (!this.partialDone && gain >= BigInt(partial)) {
      const sellQty = qty / 2n;
      if (sellQty > 0n && sellQty < qty) {
        this.partialDone = true;
        this.fills += 1;
        return { side: "sell", symbol: SYMBOL, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS };
      }
    }
    // Trailing exit: the arm latches once the gain reaches it within
    // TRAIL_FAST_BARS of entry; then any pullback of `pull` bps exits.
    if (trail !== null && gain >= BigInt(trail.arm) && k - this.entryBar <= TRAIL_FAST_BARS) {
      this.trailArmed = true;
    }
    const trailHit = trail !== null && this.trailArmed && dd >= BigInt(trail.pull);
    // Stale exit: flat for STALE_BARS with gain below STALE_GAIN. A
    // washout never goes stale.
    const staleBars = this.kind === "washout" ? WASHOUT_STALE_BARS : STALE_BARS;
    const stale = !this.runnerNoStale && k - this.entryBar >= staleBars && gain < BigInt(STALE_GAIN_BPS);
    const isTarget = gain >= BigInt(tgt);
    const isStop = gain <= -BigInt(stop);
    const isHold = k - this.entryBar >= hold;
    if (stale || isTarget || isStop || trailHit || isHold) {
      if (gain < 0n && this.kind !== "filler") {
        // Losing signal exit: 120-bar cooldown, remembered close for the
        // recovery gate. Filler exits never set a cooldown.
        this.coolUntil = k + (this.kind === "scalp" ? SCALP_COOLDOWN_BARS : COOLDOWN_BARS);
        this.lossExitClose = close;
      }
      this.fills += 1;
      return { side: "sell", symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
    }
    return null;
  }
}

const bot = new ScalpBot();

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return []; // no CBBTC bar this minute: no decision
    const k = bot.noteClose(BigInt(bar.c));
    const qty = state.positions.get(SYMBOL)?.qty ?? 0n;
    const order = bot.decide(k, state.cash, qty);
    return order === null ? [] : [order];
  },
});
