import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "../baseSchemas.ts";
import { PreviewAccountLinkInput, PreviewAccountSignOutInput } from "../previewAccounts.ts";
import {
  LegacySelector,
  Locator,
  OptionalTimeoutMs,
  PreviewAutomationTabTargetFields,
} from "./shared.ts";

export const PreviewCredentialId = TrimmedNonEmptyString.check(Schema.isMaxLength(128)).annotate({
  description: "Opaque ID returned by preview_credentials for the active website origin.",
});
export type PreviewCredentialId = typeof PreviewCredentialId.Type;

/**
 * `password` fills only `<input type="password">`. `code` is a PIN or similar
 * short secret, which sites also collect in plain text, tel, number, or search
 * boxes, so it may fill those too. `username` is an account name the person
 * chose to protect: it fills text and email boxes, and the agent never sees it.
 * Entries saved without a kind are passwords.
 */
export const PreviewCredentialKind = Schema.Literals(["password", "code", "username"]).annotate({
  description:
    "password fills only password inputs; code (a PIN or similar) also fills text, tel, number, and search inputs; username (an account name the person protected) fills text and email inputs. Absent means password.",
});
export type PreviewCredentialKind = typeof PreviewCredentialKind.Type;

export const PreviewCredentialSummary = Schema.Struct({
  id: PreviewCredentialId,
  label: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  origin: TrimmedNonEmptyString.check(Schema.isMaxLength(2048)),
  kind: Schema.optionalKey(PreviewCredentialKind),
  username: Schema.optional(Schema.String.check(Schema.isMaxLength(512))),
  /** Held in memory for one sign-in: never written to disk, gone within the hour. */
  ephemeral: Schema.optionalKey(Schema.Boolean),
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type PreviewCredentialSummary = typeof PreviewCredentialSummary.Type;

/** Adds a saved password, or edits one when `id` is set. */
export const PreviewCredentialSaveInput = Schema.Struct({
  id: Schema.optionalKey(PreviewCredentialId),
  label: Schema.String.check(Schema.isTrimmed())
    .check(Schema.isNonEmpty())
    .check(Schema.isMaxLength(128)),
  origin: Schema.String.check(Schema.isTrimmed())
    .check(Schema.isNonEmpty())
    .check(Schema.isMaxLength(2048)),
  /** Omitted keeps an edited entry's kind; a new entry defaults to `password`. */
  kind: Schema.optionalKey(PreviewCredentialKind),
  username: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(512))),
  /** Omitted when editing an existing entry keeps its saved password. */
  secret: Schema.optionalKey(
    Schema.String.check(Schema.isNonEmpty()).check(Schema.isMaxLength(4096)),
  ),
  /** Use for one sign-in without saving: never written to disk. */
  ephemeral: Schema.optionalKey(Schema.Boolean),
});
export type PreviewCredentialSaveInput = typeof PreviewCredentialSaveInput.Type;

/** A passkey Solla holds, without its key: that never leaves the desktop. */
export const PreviewPasskeySummary = Schema.Struct({
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(1024)),
  /** The domain it was made for, such as `example.com`. */
  rpId: TrimmedNonEmptyString.check(Schema.isMaxLength(512)),
  userName: Schema.optionalKey(Schema.String),
  userDisplayName: Schema.optionalKey(Schema.String),
  createdAt: Schema.String,
});
export type PreviewPasskeySummary = typeof PreviewPasskeySummary.Type;

export const PreviewPasskeysSnapshot = Schema.Struct({
  /** Sites where the browser may create and use passkeys Solla holds. */
  sites: Schema.Array(Schema.String),
  passkeys: Schema.Array(PreviewPasskeySummary),
});
export type PreviewPasskeysSnapshot = typeof PreviewPasskeysSnapshot.Type;

export const PreviewPasskeySiteInput = Schema.Struct({
  site: TrimmedNonEmptyString.check(Schema.isMaxLength(2048)),
  enabled: Schema.Boolean,
});
export type PreviewPasskeySiteInput = typeof PreviewPasskeySiteInput.Type;

export const PreviewPasskeyRemoveInput = Schema.Struct({
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(1024)),
});
export type PreviewPasskeyRemoveInput = typeof PreviewPasskeyRemoveInput.Type;

export const PreviewCredentialRemoveInput = Schema.Struct({
  id: PreviewCredentialId,
});
export type PreviewCredentialRemoveInput = typeof PreviewCredentialRemoveInput.Type;

export const PreviewAutomationCredentialRequestInput = Schema.Struct({
  ...PreviewAutomationTabTargetFields,
  kind: Schema.optional(
    Schema.Literals(["password", "code", "username", "person", "passkey"]),
  ).annotate({
    description:
      "password (the default) asks for a username and password; username asks only for the account name, for a site that asks for it on a page of its own before the password; code asks for a PIN or one-time code; passkey asks to turn on passkeys Solla holds for this site, when it wants a passkey; person asks them to finish on the page themselves, for single sign-on, a phone approval, or anything with nothing to type. Google sign-in pages always use person when user action is needed, though if a Google session is already signed in, try clicking through first.",
  }),
  reason: TrimmedNonEmptyString.check(Schema.isMaxLength(500)).annotate({
    description:
      "One sentence the person reads on the card: what you are signing in to and why. Never include a secret.",
  }),
  usernameHint: Schema.optional(Schema.String.check(Schema.isMaxLength(512))).annotate({
    description: "Username to prefill when you already know which account is wanted.",
  }),
  retryAfterFailure: Schema.optional(Schema.Boolean).annotate({
    description:
      "Set when the site rejected a saved credential, or when clicking through an existing Google sign-in session still hit a password, 2FA/phone approval, passkey, consent/account issue, or human verification gate, so the person is asked directly.",
  }),
});
export type PreviewAutomationCredentialRequestInput =
  typeof PreviewAutomationCredentialRequestInput.Type;

export const PreviewAutomationCredentialListInput = Schema.Struct({
  ...PreviewAutomationTabTargetFields,
}).annotate({
  description:
    "Lists saved credential labels that exactly match the active tab origin. Secrets are never returned.",
});
export type PreviewAutomationCredentialListInput = typeof PreviewAutomationCredentialListInput.Type;

export const PreviewAutomationCredentialListResult = Schema.Struct({
  credentials: Schema.Array(PreviewCredentialSummary),
});
export type PreviewAutomationCredentialListResult =
  typeof PreviewAutomationCredentialListResult.Type;

export const PreviewAutomationCredentialFillInput = Schema.Struct({
  ...PreviewAutomationTabTargetFields,
  credentialId: Schema.String.annotate({
    description: "Opaque ID returned by preview_credentials for the active website origin.",
  })
    .check(Schema.isTrimmed())
    .check(Schema.isNonEmpty())
    .check(Schema.isMaxLength(128)),
  selector: Schema.optional(LegacySelector).annotate({
    description: "Legacy CSS selector for the field. Prefer locator.",
  }),
  locator: Schema.optional(Locator).annotate({
    description:
      "Playwright selector for the field, for example role=textbox[name='Password']. Fields inside a same-origin iframe are found too, or address one with iframe#pay >> internal:control=enter-frame >> #pin.",
  }),
  x: Schema.optional(
    Schema.Finite.annotate({
      description: "Viewport-relative X coordinate in CSS pixels. Must be paired with y.",
    }),
  ),
  y: Schema.optional(
    Schema.Finite.annotate({
      description: "Viewport-relative Y coordinate in CSS pixels. Must be paired with x.",
    }),
  ),
  clear: Schema.optional(
    Schema.Boolean.annotate({
      description: "Replace the existing field value. Defaults to true.",
    }),
  ),
  timeoutMs: OptionalTimeoutMs,
})
  .check(
    Schema.makeFilter((input) => {
      const selectorModes =
        Number(input.selector !== undefined) + Number(input.locator !== undefined);
      const hasX = input.x !== undefined;
      const hasY = input.y !== undefined;
      if (hasX !== hasY) return "Coordinates require both x and y.";
      return selectorModes + (hasX && hasY ? 1 : 0) <= 1 || "Provide at most one fill target.";
    }),
  )
  .annotate({
    description:
      "Fills one field from OS-encrypted desktop storage without sending its secret through the server or tool call: a password input for a password entry, a single-line text, tel, number, search, or password input for a PIN or code entry, or a text or email input for a protected username.",
  });
export type PreviewAutomationCredentialFillInput = typeof PreviewAutomationCredentialFillInput.Type;

export const PreviewAutomationCredentialFillResult = Schema.Struct({
  credentialId: PreviewCredentialId,
  label: TrimmedNonEmptyString,
  origin: TrimmedNonEmptyString,
});
export type PreviewAutomationCredentialFillResult =
  typeof PreviewAutomationCredentialFillResult.Type;

/** One change to the desktop's saved passwords, asked for by a settings screen. */
export const PreviewCredentialVaultCommand = Schema.Union([
  Schema.Struct({ action: Schema.Literal("list") }),
  Schema.Struct({ action: Schema.Literal("save"), credential: PreviewCredentialSaveInput }),
  Schema.Struct({ action: Schema.Literal("remove"), id: PreviewCredentialId }),
  Schema.Struct({
    action: Schema.Literal("accountsSnapshot"),
    refresh: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    action: Schema.Literal("accountsSignOut"),
    signOut: PreviewAccountSignOutInput,
  }),
  Schema.Struct({ action: Schema.Literal("accountsLink"), link: PreviewAccountLinkInput }),
  Schema.Struct({ action: Schema.Literal("passkeysSnapshot") }),
  Schema.Struct({ action: Schema.Literal("passkeysSetSite"), input: PreviewPasskeySiteInput }),
  Schema.Struct({ action: Schema.Literal("passkeysRemove"), input: PreviewPasskeyRemoveInput }),
]);
export type PreviewCredentialVaultCommand = typeof PreviewCredentialVaultCommand.Type;

export const PreviewCredentialVaultRequest = Schema.Struct({
  requestId: TrimmedNonEmptyString,
  command: PreviewCredentialVaultCommand,
  /** Absolute server deadline; hosts must discard work after this time. */
  expiresAt: Schema.Int.check(Schema.isGreaterThan(0)),
});
export type PreviewCredentialVaultRequest = typeof PreviewCredentialVaultRequest.Type;
