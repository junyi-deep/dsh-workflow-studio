import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter } from 'react-router'
import './index.css'
import App from './App.tsx'
import { routerBasename } from '@/lib/api'
import { connectStudioTheme } from '@/lib/studio-theme'
import gateway from '../../icon.svg?inline'

const disconnectTheme = connectStudioTheme()
if (import.meta.hot) import.meta.hot.dispose(disconnectTheme)

const favicon = document.createElement('link')
favicon.rel = 'icon'
favicon.type = 'image/svg+xml'
favicon.href = gateway
document.head.appendChild(favicon)

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <BrowserRouter basename={routerBasename}>
      <App />
    </BrowserRouter>
  </StrictMode>,
)
