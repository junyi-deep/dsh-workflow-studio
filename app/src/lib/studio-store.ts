import { create } from 'zustand'

type Theme = 'light' | 'dark' | 'system'

interface StudioState {
  sidebarOpen: boolean
  theme: Theme
  setSidebarOpen: (open: boolean) => void
  setTheme: (theme: Theme) => void
}

export const useStudioStore = create<StudioState>((set) => ({
  sidebarOpen: typeof window === 'undefined' ? true : window.innerWidth > 740,
  theme: (localStorage.getItem('dsh-theme') as Theme) || 'system',
  setSidebarOpen: (sidebarOpen) => set({ sidebarOpen }),
  setTheme: (theme) => {
    localStorage.setItem('dsh-theme', theme)
    set({ theme })
  },
}))
