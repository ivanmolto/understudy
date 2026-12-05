import { describe, expect, it } from "vitest";
import { BRIEF_LLM_MAX_RETRIES, BRIEF_LLM_TIMEOUT_MS } from "../src/llm.js";
import { PAGE_TIMEOUT_MS } from "../src/page.js";
import { PAYMENT_WINDOW_SECONDS, SETTLE_TIMEOUT_MS, VERIFY_TIMEOUT_MS } from "../src/x402.js";

describe("paid-call budget", () => {
  it("the slowest paid brief() still settles inside the client's x402 authorization window", () => {
    // verify → page fetch (one deadline for all hops) → LLM (each attempt, plus retries) → settle
    const worstMs = VERIFY_TIMEOUT_MS + PAGE_TIMEOUT_MS + (BRIEF_LLM_MAX_RETRIES + 1) * BRIEF_LLM_TIMEOUT_MS + SETTLE_TIMEOUT_MS;
    expect(worstMs).toBeLessThan(PAYMENT_WINDOW_SECONDS * 1000);
  });
});
