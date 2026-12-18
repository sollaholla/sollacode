// @effect-diagnostics nodeBuiltinImport:off - The "never for this site" list is a small local file.
// @effect-diagnostics globalDate:off - Attempts are aged from synchronous guest message handlers.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import type {
  PreviewAccountPrompt,
  PreviewAccountPromptAnswer,
  PreviewAccountProvider,
  PreviewAccountSession,
  PreviewCredentialSummary,
} from "@t3tools/contracts";

import { isPersonOnlySignInOrigin } from "@t3tools/shared/credentialRequest";

import { providerForCookieDomain } from "./browserAccounts.ts";
import { registrableDomain } from "./downloadApproval.ts";

export { isPersonOnlySignInOrigin };

/** How long a submitted password waits for the sign-in to finish, 2FA included. */
const ATTEMPT_TTL_MS = 5 * 60_000;
const USERNAME_TTL_MS = 10 * 60_000;

const GOOGLE_ACCOUNTS_ORIGIN = "https://accounts.google.com";

export const signInPromptNowMs = (): number => Date.now();
export const newSignInPromptId = (): string => NodeCrypto.randomUUID();

/**
 * Whether a saved credential for `credentialOrigin` belongs to the same site
 * as `pageOrigin` (e.g. `https://google.com` and `https://accounts.google.com`,
 * or `https://app.example.com` and `https://login.example.com`).
 *
 * Uses `registrableDomain` so multi-tenant public suffixes like `github.io` or
 * `vercel.app` stay isolated, never crosses `http:`/`https:` or ports, and
 * keeps IP literals and `localhost` exact-origin only.
 */
export function isSameCredentialSite(pageOrigin: string, credentialOrigin: string): boolean {
  if (pageOrigin === credentialOrigin) return true;
  try {
    const pageUrl = new URL(pageOrigin);
    const credentialUrl = new URL(credentialOrigin);
    if (pageUrl.origin === credentialUrl.origin) return true;
    if (pageUrl.protocol !== "https:" || credentialUrl.protocol !== "https:") return false;
    if (pageUrl.port !== credentialUrl.port) return false;
    const pageDomain = registrableDomain(pageUrl.hostname);
    const credentialDomain = registrableDomain(credentialUrl.hostname);
    if (pageDomain.length === 0 || pageDomain !== credentialDomain) return false;
    // Never match bare single-label hosts or IP literals across different hosts.
    if (
      !pageDomain.includes(".") ||
      pageDomain.startsWith("[") ||
      /^\d+(\.\d+)*$/.test(pageDomain)
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export interface SignInPromptDependencies {
  readonly listCredentials: () => Promise<ReadonlyArray<PreviewCredentialSummary>>;
  readonly listCredentialsForOrigin: (
    origin: string,
  ) => Promise<ReadonlyArray<PreviewCredentialSummary>>;
  /** The stored secret, to tell "already saved" from "changed". */
  readonly readSecret: (id: string, origin: string) => Promise<string | null>;
  readonly saveCredential: (input: {
    readonly id?: string;
    readonly label: string;
    readonly origin: string;
    readonly username: string;
    readonly secret: string;
  }) => Promise<unknown>;
  readonly setPrompts: (tabId: string, prompts: ReadonlyArray<PreviewAccountPrompt>) => void;
  readonly fillForPerson: (
    tabId: string,
    origin: string,
    secret: string,
    username?: string,
  ) => Promise<void>;
  readonly profileKindOf: (directory: string) => "project" | "agent" | null;
  readonly findLiveElsewhere: (
    directory: string,
    provider: PreviewAccountProvider,
  ) => PreviewAccountSession | null;
  readonly linkAccount: (
    provider: PreviewAccountProvider,
    fromDirectory: string,
    toDirectory: string,
  ) => Promise<void>;
  readonly newestLiveIdentity: (
    directory: string,
    provider: PreviewAccountProvider,
  ) => string | null;
  readonly neverListPath: string;
  readonly newId: () => string;
  readonly nowMs: () => number;
  readonly onFailure: (operation: string, cause: unknown) => void;
}

interface Attempt {
  readonly tabId: string;
  readonly directory: string;
  readonly origin: string;
  readonly username: string;
  readonly password: string;
  readonly atMs: number;
}

type PromptAction =
  | { readonly kind: "remember"; readonly attempt: Attempt; readonly existingId: string | null }
  | {
      readonly kind: "use-account";
      readonly provider: PreviewAccountProvider;
      readonly fromDirectory: string;
      readonly toDirectory: string;
    }
  | {
      readonly kind: "fill-saved";
      readonly credentialId: string;
      /** The browser page origin that raised the prompt (verified before filling). */
      readonly origin: string;
      /** The vault entry's own origin (may be a same-site host like google.com on accounts.google.com). */
      readonly credentialOrigin: string;
      readonly username: string;
    };

/**
 * The sign-in questions shown on a browser tab: remember this password, use an
 * account already signed in elsewhere, fill a saved password.
 *
 * A captured password lives only in this object, for only as long as its
 * question stands. It is encrypted into the vault if the answer is yes and
 * dropped otherwise, and it never reaches the renderer or a log.
 */
export class BrowserSignInPrompts {
  private readonly attempts = new Map<number, Attempt>();
  private readonly usernames = new Map<
    number,
    {
      readonly tabId?: string | undefined;
      readonly origin: string;
      readonly username: string;
      readonly atMs: number;
    }
  >();
  private readonly promptsByTab = new Map<string, ReadonlyArray<PreviewAccountPrompt>>();
  private readonly actions = new Map<
    string,
    { tabId: string; promptId: string; action: PromptAction }
  >();
  private neverSites: Set<string> | null = null;
  private neverSitesLoad: Promise<Set<string>> | null = null;
  private neverSitesWriteQueue: Promise<void> = Promise.resolve();

  private readonly dependencies: SignInPromptDependencies;

  constructor(dependencies: SignInPromptDependencies) {
    this.dependencies = dependencies;
    void this.loadNeverSites();
  }

  noteUsername(webContentsId: number, origin: string, username: string, tabId?: string): void {
    const now = this.dependencies.nowMs();
    for (const [id, entry] of this.usernames) {
      if (now - entry.atMs >= USERNAME_TTL_MS) {
        this.usernames.delete(id);
      }
    }
    this.usernames.set(webContentsId, { tabId, origin, username, atMs: now });
  }

  /** A person submitted a password. An agent's own typing never gets here. */
  noteAttempt(input: {
    readonly webContentsId: number;
    readonly tabId: string;
    readonly directory: string;
    readonly origin: string;
    readonly username: string;
    readonly password: string;
  }): void {
    if (this.neverSites?.has(input.origin)) return;
    const remembered = this.usernames.get(input.webContentsId);
    const username =
      input.username ||
      (remembered &&
      isSameCredentialSite(input.origin, remembered.origin) &&
      this.dependencies.nowMs() - remembered.atMs < USERNAME_TTL_MS
        ? remembered.username
        : "");
    this.attempts.set(input.webContentsId, {
      tabId: input.tabId,
      directory: input.directory,
      origin: input.origin,
      username,
      password: input.password,
      atMs: this.dependencies.nowMs(),
    });
  }

  /** The page settled. No password box any more means the sign-in went through. */
  async notePage(input: {
    readonly webContentsId: number;
    readonly tabId: string;
    readonly directory: string;
    readonly origin: string;
    readonly hasPasswordField: boolean;
  }): Promise<void> {
    const attempt = this.attempts.get(input.webContentsId);
    if (attempt && this.dependencies.nowMs() - attempt.atMs > ATTEMPT_TTL_MS) {
      this.attempts.delete(input.webContentsId);
    } else if (attempt && !input.hasPasswordField) {
      // Google's 2FA pages have no password box either, so it has to have left
      // the sign-in host before that counts as done.
      if (attempt.origin === GOOGLE_ACCOUNTS_ORIGIN && input.origin === GOOGLE_ACCOUNTS_ORIGIN) {
        return;
      }
      this.attempts.delete(input.webContentsId);
      if (await this.isNeverSite(attempt.origin)) return;
      await this.offerRemember(attempt);
      return;
    } else if (
      attempt &&
      input.hasPasswordField &&
      !isSameCredentialSite(input.origin, attempt.origin)
    ) {
      // The person left for a sign-in page on a different site; drop the
      // unfinished attempt so saved credentials for the new site can show.
      this.attempts.delete(input.webContentsId);
    }
    if (this.attempts.has(input.webContentsId)) return;
    await this.offerAccountOrSavedLogin(input);
  }

  async answer(id: string, answer: PreviewAccountPromptAnswer, fillForTab?: string): Promise<void> {
    const held = this.actions.get(id);
    if (
      fillForTab !== undefined &&
      (held?.tabId !== fillForTab || held.action.kind !== "fill-saved" || answer !== "accept")
    ) {
      throw new Error("The saved login is no longer available for this browser tab.");
    }
    if (!held) return;
    this.clearActionsForPrompt(held.promptId);
    this.dropPrompt(held.tabId, held.promptId);
    const { action } = held;
    if (answer === "never-for-site" && action.kind === "remember") {
      await this.addNeverSite(action.attempt.origin);
      return;
    }
    if (answer !== "accept") return;
    if (action.kind === "remember") {
      await this.dependencies.saveCredential({
        ...(action.existingId === null ? {} : { id: action.existingId }),
        label: labelForOrigin(action.attempt.origin),
        origin: action.attempt.origin,
        username: action.attempt.username,
        secret: action.attempt.password,
      });
      return;
    }
    if (action.kind === "use-account") {
      await this.dependencies.linkAccount(
        action.provider,
        action.fromDirectory,
        action.toDirectory,
      );
      return;
    }
    const secret = await this.dependencies.readSecret(action.credentialId, action.credentialOrigin);
    if (secret === null) {
      if (fillForTab !== undefined) throw new Error("The saved login is no longer available.");
      return;
    }
    await this.dependencies.fillForPerson(
      held.tabId,
      action.origin,
      secret,
      action.username.length > 0 ? action.username : undefined,
    );
  }

  forgetGuest(webContentsId: number): void {
    this.attempts.delete(webContentsId);
    this.usernames.delete(webContentsId);
  }

  forgetTab(tabId: string): void {
    this.promptsByTab.delete(tabId);
    for (const [id, held] of this.actions) {
      if (held.tabId === tabId) this.actions.delete(id);
    }
    for (const [webContentsId, attempt] of this.attempts) {
      if (attempt.tabId === tabId) this.attempts.delete(webContentsId);
    }
    for (const [webContentsId, entry] of this.usernames) {
      if (entry.tabId === tabId) this.usernames.delete(webContentsId);
    }
  }

  private async offerRemember(attempt: Attempt): Promise<void> {
    const { dependencies } = this;
    const provider = providerForOrigin(attempt.origin);
    const username =
      attempt.username ||
      (provider === null ? null : dependencies.newestLiveIdentity(attempt.directory, provider)) ||
      "";
    // Without a name there is nothing to tell this login from another by.
    if (username.length === 0) return;
    const existing = (await dependencies.listCredentials()).find(
      (credential) =>
        (credential.kind ?? "password") === "password" &&
        credential.origin === attempt.origin &&
        (credential.username ?? "").toLowerCase() === username.toLowerCase(),
    );
    if (existing) {
      const stored = await dependencies.readSecret(existing.id, attempt.origin);
      if (stored === attempt.password) return;
    }
    this.addPrompt(
      attempt.tabId,
      {
        id: "",
        kind: "remember",
        origin: attempt.origin,
        username,
        update: existing !== undefined,
      },
      {
        kind: "remember",
        attempt: { ...attempt, username },
        existingId: existing?.id ?? null,
      },
    );
  }

  private async offerAccountOrSavedLogin(input: {
    readonly tabId: string;
    readonly directory: string;
    readonly origin: string;
    readonly hasPasswordField: boolean;
  }): Promise<void> {
    const { dependencies } = this;
    const provider = providerForOrigin(input.origin);
    const onProviderSignIn = provider !== null && isProviderSignInOrigin(input.origin);
    // An agent starts signed out and is given accounts from Settings, so a page
    // it happens to open does not offer it the person's.
    if (onProviderSignIn && dependencies.profileKindOf(input.directory) === "project") {
      const elsewhere = dependencies.findLiveElsewhere(input.directory, provider);
      if (elsewhere && !this.hasPrompt(input.tabId, "use-account")) {
        this.addPrompt(
          input.tabId,
          {
            id: "",
            kind: "use-account",
            provider,
            identity: elsewhere.identity,
            fromDirectory: elsewhere.directory,
            fromOwner: elsewhere.owner,
          },
          {
            kind: "use-account",
            provider,
            fromDirectory: elsewhere.directory,
            toDirectory: input.directory,
          },
        );
        return;
      }
    } else {
      this.dropPromptsOfKind(input.tabId, "use-account");
    }
    if (!input.hasPasswordField) {
      this.dropPromptsOfKind(input.tabId, "fill-saved");
      return;
    }
    const exactMatches = (await dependencies.listCredentialsForOrigin(input.origin)).filter(
      (credential) => (credential.kind ?? "password") === "password",
    );
    const seenIds = new Set(exactMatches.map((credential) => credential.id));
    const sameSiteMatches = (await dependencies.listCredentials()).filter(
      (credential) =>
        !seenIds.has(credential.id) &&
        (credential.kind ?? "password") === "password" &&
        isSameCredentialSite(input.origin, credential.origin),
    );
    const savedPasswords = [...exactMatches, ...sameSiteMatches];
    const first = savedPasswords[0];
    if (!first) {
      this.dropPromptsOfKind(input.tabId, "fill-saved");
      return;
    }
    const existingFill = (this.promptsByTab.get(input.tabId) ?? []).find(
      (prompt): prompt is PreviewAccountPrompt & { kind: "fill-saved" } =>
        prompt.kind === "fill-saved",
    );
    const existingIds =
      existingFill === undefined
        ? null
        : existingFill.choices && existingFill.choices.length > 0
          ? existingFill.choices.map((choice) => choice.credentialId)
          : [existingFill.credentialId];
    const nextIds = savedPasswords.map((credential) => credential.id);
    if (
      existingFill !== undefined &&
      existingFill.origin === input.origin &&
      existingIds !== null &&
      existingIds.length === nextIds.length &&
      existingIds.every((id, index) => id === nextIds[index])
    ) {
      return;
    }
    if (savedPasswords.length === 1) {
      this.addPrompt(
        input.tabId,
        {
          id: "",
          kind: "fill-saved",
          credentialId: first.id,
          origin: input.origin,
          username: first.username ?? "",
        },
        {
          kind: "fill-saved",
          credentialId: first.id,
          origin: input.origin,
          credentialOrigin: first.origin,
          username: first.username ?? "",
        },
      );
      return;
    }
    const choices = savedPasswords.map((credential) => ({
      promptId: this.dependencies.newId(),
      credentialId: credential.id,
      username: credential.username ?? "",
      ...(credential.label ? { label: credential.label } : {}),
      credentialOrigin: credential.origin,
    }));
    const promptId = this.addPrompt(
      input.tabId,
      {
        id: "",
        kind: "fill-saved",
        credentialId: first.id,
        origin: input.origin,
        username: first.username ?? "",
        choices: choices.map(({ credentialOrigin: _credentialOrigin, ...choice }) => choice),
      },
      {
        kind: "fill-saved",
        credentialId: first.id,
        origin: input.origin,
        credentialOrigin: first.origin,
        username: first.username ?? "",
      },
    );
    for (const choice of choices) {
      this.actions.set(choice.promptId, {
        tabId: input.tabId,
        promptId,
        action: {
          kind: "fill-saved",
          credentialId: choice.credentialId,
          origin: input.origin,
          credentialOrigin: choice.credentialOrigin,
          username: choice.username,
        },
      });
    }
  }

  private hasPrompt(tabId: string, kind: PreviewAccountPrompt["kind"]): boolean {
    return (this.promptsByTab.get(tabId) ?? []).some((prompt) => prompt.kind === kind);
  }

  private clearActionsForPrompt(promptId: string): void {
    for (const [actionId, entry] of this.actions) {
      if (entry.promptId === promptId) this.actions.delete(actionId);
    }
  }

  private dropPromptsOfKind(tabId: string, kind: PreviewAccountPrompt["kind"]): void {
    const existing = this.promptsByTab.get(tabId);
    if (!existing || !existing.some((prompt) => prompt.kind === kind)) return;
    const next = existing.filter((prompt) => {
      if (prompt.kind !== kind) return true;
      this.clearActionsForPrompt(prompt.id);
      return false;
    });
    this.promptsByTab.set(tabId, next);
    this.dependencies.setPrompts(tabId, next);
  }

  private addPrompt(tabId: string, prompt: PreviewAccountPrompt, action: PromptAction): string {
    const id = this.dependencies.newId();
    const next = [
      // A newer question of the same kind replaces the last: one bar at a time.
      ...(this.promptsByTab.get(tabId) ?? []).filter((existing) => {
        if (existing.kind !== prompt.kind) return true;
        this.clearActionsForPrompt(existing.id);
        return false;
      }),
      { ...prompt, id },
    ];
    this.actions.set(id, { tabId, promptId: id, action });
    this.promptsByTab.set(tabId, next);
    this.dependencies.setPrompts(tabId, next);
    return id;
  }

  private dropPrompt(tabId: string, id: string): void {
    const next = (this.promptsByTab.get(tabId) ?? []).filter((prompt) => prompt.id !== id);
    this.promptsByTab.set(tabId, next);
    this.dependencies.setPrompts(tabId, next);
  }

  private loadNeverSites(): Promise<Set<string>> {
    if (this.neverSites !== null) return Promise.resolve(this.neverSites);
    if (this.neverSitesLoad !== null) return this.neverSitesLoad;
    this.neverSitesLoad = NodeFSP.readFile(this.dependencies.neverListPath, "utf8")
      .then((raw) => {
        const parsed = JSON.parse(raw) as unknown;
        const loaded = new Set(
          Array.isArray(parsed)
            ? parsed.filter((entry): entry is string => typeof entry === "string")
            : [],
        );
        this.neverSites = loaded;
        return loaded;
      })
      .catch(() => {
        const empty = new Set<string>();
        this.neverSites = empty;
        return empty;
      });
    return this.neverSitesLoad;
  }

  private async isNeverSite(origin: string): Promise<boolean> {
    return (await this.loadNeverSites()).has(origin);
  }

  private async addNeverSite(origin: string): Promise<void> {
    const sites = await this.loadNeverSites();
    sites.add(origin);
    const serialized = JSON.stringify([...sites]);
    const write = this.neverSitesWriteQueue.then(async () => {
      try {
        await NodeFSP.writeFile(this.dependencies.neverListPath, serialized, {
          mode: 0o600,
        });
      } catch (cause) {
        this.dependencies.onFailure("save never-remember list", cause);
      }
    });
    this.neverSitesWriteQueue = write;
    await write;
  }
}

function providerForOrigin(origin: string): PreviewAccountProvider | null {
  try {
    return providerForCookieDomain(new URL(origin).hostname);
  } catch {
    return null;
  }
}

/** Where each provider asks for a sign-in, as opposed to its ordinary pages. */
function isProviderSignInOrigin(origin: string): boolean {
  try {
    const { hostname } = new URL(origin);
    return (
      hostname === "accounts.google.com" ||
      hostname === "github.com" ||
      hostname === "login.microsoftonline.com" ||
      hostname === "login.live.com" ||
      hostname === "appleid.apple.com"
    );
  } catch {
    return false;
  }
}

function labelForOrigin(origin: string): string {
  try {
    return new URL(origin).hostname.replace(/^(www|accounts|login)\./, "");
  } catch {
    return origin;
  }
}
