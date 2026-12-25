import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import { PreviewAccountProvider } from "@t3tools/contracts";

export class BrowserSessionPartitionDerivationError extends Schema.TaggedErrorClass<BrowserSessionPartitionDerivationError>()(
  "BrowserSessionPartitionDerivationError",
  {
    scope: Schema.String,
    cause: Schema.instanceOf(PlatformError.PlatformError),
  },
) {
  override get message(): string {
    return `Failed to derive a desktop preview browser partition for scope ${this.scope}.`;
  }
}

export class BrowserSessionCreationError extends Schema.TaggedErrorClass<BrowserSessionCreationError>()(
  "BrowserSessionCreationError",
  {
    scope: Schema.String,
    partition: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to create a desktop preview browser session for scope ${this.scope} (partition ${this.partition}).`;
  }
}

export class BrowserSessionStorageClearError extends Schema.TaggedErrorClass<BrowserSessionStorageClearError>()(
  "BrowserSessionStorageClearError",
  {
    partition: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to clear desktop preview browser storage for partition ${this.partition}.`;
  }
}

export class BrowserSessionCacheClearError extends Schema.TaggedErrorClass<BrowserSessionCacheClearError>()(
  "BrowserSessionCacheClearError",
  {
    partition: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to clear the desktop preview browser cache for partition ${this.partition}.`;
  }
}

export class BrowserSessionDownloadDirectoryError extends Schema.TaggedErrorClass<BrowserSessionDownloadDirectoryError>()(
  "BrowserSessionDownloadDirectoryError",
  {
    directory: Schema.String,
    reason: Schema.String,
  },
) {
  override get message(): string {
    return `Refused desktop preview download directory ${this.directory}: ${this.reason}`;
  }
}

/** Our own limit on carrying one cookie to a linked profile, not a refusal by Chromium. */
export class BrowserAccountSyncThrottledError extends Schema.TaggedErrorClass<BrowserAccountSyncThrottledError>()(
  "BrowserAccountSyncThrottledError",
  {
    provider: PreviewAccountProvider,
  },
) {
  override get message(): string {
    return `Throttled rapid linked cookie updates for ${this.provider}.`;
  }
}
export const isBrowserAccountSyncThrottledError = Schema.is(BrowserAccountSyncThrottledError);

export const BrowserSessionGetSessionError = Schema.Union([
  BrowserSessionPartitionDerivationError,
  BrowserSessionCreationError,
]);
export type BrowserSessionGetSessionError = typeof BrowserSessionGetSessionError.Type;
export const isBrowserSessionGetSessionError = Schema.is(BrowserSessionGetSessionError);

export const BrowserSessionError = Schema.Union([
  BrowserSessionPartitionDerivationError,
  BrowserSessionCreationError,
  BrowserSessionStorageClearError,
  BrowserSessionCacheClearError,
  BrowserSessionDownloadDirectoryError,
]);
export type BrowserSessionError = typeof BrowserSessionError.Type;
export const isBrowserSessionError = Schema.is(BrowserSessionError);
