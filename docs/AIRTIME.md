# Airtime Runbook — real Nigerian top-ups via VTpass

This is the one exit that buys a real product: **MTN · Glo · Airtel · 9mobile**
airtime, delivered to a Nigerian SIM in the same request. It runs on **VTpass**,
the local VTU aggregator resellers actually use — not a foreign wrapper.

The quote, the rail, and the money rule are all real. What changes between
sandbox and live is only the wallet behind VTpass and the base URL.

## How the money works (the part that matters)

Every rail exit used to charge only the **0.05 USDG x402 toll** and pay the
recipient from the operator's float. For a mock that is fine; for real airtime
it would mean buying ₦1,678 of credit while collecting 5¢ — a gift on every send.

So a real airtime transfer collects the **principal + toll in one x402 transfer**:

```
quote $2 airtime  →  recipient gets ₦1,678.05
x402 price        =  2.00 USDG principal + 0.05 USDG toll  =  2.05 USDG
```

One signature, one on-chain transfer. The API verifies it on-chain, calls
VTpass, and:

| VTpass says | Transfer | Money |
|---|---|---|
| `delivered` | **PAID** (same request) | kept |
| `pending` | `PAYOUT_SUBMITTED` → requery | kept until confirmed |
| code ≠ `000` / terminal `failed` | **PAYOUT_FAILED** | **refunded** to the payer |
| timeout / 5xx / unreadable | stays `PAYOUT_SUBMITTED` | **not** refunded — requery first |

An ambiguous outcome is never refunded and never marked paid: it is requeried
with the `request_id` that was persisted **before** the call. That is the whole
safety story.

## Configure

```bash
# sandbox (free, default balance) — prove it before spending anything
VTPASS_API_KEY=...
VTPASS_SECRET_KEY=...
VTPASS_BASE_URL=https://sandbox.vtpass.com/api   # default if omitted

# live — flip ONE line once the NGN wallet is funded
VTPASS_BASE_URL=https://vtpass.com/api
```

Optional: `VTPASS_DEFAULT_SERVICE_ID=mtn` lets VTpass's network-agnostic sandbox
number (`08011111111`) work even though its prefix maps to no real network.
Live numbers are mapped from their prefix and never guessed — an unknown prefix
returns `409 unknown_network`.

With `VTPASS_*` unset, an NGN airtime payout refuses `503` (fail-closed) and the
transfer stays `QUEUED`. Nothing is ever topped up from float.

## Gotchas we actually hit (in order)

These are the real errors from the first live sandbox run, with the fixes.
Copy them into any integration — they are not obvious from the API docs alone.

| VTpass says | Why | Fix |
|---|---|---|
| `401` `087 INVALID CREDENTIALS` | The **public key** (`PK_…`) was in the `api-key` slot | `POST` auth needs the **static API key** (a plain value, no `PK_`/`SK_` prefix) as `api-key`, and `secret-key` = `SK_…`. The public key is for `GET` requests only |
| `087 INVALID CREDENTIALS` (both environments) | "API Authentication Type" was not set for API-key auth | On the profile's **API Keys** tab set it to **all** or **API keys** (not *basic*) |
| `028 PRODUCT IS NOT WHITELISTED ON YOUR ACCOUNT` | VTpass disables **all** products by default | Profile → **Product Settings** → tick MTN / Glo / Airtel / 9mobile → Submit |
| `085 IMPROPER REQUEST ID: DOES NOT CONTAIN DATE` | `request_id` must start with **today's date** in `YYYYMMDD` (Africa/Lagos) | `vtpassRequestId()` already does this — don't hand-roll the id |
| `016 TRANSACTION FAILED` | **Sandbox behaviour, not our bug.** The sandbox delivers only to its documented test number; every other MSISDN is *deliberately* simulated as a failed transaction | Sandbox: send to `08011111111` to see `delivered`. Any other number exercises the refusal → refund path. Real numbers only work against `https://vtpass.com/api` |

### Sandbox number scenarios (verified 2026-12-14)

| Number | VTpass sandbox says | What PesaRoute does |
|---|---|---|
| `+2348011111111` | `000` `TRANSACTION SUCCESSFUL` → `delivered` | transfer → **PAID** with a `transactionId` |
| any other `+234…` (e.g. `+2348022222222`, `+2349160857961`) | `016 TRANSACTION FAILED` | **fail-closed + full refund**, never PAID |
| `201000000000` (the docs' *pending* number) | pending | **blocked on purpose** — not a Nigerian MSISDN, so `buyAirtime()` rejects it before any network call (`Invalid msisdn`) |
| `300000000000` / `400000000000` / `500000000000` (timeout / no response / unexpected) | as named | same — never sent, same reason |

So the `pending → requery → PAID` path cannot be produced end-to-end on
sandbox with a number our rail will accept. It is proven instead by the mock
rail in `api/src/vtpass-rail.test.ts` and by a real `POST /requery` against
sandbox (a delivered request re-reads as `delivered` with the same
`transactionId`).

Also worth knowing:

- **Secret key is shown once.** "click to generate your public and secret key" only
  reveals `PK_` / `SK_` a single time; regenerate if you lose `SK_`.
- **Sandbox and live are separate accounts** with separate keys — sandbox keys do
  not work against `vtpass.com` and vice versa (verified: both returned `087`
  for one wrong key pair).
- **Sandbox has a default wallet balance**, debited exactly like live, so a
  top-up over that balance returns `018 LOW WALLET BALANCE`. Keep the sandbox
  run small — ₦50 to ₦2,000 both worked for us.

## Sandbox proof (free)

1. Create a free VTpass **sandbox** account at `https://sandbox.vtpass.com/register`
   (separate from the live `vtpass.com` signup).
2. On its profile: **API Keys** tab → auth type **all / API keys** → copy the
   **static API key** (not `PK_`) + the `SK_` secret.
3. **Product Settings** tab → tick **MTN · Glo · Airtel · 9mobile** → Submit.
4. Put the three sandbox vars in `.env`, restart the API.
5. Send airtime to **`08011111111`** — the only number the sandbox delivers
   to. Any other number returns `016 TRANSACTION FAILED`, which is the
   sandbox's simulated-failure case: it still proves the refusal → refund path.
6. Watch: 402 asks `principal + toll` → pay → `POST /payout` → `PAID` with a
   VTpass `transactionId`. On a refusal the prepaid principal + toll come back
   on-chain and the transfer closes as `PAYOUT_FAILED` (payouts only start from
   `QUEUED`, so the UI offers **start a new transfer**, never a retry).

**Proven:** `POST /pay` → `code 000` `TRANSACTION SUCCESSFUL` (₦50 direct, then
₦1,678 through the product flow), and `POST /requery` → `delivered` with the
same `transactionId`. See `docs/AIRTIME.md` history and the suite in
`api/src/vtpass-rail.test.ts`.

## Live proof (one small top-up)

Airtime is billed in whole naira, **minimum ₦50**. A `$2` send quotes ₦1,678, so
the cheapest real run is a small amount — **₦500** is plenty and proves delivery.

1. Create a **live** VTpass account and fund its **NGN wallet** (Nigerian bank
   transfer). VTpass pays a commission on top-ups, so a ₦500 purchase debits
   roughly ₦480–₦485.
2. Set the live `VTPASS_*` keys + `VTPASS_BASE_URL=https://vtpass.com/api`.
3. Quote a send to your own SIM, e.g. `+234803…` for a small amount and confirm
   the recipient leg reads ₦500.
4. Pay the 402 (principal + toll), call `/payout`, and check the SIM balance.
   The tape flips to **PAID** only when VTpass returns `delivered`.

Nothing here needs the mainnet escrow: airtime is an x402-paid rail exit, not an
escrowed wallet exit. It can be proven on the testnet chain the demo already
uses, with real naira moving behind VTpass.

## Endpoints

| Route | What it does |
|---|---|
| `POST /v1/transfers` | NGN airtime → 402 for **principal + toll** (`prepaidPrincipalUsdg` in the 402) |
| `POST /v1/transfers/:id/payout` | calls VTpass `/pay`; 200 delivered · 202 pending · 502 refused+refund |
| `POST /v1/transfers/:id/airtime/requery` | calls VTpass `/requery`; only `delivered` flips to PAID |

## Real vs modelled

| Piece | Status |
|---|---|
| Quote, FX (`USDG_TO_NGN=1650`), min ₦50 | **Real** product logic |
| x402 principal + toll collection + on-chain verify | **Real** |
| VTpass `/pay` and `/requery` | **Real rail** (sandbox now, live after NGN funding) |
| Network → carrier mapping | **Real** (prefix table, no guessing) |
| Refund on definitive failure | **Real** (treasury signs USDG back to payer) |
| Kenyan airtime (KES) | **Mock** AirtimeLine — separate rail, unchanged |

## Tests

- `api/src/vtpass.test.ts` — adapter: prefix mapping, request id, delivered /
  pending / refusals, secret never leaks (16).
- `api/src/vtpass-rail.test.ts` — full HTTP against a mock VTpass: 402 =
  principal + toll, delivered → PAID, pending → requery → PAID, refusal →
  PAYOUT_FAILED, unconfigured → 503 (8).
- `api/src/mocks/vtpass.ts` — the mock rail (`…1111111` delivered,
  `…2222222` pending-then-delivered, else failed).
