export {
  formatRedactedSensitivePlaceholder,
  isSensitiveRemoteUrl,
  resolveRemoteProjectDisplayPresentation,
} from "@t3tools/shared/sensitiveTextRedaction";

/**
 * Tracks confirmation-dialog generations so a delayed confirmation callback
 * cannot reveal a replacement value after the sensitive prop changes or the
 * component unmounts.
 */
export function createRevealGenerationGuard() {
  let generation = 0;
  return {
    begin(): number {
      generation += 1;
      return generation;
    },
    invalidate(): void {
      generation += 1;
    },
    isCurrent(token: number): boolean {
      return generation === token;
    },
  };
}
