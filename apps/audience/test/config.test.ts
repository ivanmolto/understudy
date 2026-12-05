import { describe, expect, it } from "vitest";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { ConfigError, DEFAULT_URLS, readConfig } from "../src/config.js";

const key = generatePrivateKey();
const base = { ENS_NAMESPACE: "understudy", AUDIENCE_PRIVATE_KEY: key, USDC_BASE_SEPOLIA: "0x036cbd53842c5426634e7929541ec2318f3dcf7e" };

describe("readConfig", () => {
  it("defaults: the stage from the namespace, USDC on Base Sepolia as the one accepted asset, 20 s", () => {
    const c = readConfig(base);
    expect(c.stage).toBe("scribe.understudy.eth");
    expect(c.payer.address).toBe(privateKeyToAccount(key).address);
    expect(c.accepted).toEqual([{ chainId: 84532n, token: "0x036CbD53842c5426634e7929541eC2318f3dCF7e" }]);
    expect(c.intervalMs).toBe(20_000);
    expect(c.urls).toEqual([...DEFAULT_URLS]);
    expect(c.upstash).toBeUndefined();
  });
  it("refuses a missing key, a bad token address, and non-https pages", () => {
    expect(() => readConfig({ ...base, AUDIENCE_PRIVATE_KEY: "" })).toThrow(ConfigError);
    expect(() => readConfig({ ...base, USDC_BASE_SEPOLIA: "0x1234" })).toThrow("USDC_BASE_SEPOLIA");
    expect(() => readConfig({ ...base, AUDIENCE_URLS: "http://example.com" })).toThrow("https");
    expect(() => readConfig({ ...base, AUDIENCE_INTERVAL_SECONDS: "0" })).toThrow(ConfigError);
  });
  it("AUDIENCE_URLS and Upstash credentials", () => {
    const c = readConfig({ ...base, AUDIENCE_URLS: " https://a.example/ , https://b.example/x ", UPSTASH_REDIS_REST_URL: "https://u", UPSTASH_REDIS_REST_TOKEN: "t" });
    expect(c.urls).toEqual(["https://a.example/", "https://b.example/x"]);
    expect(c.upstash).toEqual({ url: "https://u", token: "t" });
  });
});
