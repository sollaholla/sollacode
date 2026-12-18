import { Component, type ReactNode } from "react";
import { Text, type StyleProp, type TextStyle } from "react-native";

export interface MarkdownErrorBoundaryProps {
  readonly children: ReactNode;
  readonly fallbackText: string;
  readonly fallbackStyle?: StyleProp<TextStyle>;
  readonly selectable?: boolean;
}

interface MarkdownErrorBoundaryState {
  readonly hasError: boolean;
  readonly failedText: string;
}

/**
 * Isolates unexpected markdown parser or native-renderer failures inside a
 * single message or preview so malformed content degrades to plain text
 * instead of crashing the thread view.
 */
export class MarkdownErrorBoundary extends Component<
  MarkdownErrorBoundaryProps,
  MarkdownErrorBoundaryState
> {
  override state: MarkdownErrorBoundaryState = {
    hasError: false,
    failedText: this.props.fallbackText,
  };

  static getDerivedStateFromError(): Partial<MarkdownErrorBoundaryState> {
    return { hasError: true };
  }

  static getDerivedStateFromProps(
    nextProps: MarkdownErrorBoundaryProps,
    prevState: MarkdownErrorBoundaryState,
  ): MarkdownErrorBoundaryState | null {
    if (prevState.failedText === nextProps.fallbackText) {
      return null;
    }
    return {
      hasError: false,
      failedText: nextProps.fallbackText,
    };
  }

  override render(): ReactNode {
    if (this.state.hasError) {
      return (
        <Text selectable={this.props.selectable ?? true} style={this.props.fallbackStyle}>
          {this.props.fallbackText}
        </Text>
      );
    }
    return this.props.children;
  }
}
