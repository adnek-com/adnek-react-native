import { Component, type ReactNode } from 'react';
import { Adnek } from './adnek';

export interface AdnekErrorBoundaryProps {
  children?: ReactNode;
  /** Shown instead of the children after a render error; a function gets the error and a reset callback. */
  fallback?: ReactNode | ((error: unknown, reset: () => void) => ReactNode);
}

interface State {
  failed: boolean;
  error: unknown;
}

/** Reports render errors of its children as non-fatal exceptions and shows `fallback` (default: nothing) instead. */
export class AdnekErrorBoundary extends Component<AdnekErrorBoundaryProps, State> {
  override state: State = { failed: false, error: undefined };

  static getDerivedStateFromError(error: unknown): State {
    return { failed: true, error };
  }

  override componentDidCatch(error: unknown): void {
    Adnek.trackException(error, { fatal: false });
  }

  reset = (): void => this.setState({ failed: false, error: undefined });

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    const f = this.props.fallback;
    return typeof f === 'function' ? f(this.state.error, this.reset) : (f ?? null);
  }
}
