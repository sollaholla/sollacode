import { Component, type ErrorInfo, type ReactNode } from "react";

export interface RenderErrorBoundaryProps {
  readonly children: ReactNode;
  readonly fallback: ReactNode;
  /** Changing this key clears any caught error state so switching tabs, files, or threads recovers. */
  readonly resetKey?: string | number | null;
}

interface RenderErrorBoundaryState {
  readonly failed: boolean;
  readonly lastResetKey: string | number | null | undefined;
}

export class RenderErrorBoundary extends Component<
  RenderErrorBoundaryProps,
  RenderErrorBoundaryState
> {
  override state: RenderErrorBoundaryState = {
    failed: false,
    lastResetKey: this.props.resetKey,
  };

  static getDerivedStateFromError(): Partial<RenderErrorBoundaryState> {
    return { failed: true };
  }

  static getDerivedStateFromProps(
    nextProps: RenderErrorBoundaryProps,
    prevState: RenderErrorBoundaryState,
  ): RenderErrorBoundaryState | null {
    if (prevState.lastResetKey === nextProps.resetKey) {
      return null;
    }
    return {
      failed: false,
      lastResetKey: nextProps.resetKey,
    };
  }

  override componentDidCatch(error: Error, errorInfo: ErrorInfo): void {
    console.error(
      "[RenderErrorBoundary] Caught surface render error",
      error,
      errorInfo.componentStack,
    );
  }

  override render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}
