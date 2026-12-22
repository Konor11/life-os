import { useEffect, useState } from 'react'

// Дом владельца панели приходит с бэкенда (/api/status → home). Раньше в компонентах
// был зашит /root: после установки под обычным пользователем все пути в интерфейсе
// (терминал, файлы, чат) указывали бы не туда. Один запрос на всё приложение,
// результат кэшируется на модуле.
let cached = null
let pending = null

export function loadHome() {
  if (cached !== null) return Promise.resolve(cached)
  if (!pending) {
    pending = fetch('/api/status', { cache: 'no-store' })
      .then(r => (r.ok ? r.json() : null))
      .then(j => { cached = (j && j.home) || ''; return cached })
      .catch(() => '')
  }
  return pending
}

// Возвращает '' пока не загрузилось — вызывающий код в этом случае передаёт пустой
// путь, и бэкенд сам подставляет свой default (DEFAULT_CWD = <home>/workspace).
export function useHome() {
  const [home, setHome] = useState(cached || '')
  useEffect(() => {
    if (cached !== null) return
    let alive = true
    loadHome().then(h => { if (alive) setHome(h) })
    return () => { alive = false }
  }, [])
  return home
}
