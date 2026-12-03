import type { VmAgentStatus } from "@t3tools/contracts";

/**
 * Solla agent avatars: a galaxy sealed in a glass sphere. The orbs are rendered
 * ahead of time by scripts/agent-orbs, as stacked images, so a client turns the
 * inside behind still glass. This module says which orb an agent is and what
 * presence state it holds.
 */
export type AgentAvatarMood =
  | "idle"
  | "working"
  | "waiting"
  | "blocked"
  | "happy"
  | "speaking"
  | "sleeping";

/**
 * Every agent orb and the color it reads as. An agent's stored `avatarColor`
 * indexes this list, so never reorder it; add new orbs at the end.
 */
export const AGENT_ORBS = [
  { name: "orion", color: "#ff2f86" },
  { name: "abyss", color: "#23c9a6" },
  { name: "ember", color: "#e63bd0" },
  { name: "aurora", color: "#32f0b0" },
  { name: "saturn", color: "#ff8a3a" },
  { name: "rosette", color: "#ff5a8a" },
  { name: "maelstrom", color: "#a74cff" },
  { name: "nova", color: "#18d0c0" },
  { name: "siren", color: "#ff5aa0" },
  { name: "solstice", color: "#ff7a2a" },
  { name: "glacier", color: "#58b8ff" },
  { name: "verdant", color: "#5ae05a" },
  { name: "tempest", color: "#6a7aff" },
  { name: "pulsar", color: "#ffb020" },
  { name: "cobalt", color: "#3a8cff" },
  { name: "crimson", color: "#ff3040" },
] as const;

export type AgentOrb = (typeof AGENT_ORBS)[number];
export type AgentOrbName = AgentOrb["name"];

/** Black glass and gold: the orchestrator's alone, never an agent's. */
export const ORCHESTRATOR_ORB = "sovereign";

function agentIdentitySeed(agentId: string): number {
  let hash = 2166136261;
  for (let index = 0; index < agentId.length; index += 1) {
    hash = Math.imul(hash ^ agentId.charCodeAt(index), 16777619);
  }
  hash = Math.imul(hash ^ (hash >>> 16), 0x85ebca6b);
  hash = Math.imul(hash ^ (hash >>> 13), 0xc2b2ae35);
  return (hash ^ (hash >>> 16)) >>> 0;
}

const hasStoredColor = (avatarColor?: number | null): avatarColor is number =>
  avatarColor != null && Number.isSafeInteger(avatarColor) && avatarColor >= 0;

/**
 * A stable angle per agent: the golden angle spaces persisted colors, a hash
 * covers agents without one. Motion uses it as its timing seed.
 */
export function agentAvatarHue(agentId: string, avatarColor?: number | null): number {
  if (hasStoredColor(avatarColor)) {
    return (220 + avatarColor * 137.50776405003785) % 360;
  }
  return (agentIdentitySeed(agentId) / 0x100000000) * 360;
}

/** Which orb an agent is: its stored index, or a stable pick from its id. */
export function agentOrb(agentId: string, avatarColor?: number | null): AgentOrb {
  const index = hasStoredColor(avatarColor) ? avatarColor : agentIdentitySeed(agentId);
  return AGENT_ORBS[index % AGENT_ORBS.length]!;
}

/** Presence describes the last observed agent lifecycle, independent of client connectivity. */
export function agentPresence(status: VmAgentStatus) {
  const online = status === "running";
  const detail = online ? "Ready for events and notifications" : `Agent ${status}`;
  return {
    online,
    label: online ? "Online" : "Offline",
    description: `${online ? "Online" : "Offline"} — ${detail}`,
  };
}
