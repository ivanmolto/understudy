// Roles on the stage's PermissionedResolver (checked against Sepolia in test/roles.test.ts).
export { ROLE, ROOT_RESOURCE, adminOf, keyResource, CAST_KEYS, type CastKey } from "./roles.js";

// Briefing address table.
export { NETWORKS, BASE_SEPOLIA_CHAIN_ID, networkByChainId, txUrl, type Network } from "./networks.js";

// ABIs (incl. TextUpdated / DataUpdated for the takeover timeline).
export { permissionedResolverAbi, universalResolverAbi, profileAbi, erc1271Abi, erc8004IdentityAbi } from "./abi.js";

// ERC-7930 interoperable addresses.
export {
  EIP155,
  MalformedInteropAddress,
  decodeInteropAddress,
  encodeInteropAddress,
  evmAddress,
  evmChainId,
  evmInterop,
  readInteropAddress,
  type InteropAddress,
} from "./interop.js";

// ENSIP-31 payment preferences.
export {
  PAYMENT_PREFERENCE_KEY,
  decodeEvmAddrBytes,
  decodePaymentPreference,
  encodePaymentPreference,
  evmCoinType,
  pickEntry,
  type AcceptedLocation,
  type PaymentPreference,
} from "./payment.js";

// ENSIP-25 / ENSIP-26 agent records.
export {
  AGENT_CONTEXT_KEY,
  ENDPOINT_PROTOCOLS,
  agentRegistrationKey,
  endpointKey,
  parseEndpoint,
  type Endpoint,
  type EndpointProtocol,
} from "./agent.js";

// The role in `agent-context` (Understudy's schema inside the ENSIP-26 record).
export {
  AGENT_CONTEXT_VERSION,
  encodeAgentContext,
  parseAgentContext,
  promptHash,
  type AgentContext,
  type AgentTool,
  type ToolPrice,
} from "./agent-context.js";

// ENSIP-28 owned accounts.
export {
  ACCOUNTS_CHAINS_KEY,
  CONSENT_DOMAIN_NAME,
  CONSENT_DOMAIN_VERSION,
  CONSENT_TYPES,
  MAX_CONSENT_WINDOW,
  accountsKey,
  checkProofTiming,
  consentDigest,
  consentTypedData,
  decodeAccountList,
  decodeAccountsChains,
  decodeProof,
  encodeAccountList,
  encodeAccountsChains,
  encodeProof,
  nowSeconds,
  proofKey,
  signConsent,
  verifyConsent,
  type ConsentCheck,
  type ConsentParams,
  type Decoded,
  type Proof,
} from "./accounts.js";

// Understudy's own records.
export {
  CAST_KEY,
  MAX_REASON_LENGTH,
  ON_STAGE_KEY,
  encodeCast,
  encodeOnStage,
  lineUp,
  normalizeReason,
  parseCast,
  parseOnStage,
  placeInLine,
  type CastEntry,
  type OnStage,
} from "./stage-records.js";

// Reads through UniversalResolverV2, and typed writes.
export { dnsEncode, findResolver, networkOf, readAddr, readData, readText, type ReadOpts } from "./read.js";
export {
  MainnetNotApproved,
  TxRefused,
  describeCall,
  revertName,
  sendTx,
  type Logger,
  type MainnetGo,
  type MainnetPlan,
  type SendOpts,
  type Signer,
  type TxRequest,
} from "./tx.js";

// Takeover timeline for the `/` page, with each write's sender checked against the member it names.
export { memberKeyFromEns, takeoverTimeline, type MemberKeyLookup, type TimelineEntry } from "./timeline.js";

// One-at-a-time writes for the Stage Manager (writeOwnedAccount / pruneExpiredAccounts are read-modify-write).
export { createSerialQueue, type SerialQueue } from "./queue.js";

// Cast endorsement of a hot wallet (Understudy's own message, not an ENSIP): only cast members get wallets listed.
export {
  ENDORSEMENT_DOMAIN_NAME,
  ENDORSEMENT_DOMAIN_VERSION,
  ENDORSEMENT_TYPES,
  bundleFromJson,
  bundleToJson,
  endorsementTypedData,
  makeConsentBundle,
  recoverEndorser,
  signEndorsement,
  type ConsentBundle,
  type ConsentBundleJson,
} from "./endorsement.js";

// Stage helpers.
export {
  grantCastRoles,
  grantStageManager,
  OwnedAccountRefused,
  isOwnedAccountRefused,
  isVerifiedSigner,
  pruneExpiredAccounts,
  readCastKeys,
  readCastRole,
  readRoles,
  resolvePayment,
  resolveStage,
  revokeMember,
  setDataCall,
  setTextCall,
  takeStage,
  writeOwnedAccount,
  type OwnedAccount,
  type OwnedAccountRefusalKind,
  type PaymentTarget,
  type StageView,
  type TakeStageResult,
} from "./stage.js";

// ENSIP-25 from the chain alone: discover registrations from the resolver's logs; check both sides of the link.
export {
  DEFAULT_LOG_RANGE,
  checkRegistrationFile,
  checkRegistrySide,
  discoverAgentRegistrations,
  findDeployBlock,
  firstBlockWhere,
  getLogsInChunks,
  parseAgentRegistrationKey,
  stageTextLogs,
  type AgentRegistrationRef,
  type Check,
  type LogScanOpts,
} from "./registrations.js";

// Signed MCP responses: {payload, signedBy, sig} by the member's hot wallet; clients check the signer against ENSIP-28.
export {
  RESPONSE_KIND,
  canonicalJson,
  recoverResponseSigner,
  responseDigest,
  signResponse,
  verifyResponse,
  type ResponseEndorsement,
  type ResponsePayload,
  type ResponsePayment,
  type SignedResponse,
} from "./response.js";

// Which member answered, proven from ENS: the cast key's endorsement of the signing wallet must be the member's addr.
export { memberProofReads, proveMember, type MemberProof, type MemberProofReads } from "./member-proof.js";

// x402 settlements checked on the payment chain (Transfer + AuthorizationUsed from the token), not taken on trust.
export {
  checkSettlement,
  matchSettlement,
  settlementEventsAbi,
  type ExpectedSettlement,
  type SettlementCheck,
  type SettlementReceipt,
} from "./settlement.js";

// ENSIP-28 history: every write to accounts[<chainId>], with the wallets added and dropped (rotations on-chain).
export { ownedAccountsTimeline, type OwnedAccountsEntry } from "./owned-timeline.js";

// Upstash Redis over REST (any host, Vercel serverless) and the Audience call log the site reads (T6/T8a).
export { UpstashError, upstash, upstashFromEnv, type Upstash, type UpstashCreds } from "./upstash.js";
export {
  ANSWER_LOG_KEY,
  ANSWER_LOG_MAX,
  ANSWER_LOG_VERSION,
  pushKeptAnswer,
  readKeptAnswers,
  type KeptAnswer,
  CALL_LOG_DEFAULT_MAX,
  CALL_LOG_KEY,
  CALL_LOG_VERSION,
  parseCallLogEntry,
  pushCallLog,
  readCallLog,
  summarizeCallLog,
  type CallLogEntry,
  type CallLogSummary,
} from "./call-log.js";
