import { create } from 'zustand'

type Theme = 'light' | 'dark' | 'system'
const storedTheme = localStorage.getItem('studio:theme') ?? localStorage.getItem('dsh-theme')

interface StudioState {
  sidebarOpen: boolean
  theme: Theme
  resolvedTheme: 'light' | 'dark'
  setSidebarOpen: (open: boolean) => void
  setTheme: (theme: Theme) => void
}

export const useStudioStore = create<StudioState>((set) => ({
  sidebarOpen: typeof window === 'undefined' ? true : window.innerWidth > 740,
  theme: storedTheme === 'light' || storedTheme === 'dark' ? storedTheme : 'system',
  resolvedTheme: 'light',
  setSidebarOpen: (sidebarOpen) => set({ sidebarOpen }),
  setTheme: (theme) => {
    localStorage.setItem('studio:theme', theme)
    set({ theme })
  },
}))
