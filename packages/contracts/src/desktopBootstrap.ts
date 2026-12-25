import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NonNegativeInt,
  PortSchema,
  PositiveInt,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

/** A server process that ended because Windows gave it no more memory. */
export const ServerOutOfMemoryExit = Schema.Struct({
  at: IsoDateTime,
  /** What Windows could still promise to programs, from the last reading before the exit. */
  availableMemoryBytes: Schema.optionalKey(NonNegativeInt),
});
export type ServerOutOfMemoryExit = typeof ServerOutOfMemoryExit.Type;

export const DesktopBackendBootstrap = Schema.Struct({
  mode: Schema.Literal("desktop"),
  noBrowser: Schema.Boolean,
  port: PortSchema,
  // Omitted when the desktop launches the backend inside WSL, since the
  // Windows-side baseDir maps to /mnt/c/... and the Linux side should use its
  // own home directory instead.
  t3Home: Schema.optional(Schema.String),
  host: Schema.String,
  desktopBootstrapToken: Schema.String,
  tailscaleServeEnabled: Schema.Boolean,
  tailscaleServePort: PortSchema,
  otlpTracesUrl: Schema.optional(Schema.String),
  otlpMetricsUrl: Schema.optional(Schema.String),
  desktopTelemetryFd: Schema.optionalKey(PositiveInt),
  desktopTelemetryControlFd: Schema.optionalKey(PositiveInt),
  resourceMonitorPath: Schema.optionalKey(TrimmedNonEmptyString),
  /** Set when this server replaces one that ran out of memory. */
  outOfMemoryExit: Schema.optionalKey(ServerOutOfMemoryExit),
});

export type DesktopBackendBootstrap = typeof DesktopBackendBootstrap.Type;
