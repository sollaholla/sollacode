import type { EnvironmentId, MessagesOverview } from "@t3tools/contracts";
import * as Cause from "effect/Cause";

export interface MessagesCommands {
  readonly environmentId: EnvironmentId;
  readonly setOverview: (overview: MessagesOverview) => void;
}

export const failureText = (cause: Cause.Cause<unknown>, fallback: string): string => {
  const failure = Cause.squash(cause);
  return failure instanceof Error && failure.message.trim().length > 0 ? failure.message : fallback;
};

export const displayHandle = (handle: string): string =>
  handle.includes("@") ? "Email address" : handle;

export const initials = (label: string): string => {
  const words = label
    .replace(/[^\p{L}\p{N} ]/gu, " ")
    .trim()
    .split(/\s+/);
  if (words.length === 0 || words[0] === "") return "#";
  const first = words[0]![0] ?? "";
  const last = words.length > 1 ? (words.at(-1)![0] ?? "") : "";
  return /\d/.test(first) ? "#" : `${first}${last}`.toUpperCase();
};
