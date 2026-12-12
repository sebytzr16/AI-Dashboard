import { AlertTriangle } from 'lucide-react';
import { Component } from 'react';
import type { ErrorInfo, ReactNode } from 'react';
import { redact } from '../../lib/redact';

export interface ErrorBoundaryProps {
  children: ReactNode;
  /**
   * `'panel'` renders the compact card in place (per-screen boundaries).
   * `'screen'` centers it in a full-height surface (the top-level boundary).
   */
  variant?: 'panel' | 'screen';
}

interface ErrorBoundaryState {
  error: unknown;
  hasError: boolean;
  componentStack: string | null;
  copyState: 'idle' | 'copied' | 'failed';
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return redact(error.message.trim() || error.name || 'Unknown error');
  if (typeof error === 'string') return redact(error.trim() || 'Unknown error');
  return 'Unknown error';
}

/**
 * Catches render errors below it and shows a small recovery card, so one broken panel
 * cannot take down the rest of the dashboard. Reload remounts the children; Copy details
 * puts only the message and React component stack on the clipboard.
 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null, hasError: false, componentStack: null, copyState: 'idle' };

  static getDerivedStateFromError(error: unknown): Partial<ErrorBoundaryState> {
    return { error, hasError: true, componentStack: null, copyState: 'idle' };
  }

  componentDidCatch(_error: Error, info: ErrorInfo): void {
    this.setState({ componentStack: info.componentStack?.trim() || null });
  }

  private reload = (): void => {
    this.setState({ error: null, hasError: false, componentStack: null, copyState: 'idle' });
  };

  private copyDetails = async (): Promise<void> => {
    const { error, componentStack } = this.state;
    if (!this.state.hasError) return;
    const details = [messageOf(error), componentStack].filter(Boolean).join('\n\n');
    try {
      if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
      await navigator.clipboard.writeText(details);
      this.setState({ copyState: 'copied' });
    } catch {
      this.setState({ copyState: 'failed' });
    }
  };

  private renderFallback(): ReactNode {
    const { error, copyState } = this.state;
    return (
      <div className="error-card" role="alert">
        <div className="error-card-head">
          <AlertTriangle size={18} aria-hidden="true" />
          <h2 className="error-card-title">This panel failed</h2>
        </div>
        <p className="error-card-message">The rest of the dashboard keeps working.</p>
        <p className="error-card-detail">{messageOf(error)}</p>
        <div className="row">
          <button type="button" className="btn btn-quiet" onClick={this.reload}>Reload panel</button>
          <button type="button" className="btn btn-quiet" onClick={() => void this.copyDetails()}>Copy details</button>
        </div>
        {copyState === 'copied' ? <p className="xs" role="status">Copied details</p> : null}
        {copyState === 'failed' ? <p className="xs" role="status">Clipboard unavailable</p> : null}
      </div>
    );
  }

  render(): ReactNode {
    if (!this.state.hasError) return this.props.children;
    const fallback = this.renderFallback();
    return this.props.variant === 'screen' ? <div className="error-screen">{fallback}</div> : fallback;
  }
}
