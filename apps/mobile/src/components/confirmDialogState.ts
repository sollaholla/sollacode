export type ConfirmDialogRequest = {
  readonly title: string;
  readonly message?: string;
  readonly cancelText?: string;
  readonly confirmText: string;
  readonly destructive?: boolean;
  readonly onConfirm: () => void;
  readonly onCancel?: () => void;
};

export interface ConfirmDialogController {
  readonly register: (onChange: (request: ConfirmDialogRequest | null) => void) => () => void;
  readonly show: (request: ConfirmDialogRequest) => void;
  readonly confirm: () => void;
  readonly cancel: () => void;
  readonly current: () => ConfirmDialogRequest | null;
}

/**
 * Coordinates imperative confirm dialog requests so every caller's promise or
 * callback settles cleanly when a host is unmounted, displaced, or dismissed.
 */
export function createConfirmDialogController(): ConfirmDialogController {
  let listener: ((request: ConfirmDialogRequest | null) => void) | null = null;
  let activeRequest: ConfirmDialogRequest | null = null;

  const setActive = (next: ConfirmDialogRequest | null) => {
    activeRequest = next;
    listener?.(next);
  };

  return {
    register(onChange) {
      listener = onChange;
      return () => {
        if (listener === onChange) {
          listener = null;
        }
        const pending = activeRequest;
        activeRequest = null;
        pending?.onCancel?.();
      };
    },
    show(request) {
      if (listener === null) {
        request.onCancel?.();
        return;
      }
      const displaced = activeRequest;
      setActive(request);
      displaced?.onCancel?.();
    },
    confirm() {
      const current = activeRequest;
      if (current === null) return;
      setActive(null);
      current.onConfirm();
    },
    cancel() {
      const current = activeRequest;
      if (current === null) return;
      setActive(null);
      current.onCancel?.();
    },
    current() {
      return activeRequest;
    },
  };
}

export const defaultConfirmDialogController = createConfirmDialogController();
