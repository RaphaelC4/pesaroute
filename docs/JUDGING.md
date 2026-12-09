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
