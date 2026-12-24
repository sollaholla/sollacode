import * as NodeCrypto from "node:crypto";

import {
  type EnvironmentId,
  IsoDateTime,
  ProjectId,
  type RelayedEnvironment,
  ThreadId,
  VIBE_DEPLOY_COMPUTER_LABEL_MAX_LENGTH,
  VIBE_MAX_RESTART_IMPACT_ENTRIES,
  type VibeDeployComputer,
  VibeItemId,
  VibePreInstallDrainMinutes,
  VibeRestartImpactEntry,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import type * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { oneLine } from "./restartImpact.ts";

/**
 * A deploy can also install on computers connected to the one that runs it.
 * The deploying computer owns the wait: its deadline and its record. It asks
 * each chosen computer what Vibe work is running there, and that computer
 * lists its own work and tells its own chats.
 */
export const CONNECTED_DEPLOY_PATH = "/api/vibe/connected-deploy";
export const CONNECTED_DEPLOY_MAX_REQUEST_BYTES = 16 * 1024;
export const CONNECTED_DEPLOY_MAX_RESPONSE_BYTES = 256 * 1024;

const NAME_MAX = 200;
const Name = Schema.String.check(Schema.isMaxLength(NAME_MAX));

export const ConnectedDeployRequest = Schema.Struct({
  /** The same for every request of one wait, so each chat is told once. See `connectedWaitId`. */
  waitId: Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/u)),
  projectTitle: Name,
  /** The computer that runs the deploy. */
  computer: Name,
  release: Name,
  minutes: VibePreInstallDrainMinutes,
  /** The deadline of the wait, or null when the deploy is starting now. */
  until: Schema.NullOr(Schema.String.check(Schema.isMaxLength(40))),
});
export type ConnectedDeployRequest = typeof ConnectedDeployRequest.Type;

export const ConnectedDeployResponse = Schema.Struct({
  entries: Schema.Array(VibeRestartImpactEntry).check(
    Schema.isMaxLength(VIBE_MAX_RESTART_IMPACT_ENTRIES),
  ),
});

/**
 * What a chosen computer said. `offline` may answer later: it is not connected,
 * timed out or failed. `unsupported` will not: it runs a version without this
 * route, or refuses this computer.
 */
export type ConnectedDeployAnswer =
  | { readonly kind: "running"; readonly entries: ReadonlyArray<VibeRestartImpactEntry> }
  | { readonly kind: "offline" }
  | { readonly kind: "unsupported" };

export class VibeConnectedComputers extends Context.Service<
  VibeConnectedComputers,
  {
    /** Computers connected to this one right now. */
    readonly list: Effect.Effect<ReadonlyArray<RelayedEnvironment>>;
    /**
     * Asks one computer what a deploy would interrupt there; it tells its own
     * chats about the deploy. Never fails and always answers within seconds.
     */
    readonly check: (
      environmentId: EnvironmentId,
      request: Omit<ConnectedDeployRequest, "computer">,
    ) => Effect.Effect<ConnectedDeployAnswer>;
  }
>()("t3/vibe/connectedDeploys/VibeConnectedComputers") {}

/** Identifies one wait on every computer it covers, from its project and start time. */
export const connectedWaitId = (projectId: ProjectId, startedAt: string) =>
  NodeCrypto.createHash("sha256").update(`${projectId}\n${startedAt}`).digest("hex").slice(0, 40);

export const deployComputerLabel = (label: string) =>
  oneLine(label, VIBE_DEPLOY_COMPUTER_LABEL_MAX_LENGTH) || "Connected computer";

const isoOrNull = (text: string | null) =>
  text === null ? null : Option.getOrNull(Option.map(DateTime.make(text), DateTime.formatIso));

/**
 * A request as this computer may show it to a chat: the text comes from another
 * computer. An `until` that is not a date is refused, never read as "now".
 */
export const cleanConnectedRequest = (
  request: ConnectedDeployRequest,
): ConnectedDeployRequest | null => {
  const until = isoOrNull(request.until);
  if (until === null && request.until !== null) return null;
  return {
    ...request,
    projectTitle: oneLine(request.projectTitle, 160) || "Untitled project",
    computer: deployComputerLabel(request.computer),
    release: oneLine(request.release, 160) || "a release",
    until,
  };
};

const ID_MAX = 256;

/**
 * Work another computer listed, as this one may store and show it: one-line
 * text, real dates, bounded ids, and always marked with that computer.
 */
export const connectedEntries = (
  computer: Pick<VibeDeployComputer, "environmentId">,
  entries: ReadonlyArray<VibeRestartImpactEntry>,
): ReadonlyArray<VibeRestartImpactEntry> =>
  entries.flatMap((entry) => {
    if ([entry.threadId, entry.projectId, entry.itemId].some((id) => id.length > ID_MAX)) return [];
    const startedAt = isoOrNull(entry.startedAt);
    return [
      {
        threadId: ThreadId.make(entry.threadId),
        role: entry.role,
        projectId: ProjectId.make(entry.projectId),
        itemId: VibeItemId.make(entry.itemId),
        itemTitle: oneLine(entry.itemTitle, 160) || "Untitled item",
        kind: entry.kind,
        label:
          oneLine(entry.label, 120) ||
          (entry.kind === "process" ? "Unnamed process" : "Background task"),
        ...(entry.pid === undefined ? {} : { pid: entry.pid }),
        startedAt: startedAt === null ? null : IsoDateTime.make(startedAt),
        ...(entry.leftover ? { leftover: true as const } : {}),
        environmentId: computer.environmentId,
      },
    ];
  });

/** Names this computer and trims the rest to what the other side accepts. */
export const outgoingRequest = (
  request: Omit<ConnectedDeployRequest, "computer">,
  computer: string,
): ConnectedDeployRequest => ({
  ...request,
  projectTitle: oneLine(request.projectTitle, NAME_MAX),
  release: oneLine(request.release, NAME_MAX),
  computer: deployComputerLabel(computer),
});
