import React from 'react';

interface ErrorBoundaryProps {
  label?: string;
  children: React.ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, message: '' };
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { hasError: true, message: error?.message || 'Unexpected render error' };
  }

  componentDidCatch(error: Error) {
    console.error(`[TokenBoard ErrorBoundary${this.props.label ? `:${this.props.label}` : ''}]`, error);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div
          className="card"
          style={{
            padding: '20px 18px',
            marginBottom: 14,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            borderColor: 'var(--negative)',
          }}
        >
          <div>
            <div style={{ fontWeight: 600, fontSize: 13, color: 'var(--negative)' }}>
              {this.props.label ? `${this.props.label} encountered a display error` : 'Display error recovered'}
            </div>
            <div style={{ fontSize: 11.5, color: 'var(--text-3)', marginTop: 2 }}>{this.state.message}</div>
          </div>
          <button
            type="button"
            className="ctrl-btn"
            onClick={() => this.setState({ hasError: false, message: '' })}
          >
            Recover
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}
