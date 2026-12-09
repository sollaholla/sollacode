/** Visible alongside the editor whenever sending requires a correction. */
export function ComposerValidationMessage({
  id,
  reason,
  promptTooLong,
}: {
  id: string;
  reason: string | null;
  promptTooLong: boolean;
}) {
  if (!reason) return null;
  return (
    // Inside the composer's outline, which wraps the whole form: with no inset
    // of its own this line sat on the outline's top edge (2026-12-09).
    <p
      id={id}
      role="status"
      className="px-4 pt-2.5 pb-0.5 text-xs leading-relaxed text-muted-foreground"
    >
      {reason}
      {promptTooLong ? ". Shorten your message or split it into smaller messages." : null}
    </p>
  );
}
