# Judging Strategy — Arbitrum Open House São Paulo Buildathon

Source: HackQuest listing + official Terms & Conditions (Nov 19, 2026).
**All decisions are final and cannot be appealed** — so win on the rubric, not on appeal.

---

## The rubric (two versions — satisfy both)

### HackQuest page
1. Smart contract quality — best practices, logical structure, minimal vulnerabilities
2. Product-market fit — clear potential to attract and retain users
3. Innovation and creativity — original approaches that push boundaries
4. Real problem solving — genuine market needs
- **Extra consideration: projects integrating Paxos' USDG**

### Terms & Conditions (6.1.2 — what judges actually score)
- Innovation
- Technical implementation
- **Use of Arbitrum technology**
- Potential impact
- Presentation quality
- **Novelty bonus** for novel projects

## Hard requirements (disqualification otherwise)

- [ ] Deployed on an Arbitrum chain: **Arbitrum Sepolia, Arbitrum One, or custom Orbit Chain**
      (Robinhood Chain counts — it's an Orbit chain)
- [ ] Original work, OR existing work with **more than trivial development** during Feb 8–28
- [ ] Functional and demonstrable at submission time
- [ ] Submitted before **Feb 28, 2027, 11:59 PM BRT** — late = no entry
- [ ] Include required documentation + access info
- [ ] Comply with Code of Conduct

## Reserved slots (strategy!)

Each track with 3 prizes:
- **≥1 prize reserved for a Robinhood Chain project**
- **≥1 prize reserved for an Arbitrum project**

→ Building on **both** keeps us eligible for either reservation. 2 of 3 slots per track
are effectively pre-designated; being on only one chain risks being squeezed out.

---

## How the money actually pays out (T&Cs §6.2)

All prizes require **signing a grant agreement with the Foundation** — no agreement = forfeit.

| Tranche | % | Conditions |
|---|---|---|
| Upfront | 50% | Win + grant agreement + **build exclusively on an Arbitrum chain** |
| Deferred | 50% | ① mainnet launch on an Arbitrum chain ② mutually agreed KPIs ③ **future investment rights for the Foundation** |

Exceptions & notes:
- **"Best Promising Products" track is exempt** from the 50/50 milestone split (read literally) — cheaper to pay out
- Prizes paid in **USDG on Arbitrum One** to the registration wallet
- AML/compliance checks before payout
- Team prizes are split among members
- Winners are responsible for taxes
- Prizes non-transferable, no cash exchange

### Pools
| Track | 1st | 2nd | 3rd |
|---|---|---|---|
| Overall | 30,000 | 15,000 | 10,000 |
| Promising Products | 7,000 | 5,000 | 3,000 |
| Milestone grants | up to **30,000** total — case-by-case, Foundation's sole discretion, not guaranteed |

**Total buildathon: 100,000 USDG** (was 115k in USDC — lowered Dec 2, 2026)

### The bigger prize
Top 3 → in-person **Founder House, São Paulo** (3 days with Arbitrum technical team) →
access to the **$235K Founder House pool** (40k/30k/20k champions + 70k grants).
Program total: **$335K.**

---

## Scorecard — where PesaRoute earns points

| Criterion | Evidence we must ship |
|---|---|
| Smart contract quality | Small single-purpose escrow, NatSpec, OpenZeppelin guards, full forge test suite, verified explorers |
| Product-market fit | $50B+ African remittance market, 7–10% fee pain, API-first network story |
| Innovation & creativity | Autonomous agent + x402 machine-payable API + route selection |
| Real problem solving | NG→KE corridor families actually use |
| Use of Arbitrum technology | Settlement on Robinhood Chain (Orbit) + Arbitrum liquidity leg, USDG |
| **USDG bonus** ✅ | Settle *in* USDG — woven through, not bolted on |
| Presentation quality | Rehearsed 60s demo, clean UI, architecture slide |
| Novelty bonus | Agent + x402 combo — few teams will do this |

## Kill criteria (things that lose)

1. Live demo breaks on stage → rehearse 10×, record it
2. "40 seconds" claim can't be explained → have the pre-funded-liquidity answer ready
3. Contracts look AI-generated → NatSpec, tests, no kitchen-sink code
4. Scope creep → see BUILD_PLAN "Scope lock"

---

## Gap analysis (Dec 11, 2026) — scorecard vs what actually ships

### Scorecard

| Criterion | Status | Gap → action |
|---|---|---|
| Smart contract quality | ✅ 32 forge tests, NatSpec, OZ guards, CONTRACT_AUDIT doc, deployed on both chains | ✅ **source-verified on Robinhood explorer Dec 11** (both contracts, permissionless); Arbiscan still needs a free Etherscan API key (user) |
| Product-market fit | ✅ market story, API-first, all four exits | ✅ cited: World Bank data (SSA inflows) + RPW Q3 2025 (8.46% to SSA) — in README |
| Innovation & creativity | ✅ agent + x402 + routing + on-chain receipts + reverse corridor | none |
| Real problem solving | ✅ NG→KE (and KE→NG) families actually use it | none |
| Use of Arbitrum technology | ✅ Robinhood (Orbit) + Arbitrum Sepolia, full round-trip on both | none — **both reserved slots eligible** |
| USDG bonus | ✅ settlement asset *and* x402 payment currency *and* fee unit | none |
| Presentation quality | ✅ product UI, run-of-show (DEMO.md, incl. Beat 3d), **8-slide deck at `GET /deck`** (browser-verified Dec 11, print-to-PDF) | ❌ stage rehearsal + film (user-gated) — the only presentation gap left |
| Novelty bonus | ✅ agent + x402 combo, corridor-agnostic proof | none |

### Hard requirements (disqualification otherwise)

- [x] Deployed on an Arbitrum chain — Robinhood (Orbit) **and** Arbitrum Sepolia
- [x] Original work — first commit predates the window, all ours
- [x] Functional and demonstrable — 367 tests + live browser e2e
- [ ] **Activity during Feb 8–28, 2027** — we qualify as *original* work regardless,
      but ship at least one visible commit inside the window so nobody can
      question it (schedule: README/deck polish + a small feature)
- [ ] Submitted before Feb 28, 2027 11:59 PM BRT — calendar reminder
- [ ] Documentation + access info — README/docs ✅ + deck (`GET /deck`) ✅; add the demo video link +
      run instructions to the submission form when it opens
- [x] Code of Conduct

### Kill criteria

1. Demo breaks → run-of-show ready (DEMO.md), rehearsal + recording still owed (user)
2. "40 seconds" → pre-funded-liquidity answer already in README
3. Contracts look AI-generated → NatSpec + CONTRACT_AUDIT + 32 tests + source-verified on the Robinhood explorer (both contracts, Dec 11)
4. Scope creep → BUILD_PLAN scope lock held; reverse corridor shipped additively

### Open gaps, ranked by payoff

1. **Pitch deck (8 slides)** — ✅ shipped `GET /deck`, browser-verified Dec 11.
2. **Arbiscan source verification** — Robinhood side done Dec 11; the free Etherscan API key is the only blocker (user).
3. **In-window commit** — plan one small ship during Feb 8–28.
4. **Demo film + rehearsal** — your call, run-of-show is ready.
5. ~~Market citation link~~ — ✅ done Dec 11 (World Bank data + RPW in README).
