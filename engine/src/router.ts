/**
 * Routing engine — picks the cheapest safe path for a corridor.
 *
 * Every number in a quote carries provenance (see Quote.evidence):
 *  - gas:  read from the chain via getQuotesAsync({ rpc }) — or explicitly
 *          labelled "offline" when no RPC is configured (never implied real)
 *  - fx:   reference rate (modelled for the demo)
 *  - liquidity: venue model (pre-funded inventory)
 *
 * Swap `venues` for live aggregator/oracle calls later without touching
 * the ranking logic.
 */
import type { Corridor, PayoutMode, Quote, QuoteEvidence, RouteOption } from "./types.ts";
import { getGasPriceWei, type RpcClient } from "./chain.ts";

/** Mock reference rates: 1 USDG → KES. */
export const FX: Record<Corridor, number> = {
  NGN_KES: 129.4,
  GHS_KES: 9.8, // placeholder — Ghana ships post-buildathon
  // Reverse corridor: the SENDER's leg is KES (same KES-per-USDG
  // reference); the recipient's NGN comes from USDG_TO_NGN on every
  // NGN exit — FX is always the KES rate, never the destination rate.
  KES_NGN: 129.4,
};

/**
 * Mock reference rate: 1 USDG → NGN, for the naira off-ramp leg
 * (USDG-hub spoke #1). Modelled for the demo like the KES rate — and,
 * like it, carried in evidence.fx with an honest `source` label. Swap for
 * a live rate-provider call in getQuotesAsync when a feed is licensed;
 * the quote plumbing ({ source, asOf }) does not change.
 */
export const USDG_TO_NGN = 1650;

/**
 * M-PESA float cost — pre-funding KES liquidity so payout is instant
 * costs capital, and the sender pays for it. On-chain payout has no float
 * (gas is already priced per-route), which is why wallet mode is cheaper.
 */
export const MPESA_FLOAT_USDG = 0.05;

/**
 * Naira float cost — same capital story as the M-PESA float: pre-funded
 * NGN bank inventory so the off-ramp settles without waiting on a ramp.
 */
export const NGN_FLOAT_USDG = 0.1;

/**
 * Airtime float cost — pre-funded airtime inventory with the aggregator.
 * Cheaper than the M-PESA cash float (0.05): a top-up has no cash-out
 * leg, which is exactly the PMF story — the recipient keeps more.
 */
export const AIRTIME_FLOAT_USDG = 0.03;

/** Gas units assumed per on-chain hop (ERC-20 transfer + bridge call). */
export const GAS_PER_HOP = 150_000;
/**
 * Assumption used to convert native-token gas into USDG:
 * the native gas token ≈ $1.00. Stated openly in evidence so nobody
 * mistakes it for a live FX read.
 */
export const NATIVE_USD_ASSUMPTION = 1;

interface Venue {
  id: string;
  label: string;
  path: string[];
  /** All-in fee in USDG for a standard transfer. */
  baseFeeUsdg: number;
  /** Seconds end-to-end. */
  etaSeconds: number;
  /** Pre-funded liquidity available in USDG. */
  liquidityUsdg: number;
}

/**
 * Pre-funded liquidity venues. This is *why* we can promise ~40s:
 * no waiting on fiat ramps mid-transfer — the liquidity is already there.
 */
const VENUES: Venue[] = [
  {
    id: "rh_direct",
    label: "Robinhood Chain → M-PESA (pre-funded)",
    path: ["robinhood", "mpesa"],
    baseFeeUsdg: 1.1,
    etaSeconds: 38,
    liquidityUsdg: 250_000,
  },
  {
    id: "arb_curve",
    label: "Robinhood → Arbitrum (Curve) → M-PESA",
    path: ["robinhood", "arbitrum", "mpesa"],
    baseFeeUsdg: 0.95,
    etaSeconds: 44,
    liquidityUsdg: 180_000,
  },
  {
    id: "arb_canonical",
    label: "Robinhood → Arbitrum (canonical bridge) → M-PESA",
    path: ["robinhood", "arbitrum", "mpesa"],
    baseFeeUsdg: 1.85,
    etaSeconds: 95,
    liquidityUsdg: 500_000,
  },
];

/** Variable component of the rail fee (15 bps of the amount moved). */
const VARIABLE_FEE_PCT = 0.0015;

/** Fee scales sub-linearly with size (fixed costs amortised). */
function feeFor(venue: Venue, amountUsdg: number): number {
  return venue.baseFeeUsdg + amountUsdg * VARIABLE_FEE_PCT;
}

/**
 * Gross the sender's debit up so the recipient receives `targetUsdg` in full.
 *
 * With fees deducted from the principal, a $1 send is impossible on a rail
 * whose fixed cost is ~$0.95 (the recipient would get a negative amount).
 * Real remittance apps put the fee ON TOP instead: sender pays
 * `target + fixed + gas + variable%`, recipient gets `target`.
 *
 * Solve gross − (fixed + pct·gross + gas) = target:
 *   gross = (target + fixed + gas) / (1 − pct)
 */
function grossUpUsdg(targetUsdg: number, fixedUsdg: number, gasUsdg: number): number {
  return round4((targetUsdg + fixedUsdg + gasUsdg) / (1 - VARIABLE_FEE_PCT));
}

/** On-chain hops = every path entry except the fiat/product exits (M-PESA / Naira / airtime). */
function onChainHops(path: string[]): number {
  return path.filter((c) => c !== "mpesa" && c !== "ngn" && c !== "airtime").length;
}

/** Gas cost of a route in USDG at the given gas price (gwei). */
export function gasCostUsdg(path: string[], gasGwei: number): number {
  const wei = onChainHops(path) * GAS_PER_HOP * gasGwei * 1e9;
  return (wei / 1e18) * NATIVE_USD_ASSUMPTION;
}

interface GasInput {
  gwei: number;
  source: string;
  asOf: number;
}

const OFFLINE_GAS: GasInput = {
  gwei: 0,
  source: "offline: no chain read (set QUOTE_RPC for live gas)",
  asOf: Date.now(),
};

function build(
  corridor: Corridor,
  amountUsdg: number,
  gas: GasInput,
  payout: PayoutMode,
  /** Airtime credit currency — follows the SIM (+234 → NGN, +254 → KES). */
  airtimeCurrency: "KES" | "NGN" = "KES",
  /**
   * When true, `amountUsdg` is what the RECIPIENT must get and the sender's
   * debit is grossed up so the rail fee rides on top (fee mode "sender pays").
   * When false (default), the fee is deducted from the principal.
   */
  coverFees = false,
): Quote {
  if (amountUsdg <= 0) {
    throw new RangeError("amountUsdg must be > 0");
  }

  const rate = FX[corridor];
  const now = Date.now();
  // Exit leg: M-PESA (phone), Naira bank (naira), prepaid airtime (airtime),
  // or on-chain USDG (wallet).
  const exit =
    payout === "phone"
      ? "mpesa"
      : payout === "naira"
        ? "ngn"
        : payout === "airtime"
          ? "airtime"
          : "onchain";
  // Recipient-currency rate: the naira exit pays out NGN, not KES — the
  // corridor field stays NGN_KES (demo corridor) but the exit leg is USDG→NGN.
  // Airtime follows the SIM: +254 tops up in KES (corridor rate), +234
  // tops up in NGN (USDG→NGN) — naira is the home currency of the hub.
  // The wallet exit pays USDG on-chain, so its rate is 1: no FX, no KES.
  const isNgnExit = payout === "naira" || (payout === "airtime" && airtimeCurrency === "NGN");
  const outRate = payout === "wallet" ? 1 : isNgnExit ? USDG_TO_NGN : rate;

  const built = VENUES.map((v) => {
    const floatCost =
      payout === "phone"
        ? MPESA_FLOAT_USDG
        : payout === "naira"
          ? NGN_FLOAT_USDG
          : payout === "airtime"
            ? AIRTIME_FLOAT_USDG
            : 0;
    const path = [...v.path.slice(0, -1), exit];
    // gas is priced on the REAL path: the on-chain exit pays gas, the
    // M-PESA / Naira / airtime exits don't (off-chain — paid for via float fees)
    const gasCost = round4(gasCostUsdg(path, gas.gwei));
    // Gross-up mode: the recipient gets `amountUsdg`; the sender pays the
    // fee on top. Deduct mode: the fee comes out of `amountUsdg` as before.
    const grossUsdg = coverFees
      ? grossUpUsdg(amountUsdg, v.baseFeeUsdg + floatCost, gasCost)
      : amountUsdg;
    const chargedFee = feeFor(v, grossUsdg) + floatCost;
    const totalCostUsdg = chargedFee + gasCost;
    const netUsdg = grossUsdg - totalCostUsdg;
    return {
      netUsdg,
      route: {
        id: v.id,
        label:
          payout === "phone"
            ? v.label
            : v.label.replace(
                /M-PESA/g,
                payout === "naira"
                  ? "Naira bank payout"
                  : payout === "airtime"
                    ? airtimeCurrency === "NGN"
                      ? "Airtime top-up (NGN)"
                      : "Airtime top-up"
                    : "on-chain USDG",
              ),
        path,
        amountOutMinor: Math.floor(netUsdg * outRate * 100) / 100,
        totalCostUsdg: round4(totalCostUsdg),
        gasCostUsdg: gasCost,
        etaSeconds: v.etaSeconds,
        liquidityOk: v.liquidityUsdg >= grossUsdg,
        liquidityUsdg: v.liquidityUsdg,
        /** What leaves the sender for this route (target + fees in coverFees
         *  mode; the amount itself in deduct mode). */
        senderDebitUsdg: round4(grossUsdg),
      },
    };
  });

  const liquid = built.filter((b) => b.route.liquidityOk);
  // A route whose fee exceeds the amount would pay the recipient a
  // NEGATIVE amount — never quote it. If nothing survives, refuse with
  // the minimum that would work instead of inventing a payout.
  const viable = liquid.filter((b) => b.netUsdg > 0);

  if (viable.length === 0) {
    if (liquid.length > 0) {
      const min = Math.min(...liquid.map((b) => b.route.totalCostUsdg));
      throw new RangeError(
        `amountUsdg ${amountUsdg} is below break-even on ${corridor} for payout '${payout}': ` +
          `the cheapest route costs ${round4(min)} USDG — send more than ${round4(min)} USDG`,
      );
    }
    throw new Error(`No route has liquidity for ${amountUsdg} USDG on ${corridor}`);
  }

  const routes: RouteOption[] = viable
    .map((b) => b.route)
    .sort((a, b) => a.totalCostUsdg - b.totalCostUsdg);

  const evidence: QuoteEvidence = {
    gas: { gwei: gas.gwei, source: gas.source, asOf: gas.asOf ?? now },
    fx: {
      // NGN leads: the naira home rate rides on EVERY quote (naira is the
      // hub's dominant currency), KES stays as the corridor reference.
      usdgToNgn: USDG_TO_NGN,
      usdgToKes: rate,
      source: "reference-rate (modelled for demo)",
      asOf: now,
    },
    liquidity: { source: "venue-model (pre-funded inventory, simulated)", asOf: now },
  };

  // In coverFees mode the sender's debit is the cheapest route's grossed
  // amount; the transfer creation path charges exactly this number and the
  // normal deduct-mode maths then yields the requested recipient amount.
  const chargedUsdg = coverFees ? (routes[0]?.senderDebitUsdg ?? amountUsdg) : amountUsdg;

  return {
    corridor,
    amountInUsdg: chargedUsdg,
    ...(coverFees ? { requestedUsdg: amountUsdg, coverFees: true } : {}),
    routes,
    payout,
    evidence,
  };
}

/**
 * Offline quote — gas is explicitly labelled offline (gwei = 0), never
 * presented as a chain read. Use getQuotesAsync for live gas.
 *
 * @param opts.payout  "phone" (M-PESA exit, default), "wallet" (on-chain
 *                     exit), "naira" (USDG→NGN off-ramp, modelled rate) or
 *                     "airtime" (prepaid top-up; currency follows the SIM —
 *                     pass airtimeCurrency "NGN" for air:+234 targets).
 * @param opts.airtimeCurrency  "KES" (default) or "NGN" — only read when
 *                     payout is "airtime".
 * @param opts.coverFees  true = `amountUsdg` is the recipient's amount and
 *                     the rail fee is added on top (small sends work).
 */
export function getQuotes(
  corridor: Corridor,
  amountUsdg: number,
  opts: { payout?: PayoutMode; airtimeCurrency?: "KES" | "NGN"; coverFees?: boolean } = {},
): Quote {
  const payout: PayoutMode = normalizePayout(opts.payout);
  const airtimeCurrency = opts.airtimeCurrency === "NGN" ? "NGN" : "KES";
  return build(corridor, amountUsdg, OFFLINE_GAS, payout, airtimeCurrency, opts.coverFees === true);
}

/**
 * Quote with real gas evidence: reads eth_gasPrice from the chain and
 * folds it into each route's all-in cost. THROWS if the RPC fails —
 * callers must wrap with failClosed() so a dead chain refuses instead of
 * silently falling back to a modelled number.
 */
export async function getQuotesAsync(
  corridor: Corridor,
  amountUsdg: number,
  opts: { rpc?: RpcClient; payout?: PayoutMode; airtimeCurrency?: "KES" | "NGN"; coverFees?: boolean } = {},
): Promise<Quote> {
  let gas: GasInput = OFFLINE_GAS;
  if (opts.rpc) {
    const wei = await getGasPriceWei(opts.rpc); // throws → failClosed refuses
    gas = {
      gwei: Number(wei) / 1e9,
      source: `chain:${opts.rpc.url} (eth_gasPrice)`,
      asOf: Date.now(),
    };
  }
  const payout: PayoutMode = normalizePayout(opts.payout);
  const airtimeCurrency = opts.airtimeCurrency === "NGN" ? "NGN" : "KES";
  return build(corridor, amountUsdg, gas, payout, airtimeCurrency, opts.coverFees === true);
}

/** Cheapest viable route — what the agent picks by default. */
export function bestRoute(
  corridor: Corridor,
  amountUsdg: number,
  opts: { payout?: PayoutMode; airtimeCurrency?: "KES" | "NGN"; coverFees?: boolean } = {},
): RouteOption {
  const quote = getQuotes(corridor, amountUsdg, opts);
  return quote.routes[0];
}

/** Unknown payout modes fall back to the M-PESA exit (default), never to a guess. */
function normalizePayout(payout: PayoutMode | undefined): PayoutMode {
  return payout === "wallet" ||
    payout === "naira" ||
    payout === "airtime"
    ? payout
    : "phone";
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}
