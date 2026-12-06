import { describe, expect, it } from "vitest";
import { encodeAbiParameters, encodeEventTopics, getAddress, type Address, type Hex } from "viem";
import { matchSettlement, settlementEventsAbi, type ExpectedSettlement, type SettlementReceipt } from "../src/index.js";

const USDC = getAddress("0x036CbD53842c5426634e7929541eC2318f3dCF7e");
const PAYER = getAddress("0x31831487c5e35C305b146810a4F826557bB6010C");
const TREASURY = getAddress("0x4aaf000000000000000000000000000000000b64");
const OTHER = getAddress("0x00000000000000000000000000000000000bad00");
const NONCE: Hex = `0x${"ab".repeat(32)}`;

const transfer = (from: Address, to: Address, value: bigint, address: Address = USDC) => ({
  address,
  topics: encodeEventTopics({ abi: settlementEventsAbi, eventName: "Transfer", args: { from, to } }) as [Hex, ...Hex[]],
  data: encodeAbiParameters([{ type: "uint256" }], [value]),
});
const used = (authorizer: Address, nonce: Hex, address: Address = USDC) => ({
  address,
  topics: encodeEventTopics({ abi: settlementEventsAbi, eventName: "AuthorizationUsed", args: { authorizer, nonce } }) as [Hex, ...Hex[]],
  data: "0x" as Hex,
});
const receipt = (logs: SettlementReceipt["logs"], status: "success" | "reverted" = "success"): SettlementReceipt => ({ status, blockNumber: 42n, logs });
const want: ExpectedSettlement = { asset: USDC, from: PAYER, to: TREASURY, amount: 10_000n, nonce: NONCE };

describe("matchSettlement (x402 exact via EIP-3009, checked on the payment chain)", () => {
  it("accepts the token's Transfer of exactly the amount to the payee by name, with our authorization", () => {
    expect(matchSettlement(receipt([used(PAYER, NONCE), transfer(PAYER, TREASURY, 10_000n)]), want)).toEqual({ ok: true, value: 42n });
  });

  it("refuses a reverted tx, another payee, another amount, or a Transfer not emitted by the asset", () => {
    expect(matchSettlement(receipt([used(PAYER, NONCE), transfer(PAYER, TREASURY, 10_000n)], "reverted"), want)).toMatchObject({ ok: false });
    expect(matchSettlement(receipt([used(PAYER, NONCE), transfer(PAYER, OTHER, 10_000n)]), want)).toMatchObject({ ok: false });
    expect(matchSettlement(receipt([used(PAYER, NONCE), transfer(PAYER, TREASURY, 9_999n)]), want)).toMatchObject({ ok: false });
    expect(matchSettlement(receipt([used(PAYER, NONCE), transfer(PAYER, TREASURY, 10_000n, OTHER)]), want)).toMatchObject({ ok: false });
  });

  it("with a nonce, the tx must have spent that authorization (a matching transfer alone isn't ours)", () => {
    const r = matchSettlement(receipt([used(PAYER, `0x${"cd".repeat(32)}`), transfer(PAYER, TREASURY, 10_000n)]), want);
    expect(r).toMatchObject({ ok: false });
    expect(r.ok || r.reason).toContain("did not use the payer's authorization");
    // Without a nonce (e.g. /pay checking logged payments) the Transfer is enough.
    expect(matchSettlement(receipt([transfer(PAYER, TREASURY, 10_000n)]), { ...want, nonce: undefined })).toEqual({ ok: true, value: 42n });
  });
});
