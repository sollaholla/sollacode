import type { DesktopBridge, DesktopLaunchAtStartupState } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Atom } from "effect/unstable/reactivity";

import { appAtomRegistry } from "~/rpc/atomRegistry";

const DESKTOP_LAUNCH_AT_STARTUP_STALE_TIME_MS = 10_000;

type DesktopLaunchAtStartupBridge = Pick<
  DesktopBridge,
  "getLaunchAtStartupState" | "setLaunchAtStartupEnabled"
>;

class DesktopLaunchAtStartupUnavailableError extends Schema.TaggedErrorClass<DesktopLaunchAtStartupUnavailableError>()(
  "DesktopLaunchAtStartupUnavailableError",
  {},
) {
  override get message(): string {
    return "Desktop launch-at-startup state is unavailable.";
  }
}

class DesktopLaunchAtStartupLoadError extends Schema.TaggedErrorClass<DesktopLaunchAtStartupLoadError>()(
  "DesktopLaunchAtStartupLoadError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Failed to load launch-at-startup state.";
  }
}

function getDesktopLaunchAtStartupBridge(): DesktopLaunchAtStartupBridge | undefined {
  return typeof window === "undefined" ? undefined : window.desktopBridge;
}

export function hasDesktopLaunchAtStartupBridge(
  bridge: DesktopLaunchAtStartupBridge | undefined = getDesktopLaunchAtStartupBridge(),
): boolean {
  return (
    typeof bridge?.getLaunchAtStartupState === "function" &&
    typeof bridge?.setLaunchAtStartupEnabled === "function"
  );
}

export function createDesktopLaunchAtStartupStateAtom(
  getBridge: () => DesktopLaunchAtStartupBridge | undefined,
) {
  const loadState = Effect.fn("loadDesktopLaunchAtStartupState")(function* () {
    const bridge = getBridge();
    if (!bridge?.getLaunchAtStartupState) {
      return yield* new DesktopLaunchAtStartupUnavailableError();
    }
    const readState = bridge.getLaunchAtStartupState;
    return yield* Effect.tryPromise({
      try: (): Promise<DesktopLaunchAtStartupState> => readState(),
      catch: (cause) => new DesktopLaunchAtStartupLoadError({ cause }),
    });
  });

  return Atom.make(loadState()).pipe(
    Atom.swr({
      staleTime: DESKTOP_LAUNCH_AT_STARTUP_STALE_TIME_MS,
      revalidateOnMount: true,
    }),
    Atom.keepAlive,
    Atom.withLabel("desktop:launch-at-startup-state:load"),
  );
}

export const desktopLaunchAtStartupStateAtom = createDesktopLaunchAtStartupStateAtom(
  getDesktopLaunchAtStartupBridge,
);

export function refreshDesktopLaunchAtStartupState(): void {
  appAtomRegistry.refresh(desktopLaunchAtStartupStateAtom);
}
