import { Component, type ErrorInfo, type ReactNode } from 'react';
import { ErrorPage } from './error_page';

interface Props {
  children: ReactNode;
  /** Called with every error the boundary catches, for logging. */
  onError?: (error: unknown, info: ErrorInfo) => void;
}

interface State {
  error: unknown;
  failed: boolean;
}

/** Catches render errors anywhere below it; Retry renders the subtree again. */
export class ErrorBoundary extends Component<Props, State> {
  override state: State = { error: undefined, failed: false };

  static getDerivedStateFromError(error: unknown): State {
    return { error, failed: true };
  }

  override componentDidCatch(error: unknown, info: ErrorInfo): void {
    this.props.onError?.(error, info);
  }

  private readonly retry = (): void => {
    this.setState({ error: undefined, failed: false });
  };

  override render(): ReactNode {
    if (this.state.failed) {
      return <ErrorPage error={this.state.error} onRetry={this.retry} layout="page" />;
    }
    return this.props.children;
  }
}
