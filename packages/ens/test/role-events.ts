import { decodeEventLog, parseAbi, toEventSelector, type Hex } from "viem";

/** EAC event the PermissionedResolver emits on every grant and revoke. */
export const eacAbi = parseAbi([
  "event EACRolesChanged(uint256 indexed resource, address indexed account, uint256 oldRoleBitmap, uint256 newRoleBitmap)",
]);
export const EAC_ROLES_CHANGED_TOPIC = toEventSelector(eacAbi[0]);

export type RawLog = { address: Hex; topics: [Hex, ...Hex[]]; data: Hex };

export const decodeRolesChanged = (log: RawLog) =>
  decodeEventLog({ abi: eacAbi, eventName: "EACRolesChanged", topics: log.topics, data: log.data }).args;
