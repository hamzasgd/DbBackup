import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom'
import { QueryClientProvider } from '@tanstack/react-query'
import { queryClient } from './lib/queryClient'
import { DashboardLayout } from './components/layout/DashboardLayout'
import { ProtectedRoute } from './components/layout/ProtectedRoute'
import { Toaster } from './components/ui/Toaster'
import { ThemeBackdrop } from './components/layout/ThemeBackdrop'
import LoginPage from './pages/auth/LoginPage'
import TermsPage from './pages/auth/TermsPage'
import RegisterPage from './pages/auth/RegisterPage'
import DashboardPage from './pages/dashboard/DashboardPage'
import ConnectionsPage from './pages/connections/ConnectionsPage'
import ConnectionInfoPage from './pages/connections/ConnectionInfoPage'
import TableDetailsPage from './pages/connections/TableDetailsPage'
import BackupsPage from './pages/backups/BackupsPage'
import SchedulesPage from './pages/schedules/SchedulesPage'
import SettingsPage from './pages/settings/SettingsPage'
import MigrationsPage from './pages/migrations/MigrationsPage'
import DataSyncPage from './pages/data-sync/DataSyncPage'
import DbAccessPage from './pages/db-access/DbAccessPage'
import AuditLogsPage from './pages/audit/AuditLogsPage'
import MonitorsPage from './pages/monitors/MonitorsPage'
import AdminPage from './pages/admin/AdminPage'
import AdminUserDetailPage from './pages/admin/AdminUserDetailPage'
import NotFoundPage from './pages/NotFoundPage'
import { AdminRoute } from './components/layout/AdminRoute'

function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <ThemeBackdrop />
      <BrowserRouter>
        <Routes>
          <Route path="/login" element={<LoginPage />} />
          <Route path="/terms" element={<TermsPage />} />
          <Route path="/register" element={<RegisterPage />} />
          <Route path="/" element={<Navigate to="/dashboard" replace />} />
          <Route element={<ProtectedRoute />}>
            <Route element={<DashboardLayout />}>
              <Route path="/dashboard" element={<DashboardPage />} />
              <Route path="/connections" element={<ConnectionsPage />} />
              <Route path="/connections/:id/info" element={<ConnectionInfoPage />} />
              <Route path="/connections/:id/info/tables/:tableName" element={<TableDetailsPage />} />
              <Route path="/backups" element={<BackupsPage />} />
              <Route path="/schedules" element={<SchedulesPage />} />
              <Route path="/migrations" element={<MigrationsPage />} />
              <Route path="/data-sync" element={<DataSyncPage />} />
              <Route path="/db-access" element={<DbAccessPage />} />
              {/* Old trigger-based Sync, hidden for now */}
              <Route path="/sync" element={<Navigate to="/data-sync" replace />} />
              <Route path="/sync/:id" element={<Navigate to="/data-sync" replace />} />
              <Route path="/settings" element={<SettingsPage />} />
              <Route path="/audit" element={<AuditLogsPage />} />
              <Route path="/monitors" element={<MonitorsPage />} />
              <Route element={<AdminRoute />}>
                <Route path="/admin" element={<AdminPage />} />
                <Route path="/admin/users/:id" element={<AdminUserDetailPage />} />
              </Route>
              {/* Signed in and the address leads nowhere: say so, inside the usual frame */}
              <Route path="*" element={<NotFoundPage />} />
            </Route>
          </Route>
        </Routes>
      </BrowserRouter>
      <Toaster />
    </QueryClientProvider>
  )
}

export default App
