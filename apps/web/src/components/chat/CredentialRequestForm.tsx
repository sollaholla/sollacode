import {
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { credentialRequestSaveInput } from "@t3tools/client-runtime/preview/credential-form";
import { type EnvironmentId } from "@t3tools/contracts";
import {
  CREDENTIAL_PASSKEYS_ON_ANSWER,
  CREDENTIAL_REQUEST_QUESTION_ID,
  credentialProvidedAnswers,
  credentialRequestSiteName,
  credentialUsernameAnswers,
  type CredentialRequest,
} from "@t3tools/shared/credentialRequest";
import { useState, type KeyboardEvent } from "react";

import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { Input } from "~/components/ui/input";
import { Switch } from "~/components/ui/switch";
import { previewEnvironment } from "~/state/preview";
import { useAtomCommand } from "~/state/use-atom-command";

function settled<A, E>(result: AtomCommandResult<A, E>): A {
  if (result._tag === "Failure") throw squashAtomCommandFailure(result);
  return result.value;
}

/** What the person is told beside a username-only field, word for word. */
export const USERNAME_ONLY_NOTICE = "This is for username only. Do not enter your password here.";

/**
 * Collects a login for the site an agent is signing in to. The secret goes
 * straight to the desktop vault and stays only in this component's state until
 * then; what reaches the thread is the opaque id of the entry it became.
 *
 * A username-only request reaches the agent as plain text unless the person
 * turns on Protected, which files it in the vault as a code the agent fills
 * without seeing.
 */
export function CredentialRequestForm({
  request,
  environmentId,
  disabled,
  onProvided,
}: {
  request: CredentialRequest & { readonly mode: "password" | "code" | "username" };
  environmentId: EnvironmentId;
  disabled: boolean;
  onProvided: (answers: Record<string, string>) => void;
}) {
  if (request.mode === "username") {
    return (
      <UsernameRequestForm
        request={request}
        environmentId={environmentId}
        disabled={disabled}
        onProvided={onProvided}
      />
    );
  }
  return (
    <SecretRequestForm
      request={{ ...request, mode: request.mode }}
      environmentId={environmentId}
      disabled={disabled}
      onProvided={onProvided}
    />
  );
}

function UsernameRequestForm({
  request,
  environmentId,
  disabled,
  onProvided,
}: {
  request: Extract<CredentialRequest, { readonly origin: string }>;
  environmentId: EnvironmentId;
  disabled: boolean;
  onProvided: (answers: Record<string, string>) => void;
}) {
  const saveCredential = useAtomCommand(previewEnvironment.saveCredential, {
    reportFailure: false,
  });
  const [username, setUsername] = useState(request.usernameHint ?? "");
  const [protect, setProtect] = useState(false);
  const [save, setSave] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const site = credentialRequestSiteName(request.origin);
  const value = username.trim();
  // A protected username is its own kind of vault entry, never mistaken for
  // a saved PIN, and it fills only username and email boxes.
  const protectedInput = credentialRequestSaveInput({
    origin: request.origin,
    kind: "username",
    username: "",
    secret: value,
    save,
  });
  const canSubmit =
    value.length > 0 && !saving && !disabled && (!protect || protectedInput !== null);

  const submit = async () => {
    if (!canSubmit) return;
    if (!protect) {
      onProvided(credentialUsernameAnswers(value));
      return;
    }
    if (protectedInput === null) return;
    setSaving(true);
    setError(null);
    try {
      const saved = settled(await saveCredential({ environmentId, input: protectedInput }));
      setUsername("");
      onProvided(credentialProvidedAnswers({ credentialId: saved.id, saved: save }));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The username could not be stored.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="mt-3 space-y-2">
      <p className="text-xs font-medium text-warning">{USERNAME_ONLY_NOTICE}</p>
      <Input
        aria-label={`Username for ${site}`}
        type={protect ? "password" : "text"}
        placeholder="Username or email"
        autoComplete="off"
        autoCapitalize="none"
        spellCheck={false}
        value={username}
        disabled={saving || disabled}
        onChange={(event) => setUsername(event.target.value)}
        onKeyDown={(event) => {
          // The card sits inside the composer's form, where Enter would send the composer.
          if (event.key !== "Enter") return;
          event.preventDefault();
          event.stopPropagation();
          void submit();
        }}
      />
      <label className="flex w-fit cursor-pointer items-center gap-2 text-xs text-foreground select-none">
        <Switch
          checked={protect}
          onCheckedChange={(checked) => setProtect(Boolean(checked))}
          disabled={saving || disabled}
          aria-label="Protected"
        />
        Protected
      </label>
      {protect ? (
        <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
          <Checkbox checked={save} onCheckedChange={setSave} disabled={saving || disabled} />
          Save for {site}
        </label>
      ) : null}
      <p className="text-xs text-muted-foreground/70">
        {protect
          ? save
            ? "Stored encrypted on this computer and filled only on this exact site. The agent never sees it."
            : "Kept encrypted in memory for up to an hour for this sign-in, then forgotten. The agent never sees it."
          : "The agent reads your username in this chat. Turn on Protected to keep it encrypted instead."}
      </p>
      {error ? (
        <p role="alert" className="text-xs text-destructive-foreground">
          {error}
        </p>
      ) : null}
      <Button size="sm" disabled={!canSubmit} onClick={() => void submit()} type="button">
        {saving ? "Storing…" : "Continue"}
      </Button>
    </div>
  );
}

function SecretRequestForm({
  request,
  environmentId,
  disabled,
  onProvided,
}: {
  request: CredentialRequest & { readonly mode: "password" | "code" };
  environmentId: EnvironmentId;
  disabled: boolean;
  onProvided: (answers: Record<string, string>) => void;
}) {
  const saveCredential = useAtomCommand(previewEnvironment.saveCredential, {
    reportFailure: false,
  });
  const [username, setUsername] = useState(request.usernameHint ?? "");
  const [secret, setSecret] = useState("");
  const [save, setSave] = useState(request.mode === "password");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const site = credentialRequestSiteName(request.origin);
  const isCode = request.mode === "code";
  const input = credentialRequestSaveInput({
    origin: request.origin,
    kind: request.mode,
    username,
    secret,
    save,
  });
  const canSubmit = input !== null && !saving && !disabled;

  const submit = async () => {
    if (!canSubmit) return;
    setSaving(true);
    setError(null);
    try {
      const saved = settled(await saveCredential({ environmentId, input }));
      setSecret("");
      onProvided(credentialProvidedAnswers({ credentialId: saved.id, saved: save }));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The login could not be stored.");
    } finally {
      setSaving(false);
    }
  };

  // The card sits inside the composer's form, where Enter would send the composer.
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    event.stopPropagation();
    void submit();
  };

  return (
    <div className="mt-3 space-y-2">
      {isCode ? null : (
        <Input
          aria-label={`Username for ${site}`}
          placeholder="Username or email"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          value={username}
          disabled={saving || disabled}
          onChange={(event) => setUsername(event.target.value)}
          onKeyDown={onKeyDown}
        />
      )}
      <Input
        aria-label={`${isCode ? "Code" : "Password"} for ${site}`}
        type="password"
        placeholder={isCode ? "PIN or code" : "Password"}
        autoComplete="off"
        value={secret}
        disabled={saving || disabled}
        onChange={(event) => setSecret(event.target.value)}
        onKeyDown={onKeyDown}
      />
      <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
        <Checkbox checked={save} onCheckedChange={setSave} disabled={saving || disabled} />
        Save for {site}
      </label>
      <p className="text-xs text-muted-foreground/70">
        {save
          ? "Stored encrypted on this computer and filled only on this exact site. The agent never sees it."
          : "Kept in memory for up to an hour for this sign-in, then forgotten. The agent never sees it."}
      </p>
      {error ? (
        <p role="alert" className="text-xs text-destructive-foreground">
          {error}
        </p>
      ) : null}
      <Button size="sm" disabled={!canSubmit} onClick={() => void submit()} type="button">
        {saving ? "Storing…" : "Continue"}
      </Button>
    </div>
  );
}

/** Turns on passkeys for the site an agent's page wants one on, then tells the agent. */
export function PasskeyRequestAction({
  origin,
  environmentId,
  disabled,
  onTurnedOn,
}: {
  origin: string;
  environmentId: EnvironmentId;
  disabled: boolean;
  onTurnedOn: (answers: Record<string, string>) => void;
}) {
  const setSite = useAtomCommand(previewEnvironment.passkeysSetSite, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const turnOn = async () => {
    setBusy(true);
    setError(null);
    try {
      settled(await setSite({ environmentId, input: { site: origin, enabled: true } }));
      onTurnedOn({ [CREDENTIAL_REQUEST_QUESTION_ID]: CREDENTIAL_PASSKEYS_ON_ANSWER });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Passkeys could not be turned on.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mt-3 space-y-2">
      {error ? (
        <p role="alert" className="text-xs text-destructive-foreground">
          {error}
        </p>
      ) : null}
      <Button size="sm" disabled={busy || disabled} onClick={() => void turnOn()} type="button">
        {busy ? "Turning on…" : `Use passkeys on ${credentialRequestSiteName(origin)}`}
      </Button>
    </div>
  );
}
