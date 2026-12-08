import {
  CONTACT_CHANGE_APPROVE_CHOICE,
  CONTACT_CHANGE_DENY_CHOICE,
  contactChangeDisplayFields,
  type ContactChangeRequest,
} from "@t3tools/shared/contactChangeRequest";
import {
  formatRedactedSensitivePlaceholder,
  redactSensitiveTextInline,
} from "@t3tools/shared/sensitiveTextRedaction";
import { EyeIcon, EyeOffIcon, ShieldAlertIcon, UserPenIcon, UserPlusIcon } from "lucide-react";
import { useState } from "react";
import { cn } from "~/lib/utils";
import { NotificationPreview } from "../NotificationPreview";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

export interface ContactChangeApprovalCardProps {
  readonly request: ContactChangeRequest;
  readonly questionId: string;
  readonly isResponding: boolean;
  readonly onRespond: (answers: Record<string, string>) => void;
  /** Optional subtitle identifying which thread/agent recommended the change (dialog view). */
  readonly sourceLabel?: string | null;
  readonly className?: string;
}

/**
 * Privacy-blurred approval UI for an agent's contact add/update suggestion.
 * The contact's name and non-sensitive reason are shown directly, while every
 * personal field is blurred by default until the user clicks and confirms Reveal.
 */
export function ContactChangeApprovalCard(props: ContactChangeApprovalCardProps) {
  const { request, questionId, isResponding, onRespond, sourceLabel, className } = props;
  const [revealed, setRevealed] = useState(false);
  const [confirmingReveal, setConfirmingReveal] = useState(false);
  const [correction, setCorrection] = useState("");

  const fields = contactChangeDisplayFields(request);
  const sensitiveFields = fields.filter((field) => field.sensitive);
  const nicknameField = fields.find((field) => field.key === "nickname");
  const isUpdate = request.action === "update";

  const requestReveal = () => {
    if (revealed) return;
    setConfirmingReveal(true);
  };

  return (
    <div data-testid="contact-change-approval-card" className={cn("min-w-0 space-y-3", className)}>
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="inline-flex items-center gap-1.5 rounded-full border border-[var(--gold-line)] bg-[var(--gold-tint-strong)] px-2.5 py-0.5 text-[11px] font-semibold tracking-wide text-amber-800 uppercase dark:text-[var(--gold-500)]">
            {isUpdate ? (
              <UserPenIcon className="size-3" aria-hidden />
            ) : (
              <UserPlusIcon className="size-3" aria-hidden />
            )}
            {isUpdate ? "Update Contact" : "New Contact"}
          </span>
          {sourceLabel ? (
            <span className="truncate text-xs text-muted-foreground">{sourceLabel}</span>
          ) : null}
          {isResponding ? (
            <span className="text-[11px] font-medium text-primary" aria-live="polite">
              Saving…
            </span>
          ) : null}
        </div>
        {sensitiveFields.length > 0 ? (
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={() => {
              if (revealed) {
                setRevealed(false);
                setConfirmingReveal(false);
              } else {
                requestReveal();
              }
            }}
          >
            {revealed ? (
              <>
                <EyeOffIcon className="size-3" aria-hidden />
                Hide
              </>
            ) : (
              <>
                <EyeIcon className="size-3" aria-hidden />
                Reveal details
              </>
            )}
          </Button>
        ) : null}
      </div>

      <div className="space-y-1">
        <p className="text-base font-semibold tracking-tight text-foreground">
          {request.displayName}
        </p>
        {nicknameField ? (
          <p className="text-xs text-muted-foreground">Nickname: {nicknameField.value}</p>
        ) : null}
        <NotificationPreview
          text={redactSensitiveTextInline(request.reason)}
          expanded
          className="mt-0 text-sm leading-relaxed text-muted-foreground"
          contentClassName="space-y-1"
        />
      </div>

      {confirmingReveal && !revealed ? (
        <div
          role="region"
          aria-label="Confirm reveal personal details"
          data-testid="contact-change-reveal-confirm"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--gold-line)] bg-[var(--gold-tint-strong)]/60 px-3 py-2.5"
        >
          <span className="flex items-center gap-2 text-xs font-medium text-foreground">
            <ShieldAlertIcon
              className="size-3.5 shrink-0 text-amber-800 dark:text-[var(--gold-500)]"
              aria-hidden
            />
            Reveal personal details for {request.displayName}?
          </span>
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => setConfirmingReveal(false)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              size="xs"
              onClick={() => {
                setRevealed(true);
                setConfirmingReveal(false);
              }}
            >
              Reveal
            </Button>
          </div>
        </div>
      ) : null}

      {sensitiveFields.length > 0 ? (
        <div className="rounded-xl border border-border/60 bg-background/55 px-3 py-2">
          <dl className="divide-y divide-border/40">
            {sensitiveFields.map((field) => (
              <div key={field.key} className="flex items-start justify-between gap-3 py-1.5">
                <dt className="shrink-0 text-xs font-medium text-muted-foreground">
                  {field.label}
                </dt>
                <dd className="min-w-0 flex-1 text-right">
                  {revealed ? (
                    <div
                      data-testid={`contact-field-value-${field.key}`}
                      className="flex flex-col items-end gap-0.5 text-xs"
                    >
                      {field.previousValue ? (
                        <span className="text-muted-foreground/70 line-through break-words">
                          {field.previousValue}
                        </span>
                      ) : null}
                      <span className="font-medium text-foreground break-words">{field.value}</span>
                    </div>
                  ) : (
                    <button
                      type="button"
                      data-testid={`contact-field-blurred-${field.key}`}
                      aria-label={`Reveal hidden ${field.label.toLowerCase()}`}
                      onClick={requestReveal}
                      className="group inline-flex min-h-6 min-w-6 max-w-full cursor-pointer items-center justify-end rounded px-1.5 py-0.5 text-right outline-none transition-colors hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <span
                        aria-hidden
                        className="truncate text-xs font-medium text-foreground blur-[6px] select-none"
                      >
                        {formatRedactedSensitivePlaceholder(field.value)}
                      </span>
                    </button>
                  )}
                </dd>
              </div>
            ))}
          </dl>
          {!revealed ? (
            <p className="mt-1 border-t border-border/40 pt-1.5 text-[11px] text-muted-foreground/75">
              Personal info is blurred by default. Click any blurred field to reveal.
            </p>
          ) : null}
        </div>
      ) : null}

      <Input
        value={correction}
        disabled={isResponding}
        onChange={(event) => setCorrection(event.target.value)}
        placeholder="Optional note or correction for the agent…"
        aria-label="Optional note or correction for the agent"
        className="text-base sm:h-8 sm:text-xs"
      />

      <div className="flex flex-wrap items-center justify-end gap-2 pt-0.5">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={isResponding}
          onClick={() =>
            onRespond({
              [questionId]: correction.trim() || CONTACT_CHANGE_DENY_CHOICE,
            })
          }
        >
          {correction.trim().length > 0 ? "Send correction" : "Decline"}
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={isResponding}
          onClick={() =>
            onRespond({
              [questionId]: CONTACT_CHANGE_APPROVE_CHOICE,
            })
          }
        >
          {isResponding ? "Saving…" : isUpdate ? "Approve & Update" : "Approve & Save"}
        </Button>
      </div>
    </div>
  );
}
