import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  VIBE_OWNER_ATTESTATION_NOTE_MAX_LENGTH,
  type EnvironmentId,
  type VibeItem,
  type VibeOwnerCriterion,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/unstable/reactivity";
import { CheckIcon } from "lucide-react";
import { useId, useMemo, useState } from "react";

import { vibeEnvironment } from "../../state/vibe";
import { useAtomCommand } from "../../state/use-atom-command";
import { RedactedInlineText } from "../settings/RedactedSensitiveText";
import { Button } from "../ui/button";
import { usePendingActionGuard } from "./usePendingActionGuard";
import { Textarea } from "../ui/textarea";
import { VIBE_TEXTAREA_CLASS } from "./vibeFieldStyles";

const attestedAtFormat = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

/**
 * The owner's attestation controls for an item whose review passed with only
 * `[owner]` acceptance criteria left. Each criterion takes a short note on
 * what the owner ran and the result; the last one sends the item on.
 */
export function VibeOwnerAttestation({
  environmentId,
  itemId,
}: {
  readonly environmentId: EnvironmentId;
  readonly itemId: VibeItem["itemId"];
}) {
  const detailAtom = useMemo(
    () => vibeEnvironment.itemDetail({ environmentId, input: { itemId } }),
    [environmentId, itemId],
  );
  const detail = useAtomValue(detailAtom);
  const refreshDetail = useAtomRefresh(detailAtom);
  const loaded = Option.getOrNull(AsyncResult.value(detail))?.ownerCriteria ?? null;
  const scopeKey = `${environmentId}:${itemId}`;
  // The attest reply bridges the brief refresh gap; any newer detail load takes precedence.
  const [latest, setLatest] = useState<{
    readonly scopeKey: string;
    readonly baseLoaded: ReadonlyArray<VibeOwnerCriterion> | null;
    readonly criteria: ReadonlyArray<VibeOwnerCriterion>;
  } | null>(null);
  const criteria =
    latest?.scopeKey === scopeKey && latest.baseLoaded === loaded ? latest.criteria : loaded;

  if (criteria === null) {
    return AsyncResult.isFailure(detail) ? (
      <p role="alert" className="text-destructive">
        Could not load the owner criteria. Reopen the item to try again.
      </p>
    ) : (
      <p className="text-muted-foreground">Loading owner criteria…</p>
    );
  }
  if (criteria.length === 0) return null;
  return (
    <section aria-label="Owner attestation" className="space-y-2">
      <p className="leading-relaxed text-foreground">
        Verify each criterion yourself, then attest it with what you ran and the result. A new
        commit clears every attestation.
      </p>
      <ul className="space-y-2">
        {criteria.map((criterion) => (
          <OwnerCriterionRow
            key={`${scopeKey}:${criterion.criterion}`}
            environmentId={environmentId}
            itemId={itemId}
            criterion={criterion}
            onAttested={(next) => {
              setLatest({ scopeKey, baseLoaded: loaded, criteria: next });
              refreshDetail();
            }}
          />
        ))}
      </ul>
    </section>
  );
}

function OwnerCriterionRow({
  environmentId,
  itemId,
  criterion,
  onAttested,
}: {
  readonly environmentId: EnvironmentId;
  readonly itemId: VibeItem["itemId"];
  readonly criterion: VibeOwnerCriterion;
  readonly onAttested: (criteria: ReadonlyArray<VibeOwnerCriterion>) => void;
}) {
  const noteId = useId();
  const errorId = useId();
  const [note, setNote] = useState("");
  const attestGuard = usePendingActionGuard();
  const busy = attestGuard.isPending("attest");
  const [error, setError] = useState<string | null>(null);
  const attest = useAtomCommand(vibeEnvironment.attestCriterion, { reportFailure: false });
  const attestation = criterion.attestation;
  const trimmed = note.trim();

  async function handleAttest() {
    if (!trimmed) return;
    await attestGuard.run("attest", async () => {
      setError(null);
      const result = await attest({
        environmentId,
        input: { itemId, criterion: criterion.criterion, note: trimmed },
      });
      if (result._tag === "Failure") {
        const failure = squashAtomCommandFailure(result);
        setError(
          failure instanceof Error && failure.message.trim().length > 0
            ? failure.message
            : `Could not attest ${criterion.criterion}.`,
        );
        return;
      }
      setNote("");
      onAttested(result.value.ownerCriteria);
    });
  }

  return (
    <li className="min-w-0 space-y-1.5 rounded-md border border-border bg-background/60 p-2">
      <p className="min-w-0 break-words leading-snug text-foreground">
        <span className="mr-1.5 font-mono font-medium">{criterion.criterion}</span>
        {criterion.text}
      </p>
      {attestation ? (
        <div className="flex min-w-0 items-start gap-1.5 text-muted-foreground">
          <CheckIcon
            aria-hidden="true"
            className="mt-0.5 size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400"
          />
          <p className="min-w-0 break-words leading-snug">
            <span className="font-medium text-foreground">Attested</span> by{" "}
            <RedactedInlineText text={attestation.attestedBy} /> ·{" "}
            <time dateTime={attestation.attestedAt}>
              {attestedAtFormat.format(new Date(attestation.attestedAt))}
            </time>{" "}
            · <span className="font-mono">{attestation.commit.slice(0, 12)}</span>
            <br />
            <RedactedInlineText text={attestation.note} />
          </p>
        </div>
      ) : (
        <form
          className="space-y-1.5"
          onSubmit={(event) => {
            event.preventDefault();
            void handleAttest();
          }}
        >
          <label htmlFor={noteId} className="block text-muted-foreground">
            What you ran and the result
          </label>
          <Textarea
            id={noteId}
            size="sm"
            rows={2}
            textareaClassName={VIBE_TEXTAREA_CLASS}
            value={note}
            maxLength={VIBE_OWNER_ATTESTATION_NOTE_MAX_LENGTH}
            disabled={busy}
            aria-invalid={error !== null}
            aria-describedby={error !== null ? errorId : undefined}
            placeholder="For example: ran the level on my machine; frame time stayed under 16 ms."
            onChange={(event) => setNote(event.target.value)}
          />
          <Button type="submit" size="xs" disabled={!trimmed || busy}>
            {busy ? "Attesting…" : `Attest ${criterion.criterion}`}
          </Button>
          {error !== null ? (
            <p id={errorId} role="alert" className="text-destructive">
              {error}
            </p>
          ) : null}
        </form>
      )}
    </li>
  );
}
