import { Link, useLocation } from 'react-router-dom'
import { ErrorState } from '../components/ui/ErrorState'

/** An address inside the app that leads nowhere */
export default function NotFoundPage() {
  const { pathname } = useLocation()
  return (
    <ErrorState
      tone="lost"
      title="There is no page here"
      message={pathname}
      action={<Link to="/dashboard" className="btn btn-primary btn-md px-4 py-2 text-sm">Back to overview</Link>}
    />
  )
}
