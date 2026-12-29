import { lazy, Suspense } from 'react'
import { Navigate, Route, Routes, useSearchParams } from 'react-router'
import { Toaster } from 'sonner'
import { TooltipProvider } from '@/components/ui/tooltip'
import { Tips } from '@/components/tips'
import { AppShell } from '@/components/app-shell'
import { PageLoading } from '@/components/page-state'
import { useStudioStore } from '@/lib/studio-store'

const Dashboard = lazy(() => import('@/pages/Dashboard'))
const WorkflowLibrary = lazy(() => import('@/pages/WorkflowLibrary'))
const Designer = lazy(() => import('@/pages/Designer'))
function LegacyAssistantLink() {
  const [query] = useSearchParams()
  const id = query.get('workflowId')
  const target = id && /^[a-z0-9_-]+$/i.test(id) ? id : 'new'
  return <Navigate replace to={'/designer/' + target + '?assistant=1'} />
}
const BrowserRecorder = lazy(() => import('@/pages/BrowserRecorder'))
const Executions = lazy(() => import('@/pages/Executions'))
const ExecutionInspector = lazy(() => import('@/pages/ExecutionInspector'))
const Versions = lazy(() => import('@/pages/Versions'))
const Credentials = lazy(() => import('@/pages/Credentials'))
const Schedules = lazy(() => import('@/pages/Schedules'))
const Settings = lazy(() => import('@/pages/Settings'))

export default function App() {
  const theme = useStudioStore((state) => state.resolvedTheme)
  return (
    <TooltipProvider delayDuration={180}>
      <Tips />
      <Suspense
        fallback={
          <div className="p-6">
            <PageLoading />
          </div>
        }
      >
        <Routes>
          <Route element={<AppShell />}>
            <Route index element={<Dashboard />} />
            <Route path="workflows" element={<WorkflowLibrary />} />
            <Route path="designer/:id" element={<Designer />} />
            <Route path="copilot" element={<LegacyAssistantLink />} />
            <Route path="recorder" element={<BrowserRecorder />} />
            <Route path="executions" element={<Executions />} />
            <Route path="executions/:id" element={<ExecutionInspector />} />
            <Route path="versions" element={<Versions />} />
            <Route path="credentials" element={<Credentials />} />
            <Route path="schedules" element={<Schedules />} />
            <Route path="settings" element={<Settings />} />
          </Route>
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </Suspense>
      <Toaster theme={theme} position="bottom-right" richColors={false} closeButton />
    </TooltipProvider>
  )
}
