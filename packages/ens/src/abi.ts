import { parseAbi } from "viem";

/**
 * The slice of the deployed PermissionedResolverImpl ABI this package uses
 * (ensdomains/contracts-v2@07e55a05 deployments/sepolia/PermissionedResolverImpl.json; signatures checked against it).
 * Setters take a DNS-encoded name; there are no text()/data()/addr() readers on the resolver (read via UniversalResolverV2).
 */
export const permissionedResolverAbi = parseAbi([
  "function setText(bytes name, string key, string value)",
  "function setData(bytes name, string key, bytes value)",
  "function setAddress(bytes name, uint256 coinType, bytes addressBytes)",
  "function multicall(bytes[] calls) returns (bytes[])",
  "function roles(uint256 resource, address account) view returns (uint256)",
  "function grantSetterRoles(bytes setter, address account) returns (bool)",
  "function grantRootRoles(uint256 roleBitmap, address account) returns (bool)",
  "function revokeRoles(uint256 resource, uint256 roleBitmap, address account) returns (bool)",
  "function revokeRootRoles(uint256 roleBitmap, address account) returns (bool)",
  "event TextUpdated(uint256 indexed recordId, string indexed keyHash, string key, string value)",
  "event DataUpdated(uint256 indexed recordId, string indexed keyHash, string key, bytes value)",
  "event AddressUpdated(uint256 indexed recordId, uint256 indexed coinType, bytes addressBytes)",
  "event EACRolesChanged(uint256 indexed resource, address indexed account, uint256 oldRoleBitmap, uint256 newRoleBitmap)",
  "error EACUnauthorizedAccountRoles(uint256 resource, uint256 roleBitmap, address account)",
  "error EACCannotGrantRoles(uint256 resource, uint256 roleBitmap, address account)",
  "error EACCannotRevokeRoles(uint256 resource, uint256 roleBitmap, address account)",
  "error EACMaxAssignees(uint256 resource, uint256 role)",
  "error EACInvalidRoleBitmap(uint256 roleBitmap)",
  "error EACInvalidAccount()",
  "error DNSDecodingFailed(bytes dns)",
  "error InvalidEVMAddress(bytes addressBytes)",
  "error UnsupportedResolverProfile(bytes4 selector)",
]);

/** UniversalResolverV2: the only read path (`resolve` answers any resolver profile call for a DNS-encoded name). */
export const universalResolverAbi = parseAbi([
  "function resolve(bytes name, bytes data) view returns (bytes, address)",
  "function findResolver(bytes name) view returns (address resolver, bytes32 node, uint256 offset)",
  "error ResolverNotFound(bytes name)",
  "error ResolverNotContract(bytes name, address resolver)",
  "error ResolverError(bytes errorData)",
  "error UnsupportedResolverProfile(bytes4 selector)",
]);

/** Resolver profile calls passed through UniversalResolverV2.resolve. */
export const profileAbi = parseAbi([
  "function text(bytes32 node, string key) view returns (string)",
  "function data(bytes32 node, string key) view returns (bytes)",
  "function addr(bytes32 node, uint256 coinType) view returns (bytes)",
]);

export const erc1271Abi = parseAbi([
  "function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)",
]);

/** ERC-8004 IdentityRegistry reads (Sepolia getVersion "2.0.0"): the registry side of ENSIP-25. */
export const erc8004IdentityAbi = parseAbi([
  "function tokenURI(uint256 tokenId) view returns (string)",
  "function ownerOf(uint256 tokenId) view returns (address)",
  "event Registered(uint256 indexed agentId, string agentURI, address indexed owner)",
]);
