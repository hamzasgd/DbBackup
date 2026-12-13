import { useNavigate } from 'react-router-dom'
import { Plus } from 'lucide-react'
import { Card, CardContent } from '../../components/ui/Card'
import { Button } from '../../components/ui/Button'
import { Skeleton, TableSkeleton } from '../../components/ui/Skeleton'
import { Mascot } from '../../components/layout/Mascot'
import { useTheme } from '../../store/theme.store'
import { useOverview } from './useOverview'
import { PlayfulView } from './views/PlayfulView'
import { ObsidianView } from './views/ObsidianView'
import { BlocksView } from './views/BlocksView'

const VIEWS = { playful: PlayfulView, obsidian: ObsidianView, blocks: BlocksView } as const

/**
 * The overview. The facts come from useOverview; how they are drawn is the
 * theme's business, so each theme has its own view of the same data.
 */
export default function DashboardPage() {
  const navigate = useNavigate()
  const theme = useTheme()
  const overview = useOverview()
  const View = VIEWS[theme]

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-xl font-semibold tracking-tight text-gray-900">Overview</h1>
        <div className="flex gap-2.5">
          <Button variant="outline" size="sm" onClick={() => navigate('/connections')}>
            <Plus className="h-4 w-4" />Add connection
          </Button>
          <Button size="sm" onClick={() => navigate('/backups')}>New backup</Button>
        </div>
      </div>

      {overview.connsLoading ? (
        <div className="space-y-5">
          <Skeleton className="h-40 w-full" />
          <TableSkeleton rows={4} cols={5} />
        </div>
      ) : overview.connections.length === 0 ? (
        <Card>
          <CardContent className="flex flex-wrap items-center gap-8 py-8">
            {theme === 'playful' && <Mascot size={150} mood="worried" />}
            <div className="max-w-xl">
              <h2 className="text-base font-semibold text-gray-900">No databases yet</h2>
              <p className="mt-1 text-sm text-gray-600">
                Nothing is being backed up. Three steps get the first database covered:
              </p>
              <ol className="mt-4 space-y-2 text-sm text-gray-700">
                {[
                  'Add a connection to MySQL, MariaDB, PostgreSQL, MongoDB or Redis, directly or through an SSH tunnel.',
                  'Run one backup by hand to confirm the credentials and the dump work.',
                  'Put it on a schedule, and set how long backups are kept.',
                ].map((step, i) => (
                  <li key={i} className="flex gap-3">
                    <span className="figure w-4 shrink-0 text-gray-400">{i + 1}</span>
                    <span>{step}</span>
                  </li>
                ))}
              </ol>
              <Button className="mt-5" onClick={() => navigate('/connections')}>
                <Plus className="h-4 w-4" />Add connection
              </Button>
            </div>
          </CardContent>
        </Card>
      ) : (
        <View o={overview} />
      )}
    </div>
  )
}
