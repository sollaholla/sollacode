export function shouldHoldComposerSend(input: {
  readonly wouldStopBackgroundTasks: boolean;
  readonly hasSendableContent: boolean;
  readonly sendNow: boolean;
}): boolean {
  if (!input.wouldStopBackgroundTasks) return false;
  if (!input.hasSendableContent) return false;
  return !input.sendNow;
}
