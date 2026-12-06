# Understudy

**When your agent goes down, the show goes on.**

An AI agent published under one ENS name, with a cast of three independent processes behind it. When the one on stage
stops answering, an understudy takes over by rewriting the name's records, and every client that resolves the name
reaches it, with no config change and no load balancer.

- **Live demo:** https://www.understudy.show (pull the plug yourself)
- **Stage name:** `scribe.understudy.eth` on **Sepolia** (ENSv2)
- **Video:** https://youtu.be/CXrQTDfR4YE
  ![understudy.show: who's on stage, the takeover timeline and the Audience's verified, paid calls](docs/stage.png)
- Built for the ENS hackathon track "Best Integration of AI Agents with ENSv2".

---

## The problem

An agent is reached through a hard-coded URL. When the server behind it dies, every client fails until someone
redeploys or edits config, and the agent's identity, its price and the account that gets paid are all tied to that
one server. If the URL is hijacked, clients can't tell the difference.

## What Understudy does

The agent "Scribe" is published under the **stage name** `scribe.understudy.eth`. Scribe is an MCP server with one paid
tool, `brief(url)`, which fetches a page and returns a short structured brief. Behind the name stands a **cast**: a lead
and two understudies, each a separate process on a separate host in a different region, with its own key and its own
ENS name (`lead.`, `u1.`, `u2.scribe.understudy.eth`).

- **Clients only ever resolve the stage name.** They read `agent-endpoint[mcp]` (ENSIP-26) on every call.
- **The understudies watch whoever is on stage.** After three failed health probes, the first in line writes the new
  endpoint and a new term to the name in one transaction. Clients follow on their next call.
- **The cast can only touch those records.** Enhanced Access Control (EAC) gives each cast key `ROLE_SET_TEXT` on exactly three
  keys. They can never change where the money goes, the agent's role, its resolver or its ownership.
- **Money follows the name, not the server.** Clients pay by name: ENSIP-31 `payment-preference` → `addr(coinType)`
  → x402. Whoever is performing, the payee is the same treasury.
- **Trust follows the name, not the server.** Every answer is signed by a short-lived hot wallet that the name lists
  as an ENSIP-28 owned account with signed, expiring consent. A server that hijacked the URL can't produce a valid
  signature, and the client rejects it.

## Try it

1. Open https://www.understudy.show. `/` shows who is on stage and the term, both read from ENS. It also shows the
   takeover timeline (from the resolver's `TextUpdated` events, with transaction links) and the live call log of the
   Audience, a client agent that calls and pays every 20 s.
2. Press **Pull the plug**. The site resolves the on-stage endpoint from ENS and kills that process. Within about
   45 s a new row appears in the timeline: an understudy on another host has taken the stage. The Audience log shows a
   couple of failed calls, then answers from the new member, verified and paid. The killed process comes back two
   minutes later as an understudy and never grabs the stage back. Presses share a 3-minute cooldown, and a timer on
   one of the hosts also pulls the plug every 40 minutes.
3. Press **Rogue server**. A fake endpoint answers `brief()` in the cast's exact format, claims to be the member on
   stage and signs with a key of its own. The Audience's own verifier rejects it, because that key is not an owned
   account of the stage name.
4. `/cast` shows each member's role bitmaps read on-chain and the hot wallets with their consent countdowns. `/pay`
   decodes `payment-preference`, the treasury and the payment ledger. `/resolve` takes any ENS name and decodes and
   verifies its ENSIP-25/26/28/31 records.

## Measured results (Sepolia, read from chain and the Audience log on Sun 6 Dec, 16:30 UTC)

|                                                  |                                                                                                                                                                      |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Takeovers on chain                               | **22 terms**; terms 7–22 between hosts on three continents                                                                                                           |
| Hosted run (10:29–16:30 UTC)                     | **1,077 calls, 85.1 % answered + ENSIP-28 verified + paid by name** (95.9 % outside a 40-minute settlement outage; see below), 0 rejected signatures, 9.16 USDC paid |
| Cost of a failover to the client                 | **2 failed calls** per failover (3 twice, with a call in flight at the kill; 1 once), across all 15 hosted failovers: 31 of the 161 failed calls                     |
| Takeover time                                    | 43–50 s from kill to mined write between hosts (3 probes × 10 s, then one block); 26–37 s for single kills in local runs                                             |
| All Audience traffic (Sat 21:53 – Sun 16:30 UTC) | 1,534 calls, 87.9 % success, **13.50 USDC paid by name** to the treasury on Base Sepolia, 19 failovers                                                               |
| Hot-wallet rotation (ENSIP-28)                   | **88 hot wallets listed and 34 prunes** (one wallet was the ENSIP-28 on-chain check's), every one of the 122 list writes by the Stage Manager key                    |

Every number above can be re-derived:
`pnpm --filter @understudy/audience report --from 2026-12-06T10:29:00Z --to 2026-12-06T16:31:00Z` (Audience log)
and `pnpm --filter @understudy/cast status` (takeovers and owned accounts, from chain).

The 85.1 % counts every call the client made. Each failover costs about two calls while the understudies detect the
outage (31 calls). Almost all the rest were settlements refused by the public x402 facilitator
(`invalid_exact_evm_transaction_failed`): 129 in all, 120 of them in one outage.

**The settlement outage (Sunday, December 6, 2026, 13:21–14:02 UTC).** For 40 minutes every payment failed at settlement: x402.org's public
facilitator, a third-party service that settles the USDC payments on Base Sepolia, refused each one. It began in the
middle of u2's term, with no takeover, and continued across a failover to the lead on another host and continent, so
it didn't follow any cast member, host or key. It cleared when we redeployed the Audience (the paying client) at about
14:02. That redeploy was planned, to ship a change that saves the cast's answers, not a fix for the outage; but a
restart can clear state in the client, so we can't rule the client out, and we haven't found the cause. Name
resolution, takeovers and signature checks were not affected; the takeover during the outage (term 16) cost its usual
2 calls. Outside those 40 minutes, 915 of 954 calls succeeded (95.9 %).

**Since the outage cleared (Sunday, December 6, 2026, 14:02–16:30 UTC):** 430 of 447 calls succeeded (96.2 %). Of the 17 failures, 12 fell at
the six takeovers in that window (terms 17–22), and 5 were single settlements refused by the facilitator, spread
across the afternoon, never two in a row.

### Hosted takeovers

| Term | Member on stage | Host              | Trigger                                                   | Tx                                                                                                                 |
| ---- | --------------- | ----------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| 7    | lead            | Fly.io, Amsterdam | first hosted takeover (the stage still named a local URL) | [0x908d…e9ef5](https://sepolia.etherscan.io/tx/0x908dfb1cb84f405a98b002537c083327d2f0cccdf090286ed283d07a90ae9ef5) |
| 8    | u1              | Fly.io, Virginia  | `cast kill` → 48 s                                        | [0x6b90…bdbe](https://sepolia.etherscan.io/tx/0x6b90d82c9be716daa0da69230bb523ea840a91506cfc1bb3e0f021ee3802bdbe)  |
| 9    | u2              | GCP, Singapore    | **Pull the plug** button → 43 s                           | [0x272f…9e21](https://sepolia.etherscan.io/tx/0x272f2d6d66c58fc0b27dee0b95de8555026e08b4a4eb0abd932e5221e8821e90)  |
| 10   | lead            | GCP, Netherlands  | `cast kill` → ≤ 50 s                                      | [0x17c3…de0f](https://sepolia.etherscan.io/tx/0x17c3ff03544e17b083f8fbac524983da2972f02674cb8e1c9022ee3fc105de0f)  |
| 11   | u1              | GCP, Virginia     | Pull the plug route → ≤ 49 s                              | [0xdcb9…87ed](https://sepolia.etherscan.io/tx/0xdcb965bde2de9854784510618c57f728173cace0395f4dae4d98fbd0dc5087ed)  |
| 12   | u2              | GCP, Singapore    | Pull the plug route (timer or visitor)                    | [0xe47a…9678](https://sepolia.etherscan.io/tx/0xe47af15c31fa873120db8f07c3794e094f3a41b4e5b92419b307359ffab69678)  |
| 13   | lead            | GCP, Netherlands  | Pull the plug route (timer or visitor)                    | [0x6e57…f919](https://sepolia.etherscan.io/tx/0x6e577eb59489b39f00a7813c16044384b6a2f72165e4a419bbf8df306ce1f919)  |
| 14   | u1              | GCP, Virginia     | Pull the plug route (timer or visitor)                    | [0x36e4…b8f2](https://sepolia.etherscan.io/tx/0x36e4233e11e2f9d8859b8637698589859a1f0b6bb352c2c70440b631fccbb8f2)  |
| 15   | u2              | GCP, Singapore    | Pull the plug route (timer or visitor)                    | [0x0f6a…56eb](https://sepolia.etherscan.io/tx/0x0f6a62856b4147c8509deffd3366b2595dbafc936cdcabab3899d8df20e756eb)  |
| 16   | lead            | GCP, Netherlands  | Pull the plug route (timer or visitor)                    | [0xbd6f…637d](https://sepolia.etherscan.io/tx/0xbd6fd6d607ab08990e353921906a1d04c3fb63c49346f80ba8e4424ee461637d)  |
| 17   | u1              | GCP, Virginia     | Pull the plug route (timer or visitor)                    | [0xdce5…3678](https://sepolia.etherscan.io/tx/0xdce5de819084fc0d7863705bd497c7950ead9e1e1e467679b3c5af9079873678)  |
| 18   | u2              | GCP, Singapore    | Pull the plug route (timer or visitor)                    | [0x483c…d3d0](https://sepolia.etherscan.io/tx/0x483c57fe67a6f6682a61f23a384caf0b1cfc25c466d3ee65023fd442d6ebd3d0)  |
| 19   | lead            | GCP, Netherlands  | Pull the plug route (timer or visitor)                    | [0x39e5…8d87](https://sepolia.etherscan.io/tx/0x39e570177a7fd7b271e508b6a880851b5e4cb263a840053852f04e7cc4748d87)  |
| 20   | u1              | GCP, Virginia     | Pull the plug route (timer or visitor)                    | [0xbb16…c128](https://sepolia.etherscan.io/tx/0xbb1635d9ede1cdb7e696f971222e61c0ee34e946e1016556d98cc3497b43c128)  |
| 21   | u2              | GCP, Singapore    | Pull the plug route (timer or visitor)                    | [0x1e3c…ec9c](https://sepolia.etherscan.io/tx/0x1e3c0f1873e86fba7db9ddb5adca6b4299a677da3a8ea8d4c0b99bed5526ec9c)  |
| 22   | lead            | GCP, Netherlands  | Pull the plug route (timer or visitor)                    | [0xdd79…ef6a](https://sepolia.etherscan.io/tx/0xdd794ad4aac58da7ec6114ae1655bf013c04a67b014f39d4ca421c14806cef6a)  |

The lead and u1 started on Fly.io (terms 7–8), but Fly's free trial stops every machine 5 minutes after it starts, so
by term 10 all three members ran on GCP VMs; u2 was on GCP from the start.

Every one of these transactions was sent by the new member's own cast key, the `addr(60)` of its ENS name; the site
checks this on every row. Where it was timed (after terms 8, 10 and 11), the killed member came back 2:03–2:10 later
as an understudy, with no write.

<details>
<summary>Terms 0–6: the bootstrap and the local test runs (three processes on one machine)</summary>

| Term | What                                                                                                                    | Tx                                                                                                                                                                                                                 |
| ---- | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 0    | Owner puts the lead on stage (bootstrap)                                                                                | [0x31c2…151f](https://sepolia.etherscan.io/tx/0x31c25014933d7349a8990312dbfd02c39ef3bb317b401848c5474881856b151f)                                                                                                  |
| 1    | lead killed → u1, 31 s                                                                                                  | [0x6f93…3dba](https://sepolia.etherscan.io/tx/0x6f93546761c180b5881067e7bd32bb9615b56e44335c7d948fd4427bf84a3dba)                                                                                                  |
| 2    | u1 and u2 killed together → lead (second in line, after its 30 s backoff), 58 s                                         | [0xc2a0…4121](https://sepolia.etherscan.io/tx/0xc2a0b6361791ec83884aab50e07822f8a0eb1b6f71ba5b2aa3de554ce4af4121)                                                                                                  |
| 3    | forced race, backoff 0 for both: u1 and u2 mined in the same block; the post-write check left exactly one on stage (u2) | [u1](https://sepolia.etherscan.io/tx/0x43ff6d67177798bfe01df343aceeeec53e8b872d6e1cb6376c6085224d54c726), [u2](https://sepolia.etherscan.io/tx/0xc86c8e831cb8fbcf5e4e7a92bfdbe722454f13d23d9d6dc841ddc882365ef176) |
| 4    | u2 killed → lead, 27 s (with the Audience running)                                                                      | [0x0687…26f6](https://sepolia.etherscan.io/tx/0x06873172d76518c329452dfd3d63fa415c389ddc0988865dd39bc59ec80126f6)                                                                                                  |
| 5    | lead killed → u1, 37 s                                                                                                  | [0x34c1…9a95](https://sepolia.etherscan.io/tx/0x34c128fbaa71ff5ba9acc1a482880bfc185fba3c00a2c366f4fe6754d9049a95)                                                                                                  |
| 6    | u1 killed → u2, 26 s (30-minute unattended run: 88/90 = 97.8 %)                                                         | [0x2250…8478](https://sepolia.etherscan.io/tx/0x22505ab5d6a630812f7cd94a9373fbe14c1137ce5b7e542f85a29568ce9b8478)                                                                                                  |

</details>

## Why ENS is load-bearing

1. **Discovery is the failover.** Clients resolve `agent-endpoint[mcp]` (ENSIP-26) on every call, so a takeover is
   just an ENS write. Without ENS there is no failover.
2. **The script lives in ENS.** The role (system prompt, its hash, tools, price) is the stage name's `agent-context`.
   Each member reads its script from ENS at boot, so nothing about the role is baked into the cast's code.
3. **Agents share rights on one name.** Three peer agents hold the _same_ narrow per-key EAC role on one name and
   coordinate through it. The term number and the takeover order (`understudy-cast`) are both ENS records.
4. **Trust follows the name (ENSIP-28).** A client accepts an answer only if its signer is a verified owned account of
   the stage name with unexpired consent.
5. **Money follows the name (ENSIP-31).** The client reads `payment-preference`, picks USDC on Base Sepolia, resolves
   `addr(coinType)` for that chain and pays over x402. The server's x402 `payTo` is resolved from ENS too, and the
   client refuses an offer that pays anyone else. A failover never moves the payee.
6. **Registry link (ENSIP-25).** The stage name is ERC-8004 agent
   [#11748](https://sepolia.etherscan.io/token/0x8004A818BFB912233c491871b3d84c89A494BD9e?a=11748), linked by
   `agent-registration[…]`, and verified both ways: the ENS record exists, and the registration file names the stage
   name.

## How it works

### Names and records

```
understudy.eth                           owner key (all roles)
└── scribe.understudy.eth                STAGE NAME, with its own PermissionedResolver
      agent-context            text  the role: description, prompt + keccak256, tools, price     [owner]
      agent-endpoint[mcp]      text  URL of whoever is on stage                                  [cast]
      agent-endpoint[a2a]      text  (reserved)                                                  [cast]
      understudy-on-stage      text  {member, term, since, reason}                               [cast]
      agent-endpoint[web]      text  https://understudy.show                                     [owner]
      understudy-cast          text  [{member, priority}]: the takeover order                    [owner]
      agent-registration[…][11748]  text "1"  (ENSIP-25 → ERC-8004)                               [owner]
      payment-preference       data  USDC on Base Sepolia (ERC-7930)                             [owner]
      addr(Base Sepolia)       addr  the treasury                                                [owner]
      accounts[11155111]       data  the cast's current hot wallets (ENSIP-28)                   [Stage Manager]
      accounts[11155111][<a>]  data  abi.encode(expiresAt, consent signature), one per wallet    [Stage Manager]
    ├── lead / u1 / u2 .scribe.understudy.eth   each member's own name: addr(60) = its cast key
```

### One resolver per stage, minimal role bitmaps

An ENSv2 PermissionedResolver can't scope a role to one name: a role covers that key on every name the instance
serves. So the stage name gets **its own resolver proxy** (deployed through VerifiableFactory). The member names use a
different, owner-only resolver.

| Key           | Role on the stage resolver                                                                                             |
| ------------- | ---------------------------------------------------------------------------------------------------------------------- |
| each cast key | `0x10` (`ROLE_SET_TEXT`) on exactly `agent-endpoint[mcp]`, `agent-endpoint[a2a]`, `understudy-on-stage`; `0x0` at root |
| Stage Manager | `0x1000000` (`ROLE_SET_DATA`) at root, nothing else                                                                    |
| owner         | everything                                                                                                             |

Nobody but the owner holds any registry role on the stage name or the member names: no transfer, no renew, no resolver
change. The bitmaps are read on-chain on `/cast`.

A cast key was made to try what it must not do, and these attempts were mined on Sepolia as reverted transactions:
`setText(agent-endpoint[web])` ([0xb982…2cad](https://sepolia.etherscan.io/tx/0xb98262a1572c1499fb990b460b5993ae1d8ed3c11ccd2b9a9f752b6a4c132cad)) and
`setData(payment-preference)` ([0x0df5…a831](https://sepolia.etherscan.io/tx/0x0df52362c4b698ea528d300ad3b7f8c42261563bfb2a43f185f6c439acc4a831)),
both `EACUnauthorizedAccountRoles`. These were also refused, shown by simulating each call from that key:

- `agent-context`;
- `setAddress`;
- a multicall that slips a forbidden key in among allowed ones;
- granting itself a role;
- changing the resolver;
- transferring the name.

### The audition (no split brain)

- Each understudy probes the on-stage endpoint's `/health` every 10 s (3 s timeout). The probe must name the
  on-stage member; any other answer counts as a failure.
- **Place in line** is derived from ENS, never written by the cast. Walk `understudy-cast` starting right after the
  on-stage member, wrapping around. Every member computes the same order.
- After 3 failures, a member waits `place × 30 s` (at least two Sepolia blocks per place). It then re-reads
  `understudy-on-stage` and probes once more, and stands down if the term moved or the member answers.
- **Take the stage:** one multicall writes `agent-endpoint[mcp]` and `understudy-on-stage {member, term + 1, since,
reason}`. An LLM drafts the one-line reason with a 5 s budget and a fixed fallback, so it never delays the write.
- **Post-write check:** once the transaction is mined, the member re-reads the record and stands down if it doesn't
  name itself. The term check is off-chain, so the last writer wins; term 3 above is that race, resolved.
- **Curtain call:** a restarted member never writes on boot. It reads the stage and joins the line.
- **Revoking a member** whose key leaked: one owner multicall revokes its three roles and drops it from
  `understudy-cast` (`pnpm --filter @understudy/scripts revoke-member <label> --send`). Understudies then treat it as
  down without probing it.

### Signed answers and hot-wallet rotation (ENSIP-28)

- Every 30 minutes each member makes a new hot wallet. The wallet signs its own ENSIP-28 consent (EIP-712, expiry
  2 h), and the member's cast key endorses it.
- The member hands both to the **Stage Manager**. The Stage Manager checks the consent and reads on-chain that the
  endorser holds the cast role. Only then does it add the wallet to `accounts[11155111]` with its proof, and it prunes
  lapsed wallets every 5 minutes.
- A member switches to a new wallet only after reading the listing back from chain. Until its first wallet is listed,
  it refuses paid calls, so nobody pays for an answer they would have to reject.
- Every answer carries `{payload, signedBy, sig}`. The client (`verifyResponse`) checks four things:
  - the signature recovers to `signedBy`;
  - the signer is a verified owned account with unexpired consent;
  - the payload is for this call: tool, URL, time, and the settlement transaction it paid;
  - the member named in the answer is proven: its endorsement recovers to that member name's `addr(60)`, and that key
    still holds the cast role.

### Paying by name (ENSIP-31 + x402)

- The Audience calls `brief()`, gets the x402 offer, and compares it with what it resolves from ENS itself at one block:
  - asset and chain: the earliest `payment-preference` entry it can pay in;
  - payee: `addr(coinType)` of the stage name;
  - amount: the price in `agent-context`.
- It signs an EIP-3009 authorization only for an offer that matches. It counts a call as paid only after reading the
  settlement receipt on Base Sepolia: a USDC `Transfer` from it to the treasury for the exact amount, and its own
  authorization nonce used.

### The Stage Manager: trust model

The Stage Manager is the owner's deterministic automation for ENSIP-28, not an AI agent. Its trust and limits:

- **What it holds:** root `ROLE_SET_DATA` on the stage's resolver. That means it _could_ rewrite any data record,
  including `payment-preference`.
- **When it writes:** it lists a hot wallet only when the wallet has signed its own consent (≤ 2 h) and a current cast
  key has endorsed it, with the endorser's role read on-chain at write time.
- **What it can't do:** write text records, grant roles to anyone, or touch the cast's stage records.
- **Why root:** a per-key data role can't be granted for wallets that don't exist yet unless the owner signs each grant.
  The hardening path is a pre-granted pool of wallet keys (see Limitations).
- **When it's down:** failover keeps working, because the cast doesn't need it to take the stage. Verification stops:
  after about 90 minutes without it, members' newest wallets lapse and clients reject their answers until it is back.

## Contracts and keys (Sepolia)

ENSv2 deployment (ensdomains/contracts-v2, Sepolia):

- ETHRegistry `0xd4ebcbbdf463c9c45784603db0ddd499bc44a8b4`
- UniversalResolverV2 `0x24e1d8e068620b647ca097f961a61055f4f42d72`
- VerifiableFactory `0xda70306c98e97ece36f997a21368e53298572991`
- PermissionedResolver impl `0x115eb53f0c60696633855f90b138178fb40b2b2c`
- UserRegistry impl `0x9bd8a88719068d09ecee662f36c0e3856708366a`
- ETHRegistrar `0xf633e7fc17e2bbe0d0965d18ec1821dcb754a3d3`
- ERC-8004 Identity `0x8004A818BFB912233c491871b3d84c89A494BD9e`

| What                                        | Address                                                                                                                                    |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `understudy.eth` subregistry (UserRegistry) | [0xd66BF9DD7c06Cb57bEe5DeFc103B87De212eB252](https://sepolia.etherscan.io/address/0xd66BF9DD7c06Cb57bEe5DeFc103B87De212eB252)              |
| Stage resolver (`scribe.understudy.eth`)    | [0x3C797f10B61512ec83Da849a50bE903b58F5957f](https://sepolia.etherscan.io/address/0x3C797f10B61512ec83Da849a50bE903b58F5957f)              |
| Cast names registry (under `scribe`)        | [0x2B596D0aa83E61Fb2293dD2DAED8230B3B96f6E9](https://sepolia.etherscan.io/address/0x2B596D0aa83E61Fb2293dD2DAED8230B3B96f6E9)              |
| Members' resolver (owner-only)              | [0x8483371e34D12B24D2dF4226521816032a6095eb](https://sepolia.etherscan.io/address/0x8483371e34D12B24D2dF4226521816032a6095eb)              |
| Cast keys: lead / u1 / u2                   | `0xab24D090Fcf7E6237f15241a9F178F64b96dC01c` / `0x927F09C4d56c5b3B5eC734C262Cc032b5C8123E8` / `0x6592e736EAAABBE6494149BA8868f715482A7C2c` |
| Stage Manager key                           | `0xbd6C79760049baC4dd64BbEa824A8A4f3303dF2e`                                                                                               |
| Treasury (`addr` on Base Sepolia)           | `0x4aAFbEc3bbD2688C8A48C9cE375eeE75c681B64E`                                                                                               |
| Owner                                       | `0x1cD15f8e9E88e3D461E70De644afeB2260543F55`                                                                                               |

## Repository

| Path                 | What                                                                                                                                                                                                      |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/ens`       | Everything ENS: `resolveStage`, `takeStage`, roles, the ENSIP-7930/25/26/28/31 codecs, consent, response signing and verification, member proofs, settlement checks, takeover and owned-account timelines |
| `apps/cast`          | A cast member: MCP `brief()` behind x402, watcher and audition, hot-wallet rotation, `/health`, `/kill`, and the supervisor `bin/run.sh` (restarts 120 s after a kill)                                    |
| `apps/stage-manager` | Verifies consent bundles, lists and prunes hot wallets through one serial queue                                                                                                                           |
| `apps/audience`      | The paying client: resolve → pay by name → verify → log to Upstash Redis                                                                                                                                  |
| `apps/web`           | understudy.show (Next.js on Vercel): reads the chain and the Audience log only                                                                                                                            |
| `scripts`            | Owner tooling: `bootstrap`, `fund-cast`, `revoke-member`, `ensip28-check`, and `mainnet` (planned; see Limitations)                                                                                       |
| `deploy`             | One Docker image and the three GCP VMs (Caddy + Let's Encrypt), see `deploy/README.md`                                                                                                                    |

TypeScript (strict), viem, pnpm, all versions pinned exactly. `pnpm test` runs 278 tests across the workspace. Fork
tests against Sepolia: `pnpm --filter @understudy/ens test:fork`.

## Set up

There are three levels. Each one needs a bit more than the one before.

### 1. Build and test (offline, no keys)

Requirements: **Node 24.x** (`engines` in `package.json`) and **pnpm 11.11.0** (`corepack enable` picks it up from
`packageManager`). If you use nvm, run `nvm use 24` first: pnpm refuses older Node versions, and non-interactive
shells may default to an old one.

```bash
corepack enable
pnpm install
pnpm test        # builds packages/ens first, then runs every package's tests; no network, no keys
pnpm typecheck
```

`packages/ens` is consumed from `dist`, so after editing it outside `pnpm test`, run `pnpm --filter @understudy/ens build`.
The `dev` and script commands use the `understudy-source` condition and read its TypeScript sources directly.

Optional fork tests run against a Sepolia fork and need Foundry's `anvil` (`~/.foundry/bin/anvil`, or set `ANVIL`) and
`SEPOLIA_RPC_URL`: `pnpm --filter @understudy/ens test:fork`.

### 2. Read the live stage (an RPC URL, no keys)

```bash
cp .env.example .env    # every variable is documented in the file
```

In `.env`, set:

- `ENS_NAMESPACE=understudy`, which makes the stage name `scribe.understudy.eth`;
- `SEPOLIA_RPC_URL` to an **archive** Sepolia RPC (Alchemy works; the deploy-block search reads old state);
- `SEPOLIA_LOGS_RPC_URL`: leave it empty to use the default (publicnode). Alchemy's free tier allows only 10 blocks per
  `eth_getLogs` call, which is too narrow for the log scans;
- `USDC_BASE_SEPOLIA=0x036CbD53842c5426634e7929541eC2318f3dCF7e`.

```bash
pnpm --filter @understudy/cast status      # who's on stage, every takeover, every hot wallet, all from chain
```

The site (`apps/web`) doesn't read the root `.env`. Copy it to `apps/web/.env.local`, which is gitignored, then:

```bash
pnpm --filter @understudy/web dev          # http://localhost:3000
```

Without `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`, the stage, `/cast`, `/pay` (records) and `/resolve`
still work from chain. The Audience call log, the payment ledger and "Pull the plug" need Upstash, and "Pull the
plug" also needs `CAST_KILL_SECRET`.

### 3. Run your own stage (Sepolia test keys, testnet funds)

Use **dedicated test keys only**. `.env` is gitignored; never commit it or print a key.

1. **Namespace.** Pick a free label for `ENS_NAMESPACE`. `<ns>.eth`, `scribe.<ns>.eth` and the stage's own
   PermissionedResolver are created by the T0 feasibility script in `scripts/spike` (its own pnpm workspace; see
   `scripts/spike/src`). The Sepolia ETHRegistrar is paid in an ERC-20: set `REGISTRATION_PAYMENT_TOKEN` to MockUSDC
   `0x240b0316df57887dbbe58b586508b19e633a14aa`, which has an open `mint`. The owner must be a plain EOA (no EIP-7702
   delegation), or the ERC-1155 mint reverts.
2. **Keys.** `pnpm --filter @understudy/scripts gen-keys --treasury` fills the empty key lines in `.env` (cast
   members, Stage Manager, treasury). It never overwrites a line and prints addresses only.
   `gen-keys --audience` adds the paying client's key.
3. **Bootstrap.** Set `OWNER_PRIVATE_KEY` (funded with Sepolia ETH) and `BOOTSTRAP_LEAD_URL`, the first lead's MCP URL,
   then:
   ```bash
   pnpm --filter @understudy/scripts bootstrap run      # member names, cast roles, records, ERC-8004 registration
   pnpm --filter @understudy/scripts bootstrap verify   # read-only checks of everything above
   pnpm --filter @understudy/scripts fund-cast --send   # top up the cast and Stage Manager keys with Sepolia ETH
   ```
   `BOOTSTRAP_RPC_URL=http://127.0.0.1:18611` with an anvil Sepolia fork gives you a dry run first.
4. **Run it.** Start exactly **one** Stage Manager and **one** process per cast key. Two copies of a key would audition
   twice, and two Stage Managers would race the `accounts[...]` writes.
   ```bash
   pnpm --filter @understudy/stage-manager dev                        # STAGE_MANAGER_PORT, default 8700
   CAST_MEMBER=lead PORT=8701 CAST_PUBLIC_URL=http://localhost:8701/mcp pnpm --filter @understudy/cast dev
   CAST_MEMBER=u1   PORT=8702 CAST_PUBLIC_URL=http://localhost:8702/mcp pnpm --filter @understudy/cast dev
   CAST_MEMBER=u2   PORT=8703 CAST_PUBLIC_URL=http://localhost:8703/mcp pnpm --filter @understudy/cast dev
   pnpm --filter @understudy/audience dev                             # the paying client
   ```
   Set `STAGE_MANAGER_URL=http://localhost:8700` for the members, `ANTHROPIC_API_KEY` for `brief()` (without it they
   answer with an extractive brief), and `CAST_KILL_SECRET` (`openssl rand -hex 32`) for kills. The Audience needs
   Base Sepolia USDC in its wallet; the facilitator pays the gas. `pnpm --filter @understudy/cast kill` kills whoever
   is on stage. To bring a killed member back after 120 s, run it under the supervisor instead: `pnpm build`, then
   `pnpm --filter @understudy/cast start` (`bin/run.sh`, which runs the built `dist`). A member exits with code 78 if the chain disagrees with its config (wrong key, not in the cast, no role).
5. **Host it.** `deploy/README.md` covers the Docker image and the three GCP VMs. Members need https endpoints
   off loopback.

**Mainnet:** nothing in this repo broadcasts on mainnet without an explicit approval. `sendTx` builds a decoded plan
and refuses unless the caller's go-gate returns `true`.

## Limitations

- **Sepolia only.** Mainnet was planned as records only (identity, payment, ENSIP-25, one takeover by hand) and
  rehearsed on a mainnet fork with `scripts/mainnet-stage.ts`, but not deployed: Mainnet gas swung 30× within hours on the day.
- **The Stage Manager can rewrite `payment-preference`** (root `ROLE_SET_DATA`, see the trust model). The hardening path:
  - derive each member's hot wallets from a seed;
  - have the owner pre-grant per-key data roles for that whole pool in a few batched transactions;
  - then nothing but the owner can touch the payment records.
- **"Pull the plug" kill secret.** "Pull the plug" sends a shared secret to whatever server agent-endpoint[mcp] names. If a cast key leaked, its holder could point the endpoint at their own server and capture that secret. Fix (not done): send a short-lived HMAC bound to the target host and time instead of the secret. If a key leaks, the owner revokes it, which removes it from the cast within one detection cycle (~30 s).
- **A revoked member's listed wallets stay valid until their consent lapses** (≤ 2 h).
- **Trust is stage-level.** A client accepts an answer signed by any listed cast wallet. Which member answered is proven
  from ENS, but through an Understudy-specific endorsement, not part of ENSIP-28.
- **The term check is off-chain**, so two writers can land in the same block. The post-write check makes exactly one of
  them stand down (term 3). A contract-level compare-and-set would remove the race.
- **Rotation needs the Stage Manager and the members to be running.** The cast ran locally until about 00:50 UTC on Sunday and
  on the hosts from 10:29 UTC, and nothing ran in between. Every listed wallet lapsed, and when the Stage Manager
  started on its host it pruned all 15 at once (block 12281745). The first new wallet was listed a minute later. No
  Audience calls fell in that window.
- **Each rotation costs about 1M gas**, because the 160-byte ENSIP-28 proof is stored in fresh slots. That's free on
  Sepolia but would matter on mainnet.
- **`brief()` fetch guard.** It fetches https only, every redirect hop must resolve to public IPs, and the page size and
  time are capped. DNS rebinding between that check and the connection isn't covered. The site doesn't do a DNS lookup
  either, so a public name that resolves to a private IP isn't caught.
- **Models.** `brief()` uses Claude (`claude-haiku-5-5` on the hosted cast). When the LLM call fails, the member
  answers with an extractive brief built from the page itself, and labels it so. Part of Saturday's run was extractive
  because of API credits.
- **Drafts and departures.** ENSIP-25/26/28/31 and ERC-7930 are drafts, and we follow their text as of 5 Dec. The ENSv2
  PermissionedResolver emits `TextUpdated` and `DataUpdated` rather than `TextChanged` and `DataChanged`, and the
  timeline indexes those.
- **Leftovers from the T0 feasibility test.** The takeover timeline starts at the resolver's deploy block, so it also
  shows the T0 test writes ("spike (T0)", dimmed, with flags).

## License

[MIT](LICENSE) © 2026 Ivan Molto
