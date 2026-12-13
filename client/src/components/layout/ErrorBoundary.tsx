import { Component, type ErrorInfo, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { Button } from '../ui/Button'
import { ErrorState } from '../ui/ErrorState'

/**
 * Catches a page that throws while rendering, so the navigation stays usable
 * and the person is told instead of being left with a blank screen. Moving to
 * another page (a new `resetKey`) clears it.
 */
export class ErrorBoundary extends Component<{ resetKey: string; children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null }

  static getDerivedStateFromError(error: Error) {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('Page crashed', error, info.componentStack)
  }

  componentDidUpdate(prev: { resetKey: string }) {
    if (this.state.error && prev.resetKey !== this.props.resetKey) this.setState({ error: null })
  }

  render() {
    if (!this.state.error) return this.props.children
    return (
      <ErrorState
        title="This page fell over"
        message={this.state.error.message || 'An unexpected error'}
        action={
          <>
            <Button size="sm" onClick={() => window.location.reload()}>Reload the page</Button>
            <Link to="/dashboard" className="btn btn-outline btn-sm px-3 py-1.5 text-[13px] leading-5">Back to overview</Link>
          </>
        }
      />
    )
  }
}
