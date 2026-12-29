import { useEffect } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { invoke, onEvent } from './api'
import type { AppSettings } from '@shared/schemas/settings'

function applyDensity(density: AppSettings['density']) {
  document.documentElement.dataset['density'] = density
}

function apply(theme: AppSettings['theme']) {
  const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches
  const dark = theme === 'dark' || (theme === 'system' && prefersDark)
  document.documentElement.classList.toggle('dark', dark)
}

export function useTheme(): void {
  const qc = useQueryClient()
  const settings = useQuery({ queryKey: ['settings'], queryFn: () => invoke('settings.get') })
  useEffect(() => {
    if (settings.data) {
      apply(settings.data.theme)
      applyDensity(settings.data.density)
    }
  }, [settings.data])
  useEffect(
    () =>
      onEvent('settings.changed', (s) => {
        // Keep every settings reader current, e.g. the message list after View → Group by conversation.
        qc.setQueryData(['settings'], s)
        apply(s.theme)
        applyDensity(s.density)
      }),
    [qc]
  )
  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    const h = () => settings.data && apply(settings.data.theme)
    mq.addEventListener('change', h)
    return () => mq.removeEventListener('change', h)
  }, [settings.data])
}
