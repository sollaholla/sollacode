import type { DesktopMainWindowStatus } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as SubscriptionRef from "effect/SubscriptionRef";

export class DesktopState extends Context.Service<
  DesktopState,
  {
    readonly backendReady: Ref.Ref<boolean>;
    readonly quitting: Ref.Ref<boolean>;
    /** Whether the main window's page is alive and connected. None while there is no window. */
    readonly mainWindow: SubscriptionRef.SubscriptionRef<Option.Option<DesktopMainWindowStatus>>;
  }
>()("@t3tools/desktop/app/DesktopState") {}

const make = Effect.all({
  backendReady: Ref.make(false),
  quitting: Ref.make(false),
  mainWindow: SubscriptionRef.make(Option.none<DesktopMainWindowStatus>()),
});

export const layer = Layer.effect(DesktopState, make);
