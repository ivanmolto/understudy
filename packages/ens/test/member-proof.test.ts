import { describe, expect, it } from "vitest";
import { isAddressEqual, type Address } from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import {
  RESPONSE_KIND,
  ROLE,
  proveMember,
  signEndorsement,
  signResponse,
  type MemberProofReads,
  type ResponseEndorsement,
  type StageView,
} from "../src/index.js";

const STAGE = "scribe.understudy.eth";
const U1 = `u1.${STAGE}`;
const U2 = `u2.${STAGE}`;
const UNTIL = 1_800_000_000n;
const castU1 = privateKeyToAccount(generatePrivateKey());
const castU2 = privateKeyToAccount(generatePrivateKey());
const hot = privateKeyToAccount(generatePrivateKey());

/** Only the fields proveMember reads: the cast, the listed wallets (all with expiry UNTIL), name, chain, resolver, block. */
const view = (listed: Address[] = [hot.address], expiresAt = UNTIL): StageView =>
  ({
    name: STAGE,
    network: { chainId: 11155111 },
    resolver: "0x0000000000000000000000000000000000000001",
    blockNumber: 100n,
    cast: { ok: true, value: [{ member: U1, priority: 1 }, { member: U2, priority: 2 }], raw: "" },
    ownedAccounts: [
      {
        chainId: 11155111n,
        list: { ok: true, value: listed },
        accounts: listed.map((account) => ({ account, check: { ok: true, expiresAt, via: "ecrecover" } })),
      },
    ],
  }) as unknown as StageView;

/** ENS as it stands: each member's addr is its cast key, and both keys hold the cast role (unless revoked). */
const reads = (revoked: Address[] = []): MemberProofReads => ({
  memberKey: async (member) => ({ [U1]: castU1.address, [U2]: castU2.address })[member],
  castRole: async (_resolver, key) => (revoked.some((r) => isAddressEqual(r, key)) ? 0n : ROLE.SET_TEXT),
});

async function endorse(castKey: PrivateKeyAccount, expiresAt = UNTIL): Promise<ResponseEndorsement> {
  const signature = await signEndorsement(castKey, { recordsChainId: 11155111, name: STAGE, accountChainId: 11155111n, account: hot.address, expiresAt });
  return { accountChainId: "11155111", expiresAt: expiresAt.toString(), signature };
}

const answer = async (member: string, endorsement?: ResponseEndorsement) =>
  signResponse(hot, {
    kind: RESPONSE_KIND,
    stage: STAGE,
    member,
    endorsement,
    term: 3,
    onStage: true,
    tool: "brief",
    args: { url: "https://example.com" },
    result: {},
    payment: null,
    signedAt: 1,
  });

describe("proveMember", () => {
  it("proves the member whose addr endorsed the signing wallet", async () => {
    const p = await proveMember(view(), await answer(U1, await endorse(castU1)), reads());
    expect(p).toEqual({ ok: true, member: U1, castKey: castU1.address });
  });

  it("a wallet endorsed by u1 that claims to be u2 is a mismatch", async () => {
    const p = await proveMember(view(), await answer(U2, await endorse(castU1)), reads());
    expect(p).toMatchObject({ ok: false, kind: "mismatch" });
    expect(p.ok || p.reason).toContain(`but ${U2}'s cast key is ${castU2.address}`);
  });

  it("no endorsement leaves the claim unproven (not a lie)", async () => {
    expect(await proveMember(view(), await answer(U1), reads())).toMatchObject({ ok: false, kind: "missing" });
  });

  it("a member outside understudy-cast, or a revoked one, proves nothing", async () => {
    const outsider = await proveMember(view(), await answer(`lead.${STAGE}`, await endorse(castU1)), reads());
    expect(outsider).toMatchObject({ ok: false, kind: "mismatch", reason: `lead.${STAGE} is not in understudy-cast` });
    const revoked = await proveMember(view(), await answer(U1, await endorse(castU1)), reads([castU1.address]));
    expect(revoked).toMatchObject({ ok: false, kind: "mismatch" });
    expect(revoked.ok || revoked.reason).toContain("no longer holds the cast role");
  });

  it("the endorsement must be for this listing: same wallet, same expiry", async () => {
    const otherExpiry = await proveMember(view([hot.address], UNTIL + 1n), await answer(U1, await endorse(castU1)), reads());
    expect(otherExpiry).toMatchObject({ ok: false, kind: "mismatch" });
    expect(otherExpiry.ok || otherExpiry.reason).toContain("the listing says");
    const unlisted = await proveMember(view([]), await answer(U1, await endorse(castU1)), reads());
    expect(unlisted).toMatchObject({ ok: false, kind: "mismatch" });
  });

  it("ENS that can't be read leaves the claim unproven", async () => {
    const broken: MemberProofReads = { ...reads(), castRole: async () => Promise.reject(new Error("rpc down")) };
    expect(await proveMember(view(), await answer(U1, await endorse(castU1)), broken)).toMatchObject({
      ok: false,
      kind: "unreadable",
      reason: "ENS read failed: rpc down",
    });
    const noAddr: MemberProofReads = { ...reads(), memberKey: async () => undefined };
    expect(await proveMember(view(), await answer(U1, await endorse(castU1)), noAddr)).toMatchObject({ ok: false, kind: "unreadable" });
  });
});
