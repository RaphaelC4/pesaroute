/**
 * Routing engine — picks the cheapest safe path for a corridor.
 *
 * MVP note: liquidity and FX come from mock venues so quotes are instant and
 * deterministic on stage. Swap `venues` for live aggregator/oracle calls later
 * without touching the ranking logic.
 */
import type { Corridor, Quote, RouteOption } from "./types.ts";

/** Mock reference rates: 1 USDG → KES. */
const FX: Record<Corridor, number> = {
  NGN_KES: 129.4,
  GHS_KES: 9.8, // placeholder — Ghana ships post-buildathon
};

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

/** Fee scales sub-linearly with size (fixed costs amortised). */
function feeFor(venue: Venue, amountUsdg: number): number {
  const fixed = venue.baseFeeUsdg;
  const variablePct = 0.0015; // 15 bps
  return fixed + amountUsdg * variablePct;
}

/**
 * Return every viable route for a corridor, ranked cheapest-first.
 * Routes without liquidity for the requested size are excluded.
 */
export function getQuotes(corridor: Corridor, amountUsdg: number): Quote {
  if (amountUsdg <= 0) {
    throw new RangeError("amountUsdg must be > 0");
  }

  const rate = FX[corridor];

  const routes: RouteOption[] = VENUES.map((v) => {
    const totalCostUsdg = feeFor(v, amountUsdg);
    const netUsdg = amountUsdg - totalCostUsdg;
    return {
      id: v.id,
      label: v.label,
      path: v.path,
      amountOutMinor: Math.floor(netUsdg * rate * 100) / 100,
      totalCostUsdg: round4(totalCostUsdg),
      etaSeconds: v.etaSeconds,
      liquidityOk: v.liquidityUsdg >= amountUsdg,
      liquidityUsdg: v.liquidityUsdg,
    };
  })
    .filter((r) => r.liquidityOk)
    .sort((a, b) => a.totalCostUsdg - b.totalCostUsdg);

  if (routes.length === 0) {
    throw new Error(`No route has liquidity for ${amountUsdg} USDG on ${corridor}`);
  }

  return { corridor, amountInUsdg: amountUsdg, routes };
}

/** Cheapest viable route — what the agent picks by default. */
export function bestRoute(corridor: Corridor, amountUsdg: number): RouteOption {
  const quote = getQuotes(corridor, amountUsdg);
  return quote.routes[0];
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}
