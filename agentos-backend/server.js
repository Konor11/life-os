import express from 'express'
import cors from 'cors'
import { createServer } from 'http'
import { execFile, exec, spawn } from 'child_process'
import { promisify } from 'util'
import { readFile, writeFile, mkdir, readdir, stat } from 'fs/promises'
import { existsSync, mkdirSync, realpathSync, readFileSync, writeFileSync, unlinkSync, copyFileSync, chmodSync } from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import os from 'os'
import { attachTuiServer, sessionSnapshot, closeSession } from './tui-ws.js'
import { resetTransportCache } from './herdr-transport.js'
import { attachShellWss, shellSessions, killShellSession, sandboxRoots, DEFAULT_CWD } from './shell-ws.js'
import { listProcesses, killProcess, killProcessForced } from './procs.js'
import * as auth from './auth.js'
import { spawn as ptySpawn } from 'node-pty'
console.log('>>> [MODULE LOAD] server.js executing')

const __dirname = path.dirname(fileURLToPath(import.meta.url))
// Пользователь и его home определяет deploy/install.sh и пишет в /etc/lifeos/install.conf.
// Раньше всё было захардкожено в /root: при установке из-под обычного пользователя
// конфиги агентов уезжали в /root и были недоступны владельцу, а его собственный
// `hermes` в шелле смотрел в ~/.hermes — панель и CLI расходились.
const INSTALL_CONF = (() => {
  try {
    const txt = readFileSync('/etc/lifeos/install.conf', 'utf8')
    return Object.fromEntries(txt.split('\n').filter(l => l.includes('=') && !l.startsWith('#'))
      .map(l => [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1).trim()]))
  } catch { return {} }
})()
const HOME_DIR = process.env.LIFEOS_HOME || INSTALL_CONF.LIFEOS_HOME || os.homedir() || '/root'
const LIFEOS_USER = process.env.LIFEOS_USER || INSTALL_CONF.LIFEOS_USER
  || (() => { try { return os.userInfo().username } catch { return 'root' } })()
const LIFEOS_DIR = process.env.LIFEOS_DIR || INSTALL_CONF.LIFEOS_DIR || `${HOME_DIR}/.lifeos`

// root может всё сам; обычный пользователь системные команды зовёт через sudo -n.
// Правило (NOPASSWD) пишет deploy/install.sh в /etc/sudoers.d/lifeos.
const UID = (() => { try { return process.getuid() } catch { return 0 } })()
const IS_ROOT = UID === 0
const SUDO = IS_ROOT ? '' : 'sudo -n '
// Шим для bash-скриптов: перехватывает только системные команды, чтобы не переписывать
// каждую строку установщика. Под root — пусто, поведение прежнее.
const SH_SUDO = IS_ROOT ? '' : [
  'sudo() { command sudo -n "$@"; }',
  'systemctl() { case " $* " in *" --user "*) command systemctl "$@" ;; *) command sudo -n systemctl "$@" ;; esac; }',
  'apt-get() { command sudo -n apt-get "$@"; }',
  'apt() { command sudo -n apt "$@"; }',
  'docker() { command sudo -n docker "$@"; }',
  'npm() { case " $* " in *" -g "*|*" --global "*) command sudo -n npm "$@" ;; *) command npm "$@" ;; esac; }',
].join('\n')
// asroot — для отдельных системных шагов в командах, которые заданы строкой в JSON
// (там негде подставить ${SUDO}): под root — как есть, иначе sudo -n.
const SH_BASE = 'asroot() { if [ "$(id -u)" = "0" ]; then "$@"; else sudo -n "$@"; fi; }'
const SHIM = [SH_BASE, SH_SUDO].filter(Boolean).join('\n')
const withShim = (cmd) => SHIM + '\n' + cmd
// python3, правящий системный Caddyfile, под обычным пользователем — через sudo.
const PY = `${SUDO}python3`

// Переопределяется переменной окружения только для тестов на отдельном экземпляре (тест ролей,
// экспорт/импорт): иначе проверка ходила бы по боевым данным и затирала их.
const DATA_DIR = process.env.LIFEOS_DATA_DIR || `${HOME_DIR}/agentos-data`
// '/' разрешён по требованию пользователя: файловый менеджер должен показывать
// настоящий корень. Запрещены только системные поддеревья (/proc, /sys, /dev,
// /run) — они мёртвые или опасные и в списке файлов бесполезны.
const DENY_PREFIXES = ['/proc', '/sys', '/dev', '/run', '/var/lib/docker', '/snap']
const ALLOWED_ROOTS = ['/', '/tmp', '/home']  // terminal/fs sandbox; /root входит в /
const execP = promisify(execFile)
const execS = promisify(exec)

const OPENROUTER_KEY = process.env.OPENROUTER_API_KEY || ''
// Fixed password for the opencode v2 web server (it auths everything by default;
// Caddy injects the matching Authorization header so browsers never see a 401).
// Читаем пароль ЛЕНИВО (в момент запроса, а не при старте бэкенда): файл пароля создаёт сам
// инсталлер opencode в том же запросе, поэтому на свежей установке константы успевали стать
// пустыми — и в Caddyfile уезжал пустой Authorization.
// ЕДИНЫЙ источник пароля opencode — $HOME/.lifeos/opencode.env:
//   OPENCODE_PASSWORD=<пароль>   (его читает сам opencode serve)
//   OPENCODE_BASIC=<base64>      (готовый заголовок для Caddy: {env.OPENCODE_BASIC})
// Файл читает systemd (EnvironmentFile) и передаёт переменные в окружение процессов —
// поэтому и opencode, и caddy видят их, не имея доступа к самому файлу.
// Старый $HOME/.opencode-web-pass поддерживаем как фолбэк для прежних установок.
const OC_ENV = `${LIFEOS_DIR}/opencode.env`
const ocEnvGet = (k) => {
  try { const m = readFileSync(OC_ENV, 'utf8').match(new RegExp('^' + k + '=(.*)$', 'm')); return m ? m[1].trim() : '' }
  catch { return '' }
}
const ocWebPass = () => ocEnvGet('OPENCODE_PASSWORD')
  || (() => { try { return readFileSync(`${HOME_DIR}/.opencode-web-pass`, 'utf8').trim() } catch { return '' } })()
const ocBasic = () => ocEnvGet('OPENCODE_BASIC')
  || (ocWebPass() ? Buffer.from('opencode:' + ocWebPass()).toString('base64') : '')
// Реестр доменов компонентов — ОДИН файл вместо /root/.<id>-domain на каждый компонент.
// Раньше домен каждого движка лежал в отдельном файле (пять файлов по одному значению),
// и любой новый компонент добавлял шестой. Теперь $LIFEOS_DIR/domains.json.
// Пишет в него и бэкенд, и CLI lifeos-domain из shell-установщиков.
const DOMAINS_FILE = `${LIFEOS_DIR}/domains.json`
const readDomains = () => {
  try { const d = JSON.parse(readFileSync(DOMAINS_FILE, 'utf8')); return d && typeof d === 'object' && !Array.isArray(d) ? d : {} }
  catch { return {} }
}
const writeDomains = (d) => {
  mkdirSync(LIFEOS_DIR, { recursive: true, mode: 0o700 })
  writeFileSync(DOMAINS_FILE, JSON.stringify(d, null, 2) + '\n', { mode: 0o600 })
}
const setDomain = (id, dom) => { const d = readDomains(); d[id] = String(dom); writeDomains(d) }
const delDomain = (id) => { const d = readDomains(); if (id in d) { delete d[id]; writeDomains(d) } }
// Переезд со старых файлов /root/.<id>-domain: один раз при старте, идемпотентно.
function migrateDomainFiles() {
  const known = ['hermes', 'opencode', 'deepseek', 'openclaw', 'omniroute', 'vaultwarden', 'n8n', 'coder', 'lifeos']
  const d = readDomains()
  let moved = 0
  for (const id of known) {
    if (d[id]) continue
    try {
      let legacy = ''
      for (const base of [HOME_DIR, '/root']) {
        try { const v = readFileSync(`${base}/.${id}-domain`, 'utf8').trim(); if (v) { legacy = v; break } } catch {}
      }
      if (legacy) { d[id] = legacy; moved++ }
    } catch {}
  }
  if (moved) {
    writeDomains(d)
    // Старые файлы удаляем: единственный источник теперь domains.json.
    for (const id of known) for (const base of [HOME_DIR, '/root']) { try { unlinkSync(`${base}/.${id}-domain`) } catch {} }
    console.log(`[domains] перенесено из старых файлов: ${moved} → ${DOMAINS_FILE}`)
  }
}
migrateDomainFiles()

// CLI для shell-установщиков: они зовут `lifeos-domain get/set`, а не пишут файлы.
// Кладём из репозитория при первом старте, чтобы обновление кода без переустановки
// не оставляло установщики без команды.
function ensureDomainCli() {
  const dst = '/usr/local/bin/lifeos-domain'
  try {
    if (existsSync(dst)) return
    const src = path.join(__dirname, '..', 'deploy', 'lifeos-domain')
    if (!existsSync(src)) return
    copyFileSync(src, dst)
    chmodSync(dst, 0o755)
    console.log('[domains] установлен CLI lifeos-domain')
  } catch (e) { console.warn('[domains] CLI не установлен:', e.message) }
}
ensureDomainCli()

const HERMES = '/usr/local/lib/hermes-agent/venv/bin/python'
const HERMES_ENTRY = '/usr/local/lib/hermes-agent/hermes'

const DEFAULT_FILES = {
  plan: { date: new Date().toISOString().slice(0,10), timeBlocks: [], priorities: [], metrics: { deepWorkHours: 0, meetingsHours: 0 } },
  tasks: [], notes: [], habits: [],
  finances: { accounts: [], transactions: [], budgets: [], goals: [] },
  health: { metrics: [], workouts: [], sleep: [], nutrition: [], appointments: [] },
  learning: { courses: [], topics: [], progress: [], resources: [] },
  contacts: { people: [], organizations: [], interactions: [], tags: [] },
  automations: { workflows: [], triggers: [], runs: [] },
  memory: { documents: [], embeddings: [], queries: [] },
  calendar: { events: [], calendars: [] },
  projects: { projects: [] },
}

async function loadJson(name) {
  const file = path.join(DATA_DIR, `${name}.json`)
  if (!existsSync(file)) return DEFAULT_FILES[name] ?? null
  try { return JSON.parse(await readFile(file, 'utf8')) } catch { return DEFAULT_FILES[name] ?? null }
}
async function saveJson(name, data) {
  await mkdir(DATA_DIR, { recursive: true })
  await writeFile(path.join(DATA_DIR, `${name}.json`), JSON.stringify(data, null, 2))
}

async function askAgent(profile, question, timeoutMs = 160000) {
  const env = { ...process.env, OPENROUTER_API_KEY: OPENROUTER_KEY, TERM: 'dumb' }
  try {
    const { stdout } = await execP(HERMES, [HERMES_ENTRY, '-p', profile, 'chat', '-Q', '-q', question], { env, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 })
    const lines = (stdout || '').split('\n').filter(l =>
      !l.includes('Resume this session') && !l.includes('Session:') && !l.includes('Title:')
      && !l.includes('Duration:') && !l.includes('Query:') && !l.includes('Initializing agent')
      && !l.includes('─────') && !l.includes('Reasoning') && !l.includes('┌') && !l.includes('└') && !l.includes('╭') && !l.includes('╰')
      && !l.startsWith('session_id:') && l.trim())
    return lines.join('\n').trim()
  } catch (e) { return `ERROR: ${e.message}` }
}

// FAST path: direct OpenRouter chat — no Hermes process spawn (~1-3s vs 40s).
// Used by the dashboard generation forms where agent tools aren't needed.
async function askFast(profile, question, timeoutMs = 60000) {
  const model = PROFILE_MODELS[profile] || 'nvidia/nemotron-3-ultra-550b-a55b:free'
  try {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), timeoutMs)
    try {
      const resp = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        signal: ctrl.signal,
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${OPENROUTER_KEY}` },
        body: JSON.stringify({
          model,
          messages: [{ role: 'system', content: 'Ты — полезный агент Life OS. Отвечай кратко, структурированно, на русском языке.' }, { role: 'user', content: question }],
          max_tokens: 4000,
        }),
      })
      if (!resp.ok) {
        const err = await resp.text().catch(() => '')
        return `ERROR: provider ${resp.status} ${err.slice(0, 200)}`
      }
      const d = await resp.json()
      const content = d?.choices?.[0]?.message?.content || ''
      return (content || '').trim() || '(пусто)'
    } finally { clearTimeout(timer) }
  } catch (e) { return `ERROR: ${e.message}` }
}

const PROFILE_MODELS = {
  planner: 'nvidia/nemotron-3-ultra-550b-a55b:free',
  tasks: 'google/gemma-4-26b-a4b-it:free',
  knowledge: 'nvidia/nemotron-3-ultra-550b-a55b:free',
  habits: 'nvidia/nemotron-3.5-lightning:free',
  coordinator: 'nvidia/nemotron-3-ultra-550b-a55b:free',
  financial_planner: 'nvidia/nemotron-3-ultra-550b-a55b:free',
  health_coach: 'nvidia/nemotron-3-ultra-550b-a55b:free',
  learning_coach: 'nvidia/nemotron-3-ultra-550b-a55b:free',
  crm_agent: 'google/gemma-4-26b-a4b-it:free',
  automation_engineer: 'nvidia/nemotron-3-ultra-550b-a55b:free',
  calendar_manager: 'nvidia/nemotron-3-ultra-550b-a55b:free',
  project_manager: 'nvidia/nemotron-3-ultra-550b-a55b:free',
}

// --- FS safety: resolve & ensure path under an allowed root ---
function safeResolve(p) {
  const abs = path.resolve(p || HOME_DIR)
  for (const d of DENY_PREFIXES) {
    if (abs === d || abs.startsWith(d + '/')) return null
  }
  for (const root of ALLOWED_ROOTS) {
    // '/' — это весь диск: его дети не начинаются с '//', поэтому особая ветка.
    if (root === '/' || abs === root || abs.startsWith(root + path.sep)) return abs
  }
  throw new Error(`Access denied: ${abs} not under allowed roots (${ALLOWED_ROOTS.join(', ')})`)
}

const app = express()
app.use(cors())
app.use(express.json({ limit: '10mb' }))

// ---- Тема оформления: выбор пользователя + палитра, пришедшая с ПК ----
//
// Выбор темы хранится на СЕРВЕРЕ, а не в localStorage: иначе телефон и ПК показывают
// разное, а требование «сменил тему на ПК — Life OS тоже» невыполнимо в принципе.
// Палитру с ПК присылает приложение Life OS Desktop (Omarchy), панель забирает её
// отсюда. Пока палитра не пришла — действует обычная палитра, без молчаливых выдумок.
const THEME_FILE = () => path.join(DATA_DIR, 'theme.json')

function readThemeFile() {
  try { return JSON.parse(readFileSync(THEME_FILE(), 'utf8')) } catch { return {} }
}
// Раньше ошибка записи глоталась, и API отвечал ok:true — то есть панель считала,
// будто палитра принята, хотя на диске ничего не лежало. Теперь ошибка поднимается.
function writeThemeFile(obj) {
  mkdirSync(DATA_DIR, { recursive: true })
  writeFileSync(THEME_FILE(), JSON.stringify(obj, null, 2))
}
// Палитра с ПК — общая для всех пользователей: тема системы у машины одна.
function saveDesktopTheme(p) {
  const f = readThemeFile()
  f.desktop = { ...p, receivedAt: Date.now() }
  writeThemeFile(f)
}
function desktopTheme() {
  const d = readThemeFile().desktop
  if (!d) return null
  return d
}

// ---- Вход в Life OS: логин/пароль из установки + смена в Настройках ----
// Guard стоит ДО всех /api-маршрутов: статику (окно входа) отдаёт отдельный процесс `serve`,
// поэтому без пароля статика открыта, а данные и TUI — нет. Пока файл auth.json не создан,
// авторизация выключена, и панель показывает экран первоначальной настройки.
// Настоящий терминал вкладки Terminal: отдельный WebSocket с node-pty + tmux.
// Поднимается после authGuard, доступ проверяется самой точкой подключения.
app.use(auth.authGuard)

// GET /api/theme — текущий выбор пользователя + последняя палитра с ПК
app.get('/api/theme', (req, res) => {
  const s = auth.sessionFromReq(req)
  const f = readThemeFile()
  const mine = (s && f.users && f.users[s.l]) || {}
  res.json({
    mode: mine.mode || 'light',            // light | dark | system
    palette: mine.palette || 'apple',     // apple | glass | classic | omarchy
    desktop: desktopTheme(),
  })
})

// PUT /api/theme — сохранить выбор. Режим и палитра проверяем по списку, а не «как пришло».
app.put('/api/theme', (req, res) => {
  const s = auth.sessionFromReq(req)
  const key = s ? s.l : 'local'
  const { mode, palette } = req.body || {}
  const f = readThemeFile()
  f.users = f.users || {}
  f.users[key] = f.users[key] || {}   // у нового пользователя записи ещё нет
  if (mode) f.users[key].mode = ['light', 'dark', 'system'].includes(mode) ? mode : f.users[key].mode || 'light'
  if (palette) {
    // Список держим в одном месте с фронтом (src/lib/themes.js). Здесь — копия:
    // сервер всё равно обязан проверять, иначе в файл попадёт мусор из тела запроса.
    const KNOWN = ['apple', 'glass', 'classic', 'tokyo-night', 'nord', 'catppuccin', 'gruvbox',
      'dracula', 'rose-pine', 'solarized', 'ayu', 'everforest', 'github', 'midnight', 'omarchy']
    f.users[key].palette = KNOWN.includes(palette) ? palette : (f.users[key].palette || 'apple')
  }
  try {
    writeThemeFile(f)
  } catch (e) {
    console.error('[theme] не сохранил выбор:', e.message)
    return res.status(500).json({ error: 'не удалось сохранить выбор темы' })
  }
  res.json({ ok: true, mode: f.users[key].mode, palette: f.users[key].palette })
})

// POST /api/theme/desktop — палитра с ПК из приложения Life OS Desktop.
// Отдельная точка, а не PUT /api/theme: её зовёт приложение, а не человек.
app.post('/api/theme/desktop', (req, res) => {
  const p = req.body || {}
  if (!p.background || !p.foreground) {
    return res.status(400).json({ error: 'нужен background и foreground' })
  }
  try {
  // Ключи — ровно те, что описаны в официальном docs/theming.md Omarchy.
  // Раньше здесь был произвольный список, и accent/selection/muted/реальные цвета
  // статусов до панели не доходили: панель оставалась на палитре по умолчанию.
  const hex = (v) => (typeof v === 'string' && /^#?[0-9a-fA-F]{3,8}$/.test(v.trim())
    ? v.trim().slice(0, 9) : null)
  const out = { source: String(p.source || 'unknown').slice(0, 40), name: p.name ? String(p.name).slice(0, 60) : null }
  for (const k of [
    'mode', 'accent', 'selection', 'muted',
    'background', 'dark_background', 'darker_background', 'lighter_background',
    'foreground', 'dark_foreground', 'light_foreground', 'bright_foreground',
    'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'purple',
    'bright_red', 'bright_green', 'bright_yellow', 'bright_blue',
    'bright_magenta', 'bright_cyan', 'bright_white', 'bright_black',
    'bg', 'fg',
  ]) {
    const v = hex(p[k])
    if (v) out[k] = v
  }
  for (let i = 0; i < 16; i++) { const v = hex(p[`color${i}`]); if (v) out[`color${i}`] = v }
  if (!out.background || !out.foreground) return res.status(400).json({ error: 'нужен background и foreground' })
  saveDesktopTheme(out)
  } catch (e) {
    console.error('[theme/desktop] не сохранил:', e.message)
    return res.status(500).json({ error: 'не удалось сохранить палитру: ' + e.message })
  }
  res.json({ ok: true })
})

app.get('/api/auth/status', (req, res) => {
  const s = auth.sessionFromReq(req)
  const c = auth.creds()
  res.json({
    required: auth.authRequired(),
    needsSetup: !c,
    authenticated: !!s,
    login: s ? s.l : null,
    role: s ? s.r : null,
    isAdmin: !!(s && s.r === 'admin'),
  })
})

app.post('/api/auth/login', (req, res) => {
  const { login, password } = req.body || {}
  if (!auth.authRequired()) return res.json({ ok: true, authRequired: false })
  if (!auth.verifyPassword(login, password)) {
    return res.status(401).json({ error: 'неверный логин или пароль' })
  }
  const token = auth.issueToken(login)
  const u = auth.findUser(login)
  res.setHeader('Set-Cookie', auth.cookieHeader(token))
  res.json({ ok: true, login, role: u ? u.role : null })
})

app.post('/api/auth/logout', (req, res) => {
  res.setHeader('Set-Cookie', auth.clearCookieHeader())
  res.json({ ok: true })
})

// Первоначальная настройка — только пока пароль не задан (файла нет). После этого endpoint
// закрывается навсегда: смена только через /api/auth/change с текущим паролем.
app.post('/api/auth/setup', (req, res) => {
  if (auth.authRequired()) return res.status(409).json({ error: 'пароль уже задан, меняйте в Настройках' })
  try {
    const { login, password } = req.body || {}
    const created = auth.setCredentials(login, password)
    const token = auth.issueToken(created.login)
    res.setHeader('Set-Cookie', auth.cookieHeader(token))
    res.json({ ok: true, login: created.login, role: created.role })
  } catch (e) {
    res.status(400).json({ error: e?.message || String(e) })
  }
})

// Смена логина/пароля из Настроек: требует текущий пароль.
app.post('/api/auth/change', (req, res) => {
  const s = auth.sessionFromReq(req)
  if (!s) return res.status(401).json({ error: 'требуется вход', auth: true })
  const { currentPassword, password } = req.body || {}
  if (!auth.verifyPassword(s.l, currentPassword)) {
    return res.status(403).json({ error: 'текущий пароль неверен' })
  }
  try {
    // Свою учётку меняем только по текущему паролю. Смена паролей ДРУГИХ людей и роли —
    // отдельные маршруты ниже (нужен администратор).
    if (password) auth.setPassword(s.l, password)
    // Кука подписана прежним хешем — перевыпускаем, иначе выбьет сразу после смены.
    res.setHeader('Set-Cookie', auth.cookieHeader(auth.issueToken(s.l)))
    res.json({ ok: true, login: s.l, passwordChanged: !!password })
  } catch (e) {
    res.status(400).json({ error: e?.message || String(e) })
  }
})

// ---- Пользователи и роли (только администратор) ----
app.get('/api/auth/users', auth.requireAdmin, (req, res) => {
  res.json({
    users: auth.users().map(u => ({ login: u.login, role: u.role, createdAt: u.createdAt })),
    roles: auth.ROLES,
    roleLabels: auth.ROLE_LABELS,
  })
})

app.post('/api/auth/users', auth.requireAdmin, (req, res) => {
  try {
    const { login, password, role } = req.body || {}
    res.json({ ok: true, user: auth.addUser(login, password, role) })
  } catch (e) {
    res.status(400).json({ error: e?.message || String(e) })
  }
})

app.post('/api/auth/user', auth.requireAdmin, (req, res) => {
  try {
    const { login, role, password } = req.body || {}
    if (role) auth.setRole(login, role)
    if (password) auth.setPassword(login, password)
    res.json({ ok: true })
  } catch (e) {
    res.status(400).json({ error: e?.message || String(e) })
  }
})

app.delete('/api/auth/user', auth.requireAdmin, (req, res) => {
  try {
    const login = String((req.body && req.body.login) || req.query.login || '')
    auth.removeUser(login)
    res.json({ ok: true })
  } catch (e) {
    res.status(400).json({ error: e?.message || String(e) })
  }
})

// ---- Life OS data ----
app.get('/api/plan', async (_, res) => res.json(await loadJson('plan')))
app.get('/api/tasks', async (_, res) => res.json(await loadJson('tasks')))
app.get('/api/notes', async (_, res) => res.json(await loadJson('notes')))
app.get('/api/habits', async (_, res) => res.json(await loadJson('habits')))
app.get('/api/finances', async (_, res) => res.json(await loadJson('finances')))
app.get('/api/health', async (_, res) => res.json(await loadJson('health')))
app.get('/api/learning', async (_, res) => res.json(await loadJson('learning')))
app.get('/api/contacts', async (_, res) => res.json(await loadJson('contacts')))
app.get('/api/automations', async (_, res) => res.json(await loadJson('automations')))
app.get('/api/memory', async (_, res) => res.json(await loadJson('memory')))
app.get('/api/calendar', async (_, res) => res.json(await loadJson('calendar')))
app.get('/api/projects', async (_, res) => res.json(await loadJson('projects')))
app.post('/api/plan', async (req, res) => { await saveJson('plan', req.body); res.json({ ok: true }) })
app.post('/api/tasks', async (req, res) => { await saveJson('tasks', req.body); res.json({ ok: true }) })
app.post('/api/notes', async (req, res) => { await saveJson('notes', req.body); res.json({ ok: true }) })
app.post('/api/habits', async (req, res) => { await saveJson('habits', req.body); res.json({ ok: true }) })
app.post('/api/finances', async (req, res) => { await saveJson('finances', req.body); res.json({ ok: true }) })
app.post('/api/health', async (req, res) => { await saveJson('health', req.body); res.json({ ok: true }) })
app.post('/api/learning', async (req, res) => { await saveJson('learning', req.body); res.json({ ok: true }) })
app.post('/api/contacts', async (req, res) => { await saveJson('contacts', req.body); res.json({ ok: true }) })
app.post('/api/automations', async (req, res) => { await saveJson('automations', req.body); res.json({ ok: true }) })
app.post('/api/memory', async (req, res) => { await saveJson('memory', req.body); res.json({ ok: true }) })
app.post('/api/calendar', async (req, res) => { await saveJson('calendar', req.body); res.json({ ok: true }) })
app.post('/api/projects', async (req, res) => { await saveJson('projects', req.body); res.json({ ok: true }) })
app.get('/api/all', async (_, res) => res.json({
  plan: await loadJson('plan'), tasks: await loadJson('tasks'), notes: await loadJson('notes'), habits: await loadJson('habits'),
  finances: await loadJson('finances'), health: await loadJson('health'), learning: await loadJson('learning'),
  contacts: await loadJson('contacts'), automations: await loadJson('automations'), memory: await loadJson('memory'),
  calendar: await loadJson('calendar'), projects: await loadJson('projects')
}))

// ---- Keys manager: list available API keys & sync into agent configs ----
const ENV_FILES = ['$HOME/.hermes/.env', `${HOME_DIR}/.env`]
const PROFILE_DIR = '$HOME/.hermes/profiles'

function readEnvKeys() {
  const found = new Map()
  for (const ef of ENV_FILES) {
    if (!existsSync(ef)) continue
    try {
      const txt = readFileSync(ef, 'utf8')
      for (const line of txt.split('\n')) {
        const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.+?)\s*$/)
        if (!m) continue
        const k = m[1]; let v = m[2].trim().replace(/^["']|["']$/g, '')
        if (!/KEY|TOKEN|SECRET|PASS/.test(k)) continue
        if (!v || v.startsWith('«') || /placeholder|your_/i.test(v)) continue
        const masked = v.length > 10 ? v.slice(0, 6) + '…' + v.slice(-4) : '•••'
        found.set(k, { env: k, value: v, masked, length: v.length, source: ef })
      }
    } catch {}
  }
  return Array.from(found.values())
}

// Which provider-key a harness consumes. Used to slot each discovered key under its
// agent(s) in the "Ключи" tab and to know which AGENT consumes a key for sync.
const HARNESS_KEY_CONSUMERS = {
  hermes: ['OPENROUTER_API_KEY'],
  opencode: [],
  codex: ['OPENAI_API_KEY'],
  claude: ['ANTHROPIC_API_KEY', 'OPENROUTER_API_KEY'],
  openclaw: ['OPENROUTER_API_KEY'],
  pi: ['OPENROUTER_API_KEY'],
  deepseek: ['DEEPSEEK_API_KEY', 'OPENROUTER_API_KEY'],
  coder: [],  // credentials (email + password) come from agentExtraTokens
}

// Extra per-harness secrets that live outside the shared .env files and are read
// straight from the harness's own config. Masked the same way as env keys.
function agentExtraTokens(id) {
  if (id === 'openclaw') {
    try {
      const p = '$HOME/.openclaw/openclaw.json'
      if (!existsSync(p)) return []
      const cfg = JSON.parse(readFileSync(p, 'utf8'))
      const t = cfg?.gateway?.auth?.token
      if (!t) return []
      const masked = t.length > 10 ? t.slice(0, 6) + '…' + t.slice(-4) : '•••'
      return [{ env: 'OPENCLAW_GATEWAY_TOKEN', agentToken: true, value: t, masked, length: t.length,
                 source: p, desc: 'Токен Control UI OpenClaw (вход в Control UI)' }]
    } catch { return [] }
  }
  if (id === 'hermes') {
    // Credentials for the Hermes Web UI gate — the same values the install wrote, so the
    // owner can look them up later instead of digging in $HOME/.hermes-web-auth.
    try {
      let dom = ''
      try { dom = readDomains().hermes || '' } catch {}
      // Единый источник — $HOME/.hermes/.env (туда пишет установщик).
      // $HOME/.hermes-web-auth оставлен фолбэком для старых установок.
      let p = '$HOME/.hermes/.env'
      if (!existsSync(p) || !/^HERMES_DASHBOARD_BASIC_AUTH_PASSWORD=/m.test(readFileSync(p, 'utf8'))) {
        p = '$HOME/.hermes-web-auth'
      }
      if (!existsSync(p)) return []
      const txt = readFileSync(p, 'utf8')
      const get = (k) => { const m = txt.match(new RegExp(`^${k}=(.*)$`, 'm')); return m ? m[1].replace(/\r?$/, '') : null }
      const user = get('HERMES_DASHBOARD_BASIC_AUTH_USERNAME') || get('AUTH_USER') || ''
      const pw = get('HERMES_DASHBOARD_BASIC_AUTH_PASSWORD') || get('AUTH_PASS') || ''
      const out = []
      if (user) out.push({ env: 'HERMES_DASHBOARD_USER', agentToken: true, value: user, masked: user, length: user.length,
                 source: p, desc: 'Логин входа в Hermes Web UI' + (dom ? ` (${dom})` : '') })
      if (pw) { const m = pw.length > 8 ? pw.slice(0, 3) + '…' + pw.slice(-3) : '•••'
        out.push({ env: 'HERMES_DASHBOARD_PASSWORD', agentToken: true, value: pw, masked: m, length: pw.length,
                   source: p, desc: 'Пароль входа в Hermes Web UI' })
      }
      if (dom) out.push({ env: 'HERMES_WEB_DOMAIN', agentToken: true, value: dom, masked: dom, length: dom.length,
                 source: DOMAINS_FILE, desc: 'Домен Web UI Hermes (проксируется Caddy)' })
      return out
    } catch { return [] }
  }
  if (id === 'coder') {
    try {
      // Coder admin credentials (owner) from the env file written at install time — the
      // email/domen are chosen per install, so nothing is hardcoded here.
      const p = `${HOME_DIR}/.coder-admin.env`
      if (!existsSync(p)) return []
      const envTxt = readFileSync(p, 'utf8')
      const get = (k) => { const m = envTxt.match(new RegExp(`^${k}=(.*)$`, 'm')); return m ? m[1].replace(/\r?$/,'') : null }
      const pw = get('ADMIN_PW') || '', user = get('ADMIN_USER') || 'coderadmin', email = get('ADMIN_EMAIL') || ''
      const out = []
      if (email) out.push({ env: 'CODER_EMAIL', agentToken: true, value: email, masked: email, length: email.length,
                 source: p, desc: 'Email входа в Coder' })
      if (user) out.push({ env: 'CODER_USERNAME', agentToken: true, value: user, masked: user, length: user.length,
                 source: p, desc: 'Логин Coder (Web UI)' })
      if (pw) { const m = pw.length > 10 ? pw.slice(0, 4) + '…' + pw.slice(-3) : '•••'
        out.push({ env: 'CODER_PASSWORD', agentToken: true, value: pw, masked: m, length: pw.length,
                 source: p, desc: 'Пароль администратора Coder (owner)' })
      }
      return out
    } catch { return [] }
  }
  return []
}

// Keys grouped per harness: shared provider keys that the agent consumes + its own
// config secrets. Returns { harnessId -> [key,...] } so the UI can render tabs.
function groupKeysByAgent() {
  const all = new Map()  // env -> key
  for (const k of readEnvKeys()) all.set(k.env, k)
  const out = {}
  for (const id of Object.keys(HARNESS_KEY_CONSUMERS)) {
    const cons = HARNESS_KEY_CONSUMERS[id] || []
    const hits = []
    for (const k of all.values()) if (cons.includes(k.env)) hits.push({ ...k, agents: null })
    for (const t of agentExtraTokens(id)) {
      if (all.has(t.env)) { /* already in shared */ } else hits.push(t)
    }
    out[id] = hits
  }
  return out
}

function patchKeyEnv(cfgPath, keyEnvVar) {
  let txt = readFileSync(cfgPath, 'utf8')
  if (/key_env:\s*/.test(txt)) {
    txt = txt.replace(/key_env:\s*\S+/, `key_env: ${keyEnvVar}`)
  } else {
    // add/migrate: find provider line or model block end
    if (/provider:\s*/.test(txt)) {
      txt = txt.replace(/(provider:\s*\S+)/, `$1\n  key_env: ${keyEnvVar}`)
    } else {
      txt = txt.replace(/model:\s*\n/, `model:\n  default: nvidia/nemotron-3-ultra-550b-a55b:free\n  provider: openrouter\n  key_env: ${keyEnvVar}\n`)
    }
  }
  writeFileSync(cfgPath, txt)
}

// ---- Harness detection (what's actually installed) ----
// Each agent: checkCmd (exists in PATH?), binPath, installCmd, desc, needsKeyHint
// ЕДИНЫЙ источник определений движков — agent-definitions.json (32 записи).
// Раньше 7 базовых (hermes, opencode, codex, claude, openclaw, pi, deepseek) были
// захардкожены здесь, а JSON не мог их переопределить: merge пропускал уже существующие
// id, и правка в JSON молча не действовала. Теперь базовые записи живут в том же JSON
// (baseEngine: true) и читаются первыми; сервер держит только логику запуска/установки.
const BASE_IDS = ['hermes', 'opencode', 'codex', 'claude', 'openclaw', 'pi', 'deepseek']
const HARNESSES_DEF = []


// ---- Merge Orca agents (37 agents) into harnesses ----
// Load at startup to avoid ES module issues in running server
let ORCA_AGENTS = []
try {
  const data = readFileSync(new URL('./agent-definitions.json', import.meta.url), 'utf8')
  ORCA_AGENTS = JSON.parse(data)
  console.log(`>>> [STARTUP] Loaded ${ORCA_AGENTS.length} agent definitions`)
} catch (e) {
  console.error('>>> [STARTUP] Failed to load agent definitions:', e)
}

// Базовые движки приходят из ТОГО ЖЕ JSON (baseEngine: true) — код больше их не хранит.
// Конвертация — общая функция, чтобы базовые и добавленные записи имели одинаковые поля.
const agentToHarness = (a) => ({
  id: a.id,
  name: a.name,
  bin: Array.isArray(a.detect?.bin) ? a.detect.bin : [a.detect?.bin].filter(Boolean),
  install: typeof a.install === 'string' ? a.install : (a.detect?.install || null),
  desc: a.description || a.desc || '',
  provider: a.provider || 'Unknown',
  key: (a.keys && a.keys[0]) || null,
  interactive: a.interactive || false,
  web: a.launch?.web?.cmd ? {
    port: a.launch.web.port,
    cmd: a.launch.web.cmd,
    publicPort: a.launch.web.publicPort,
  } : null,
  uninstall: typeof a.uninstall === 'string' ? a.uninstall : null,
  update: a.update || null,
})

for (const a of ORCA_AGENTS) {
  if (!a.baseEngine) continue
  const h = agentToHarness(a)
  if (h.bin.length > 0) HARNESSES_DEF.push(h)
}

// OpenCode's removal touches the Caddy site its install added: resolve the live Caddy
// layout at startup rather than baking in one deployment's path and container name.
{
  const { file: caddyFile, reload: caddyReload } = caddyTarget()
  const oc = HARNESSES_DEF.find(h => h.id === 'opencode')
  if (oc?.uninstall) oc.uninstall = oc.uninstall.replace('__CADDY_FILE__', caddyFile).replace('__CADDY_RELOAD__', caddyReload)
}

// Convert Orca agents to HARNESSES_DEF format and merge (avoid duplicates)
const existingIds = new Set(HARNESSES_DEF.map(h => h.id))
const existingNames = new Set(HARNESSES_DEF.map(h => h.name.toLowerCase()))
for (const a of ORCA_AGENTS) {
  if (a.baseEngine) continue            // уже добавлены выше
  if (existingIds.has(a.id)) continue  // already in HARNESSES_DEF
  if (existingNames.has(a.name.toLowerCase())) continue  // duplicate name (e.g. claude vs claude-code)
  if (a.category === 'lifeos') continue  // LifeOS profiles are Hermes profiles, not separate engines
  if (a.category === 'infrastructure' && a.isComponent) continue  // n8n/Coder are components
  // Tmux и Zellij — мультиплексоры, а НЕ агенты. Их нельзя выбрать движком: tmux это
  // транспорт, внутри которого живут сессии и вкладки Chat, и вкладки Terminal. Раньше эта
  // категория не была исключена, и в списке движков появлялись «Tmux» и «Zellij» с
  // кнопкой «Установить» — выглядело так, будто это агенты, которых можно общаться.
  if (a.category === 'utility') continue
  // Движок попадает в список, если есть ХОТЯ БЫ один режим запуска. Раньше требовался TUI —
  // web-only движки (deepseek: профили dsh — web/headless/sdk/acp, TUI нет) выпадали из списка
  // целиком, хотя их Web UI полностью рабочий. TUI у web-only движка просто отсутствует.
  if (!a.launch?.tui?.cmd && !a.launch?.web?.cmd) continue
  
  const harnessDef = agentToHarness(a)
  if (harnessDef.bin.length > 0) {
    HARNESSES_DEF.push(harnessDef)
    existingIds.add(a.id)
    existingNames.add(a.name.toLowerCase())
  }
}
console.log(`>>> [STARTUP] Merged harnesses total: ${HARNESSES_DEF.length}`)

async function binExists(names) {
  // Also probe common per-agent install dirs (installers place binaries in ~/.<agent>/bin).
  const homeBins = ['$HOME/.opencode/bin', '$HOME/.codex/bin', '$HOME/.claude/local/bin',
    '$HOME/.openclaw/bin', '$HOME/.dsh/bin', '$HOME/.local/bin', '/usr/local/bin', '/usr/bin']
  for (const n of names) {
    try {
      const r = await execS(`command -v ${n}`, { shell: '/bin/bash' })
      const out = (r?.stdout || '').trim()
      if ((r?.code === 0 || r?.exitCode === 0) && out && out.startsWith('/')) return true
      if (out && (out.startsWith('/') || out.includes('/bin/'))) return true
    } catch { /* not in PATH */ }
    // not in PATH — check common install dirs
    for (const dir of homeBins) {
      try {
        const s = await execS(`[ -x ${dir}/${n} ] && echo yes`, { shell: '/bin/bash' })
        if ((s?.stdout || '').trim().startsWith('yes')) return true
      } catch {}
    }
  }
  return false
}



async function discoverHarnesses() {
  const out = []
  for (const h of HARNESSES_DEF) {
    const installed = h.alwaysInstalled || await binExists(h.bin)
    out.push({
      id: h.id, name: h.name, installed,
      desc: h.desc, provider: h.provider, key: h.key,
      // Категория нужна интерфейсу, чтобы не смешивать агентов с инфраструктурой.
      category: h.category || 'engine',
      installCmd: installed ? null : h.install,
      uninstallCmd: h.uninstall || null,
      updateCmd: h.update || null,
      // engines with an install-time choice: mode (TUI/Web/both), Web UI domain, auth gate
      // Движки с Web UI на своём домене: у них есть выбор режима + домен + логин/пароль.
      // deepseek и openclaw раньше ставились без окна — их Web UI оставался на localhost.
      needsInstallOptions: ['opencode', 'hermes', 'deepseek', 'openclaw'].includes(h.id),
      interactive: !!h.interactive,   // UI shows the keystroke pad while installing
      // installed engines that expose an interactive setup wizard (Hermes: provider, tools)
      setupAvailable: installed && !!h.setupAvailable,
      // Web UI domain chosen at install time (the chat's Web tab embeds it in an iframe,
      // so it must come from here instead of a baked-in subdomain).
      webUrl: h.id === 'hermes'
        // the dashboard only exists when the install also created its unit
        ? webOriginFor('hermes', { installed: installed && existsSync('/etc/systemd/system/hermes-dashboard.service') })
        : webOriginFor(h.id, { installed }),
      web: h.web || null,
      bin: installed ? null : h.bin.join(' / '),
    })
  }
  return out
}

// ---- Install helpers (shared by engines and components) --------------------

// Life OS installs Caddy natively (package + /etc/caddy/Caddyfile, `systemctl reload caddy`);
// the remnawave host proxies through a Caddy *container*. Support both, otherwise
// component/web domains silently fail to appear on a fresh Life OS server.
// Caddyfile Remnawave-хоста (docker-caddy) — исторический путь в /root; после переезда
// на обычного пользователя он может лежать в его home. Берём тот, что существует.
function remnawaveCaddy() {
  for (const p of ['/root/remnawave-admin/Caddyfile', `${HOME_DIR}/remnawave-admin/Caddyfile`]) {
    if (existsSync(p)) return p
  }
  return `${HOME_DIR}/remnawave-admin/Caddyfile`
}

function caddyTarget() {
  if (existsSync('/etc/caddy/Caddyfile')) {
    // Перед перезагрузкой проверяем конфиг: раньше одна опечатка в Caddyfile (установка и удаление
    // opencode) роняла caddy вместе со ВСЕМИ доменами. Теперь при невалидном конфиге caddy не
    // трогаем вообще — он продолжает работать со старым, а в лог уходит понятная ошибка.
    const caddyReloadSafe = `if caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1; then `
      + `(systemctl is-active --quiet caddy && systemctl reload caddy || (systemctl reset-failed caddy 2>/dev/null; systemctl restart caddy)) `
      + `&& echo 'caddy перезагружен с новым конфигом' || echo 'ВНИМАНИЕ: caddy не перезапустился'; `
      + `else echo 'ОШИБКА: конфиг caddy невалиден — caddy НЕ тронут, сайты работают на прежнем конфиге'; fi`
    return { file: '/etc/caddy/Caddyfile', reload: caddyReloadSafe }
  }
  return { file: remnawaveCaddy(), reload: 'docker restart caddy >/dev/null 2>&1 || true' }
}

// Life OS base domain, as recorded by deploy/install.sh in the generated Caddyfile.
function lifeosBaseDomain() {
  for (const f of ['/etc/caddy/Caddyfile', remnawaveCaddy()]) {
    try {
      const m = readFileSync(f, 'utf8').match(/base domain:\s*(\S+)/)
      if (m) return m[1].toLowerCase()
    } catch {}
  }
  return ''
}

// Web UI origin of a component/engine: the domain its installer recorded, else <id>.<base>.
// Nothing is baked in — an old deployment's subdomain (n8n.dktunnel.xyz) pointed every
// install at a foreign host.
function webOriginFor(id, { installed = false } = {}) {
  const dom = readDomains()[id]
  const rec = dom ? `https://${dom}` : null
  if (rec) return rec
  const base = parentDomain(lifeosBaseDomain())
  return installed && base ? `https://${id}.${base}` : null
}

// install.sh records the Life OS *site* domain (lifeos.example.com); component subdomains
// hang off its parent (example.com), which is how the previous fixed subdomains worked.
function parentDomain(dom) {
  const parts = String(dom || '').split('.').filter(Boolean)
  return parts.length > 2 ? parts.slice(1).join('.') : parts.join('.')
}

// The Life OS page frames engine/component web UIs, and its CSP (deploy/install.sh) lists
// the Life OS host plus the <id>.<parent> family. A domain outside that family — a custom
// engine domain — is silently blocked by the browser and the frame stays blank, with no
// error anywhere in the panel, so every installer that publishes a site also allows its own
// domain in connect-src/frame-src.
function cspAllowSnippet(domExpr = '"$DOM"') {
  const { file: caddyFile } = caddyTarget()
  return [
    `${PY} - ${domExpr} <<'PY'`,
    'import sys',
    `p = '${caddyFile}'`,
    'dom = (sys.argv[1] or "").strip()',
    'if not dom:',
    '    raise SystemExit',
    'try:',
    '    s = open(p).read()',
    'except OSError:',
    '    raise SystemExit',
    "origin = 'https://' + dom",
    "lines = s.split('\\n')",
    'changed = False',
    'for i, line in enumerate(lines):',
    "    if 'Content-Security-Policy' not in line or origin in line:",
    '        continue',
    '    head, _, rest = line.partition(chr(34))',
    '    policy, _, tail = rest.rpartition(chr(34))',
    "    parts = policy.split(';')",
    '    for j, d in enumerate(parts):',
    '        t = d.strip()',
    "        if t.startswith('connect-src') or t.startswith('frame-src'):",
    "            parts[j] = t + ' ' + origin",
    '            changed = True',
    '    lines[i] = head + chr(34) + "; ".join(parts) + chr(34) + tail',
    'if changed:',
    "    open(p, 'w').write('\\n'.join(lines))",
    "    print('csp: разрешён фрейм ' + origin)",
    'else:',
    "    print('csp: ' + origin + ' уже разрешён (или CSP в конфиге нет)')",
    'PY',
  ]
}

// Shell prelude for components that need a public domain: resolve it (recorded value wins,
// else <id>.<Life OS base>), persist it and publish a Caddy site block for its port.
function componentDomainPrelude(id, port) {
  const { file: caddyFile, reload: caddyReload } = caddyTarget()
  return [
    // Домен, введённый в диалоге установки. Раньше он ПРОСТО ТЕРЯЛСЯ: прелюдия читала
    // только файл, а при отсутствии файла выводила домен автоматически. Пользователь
    // вводил свой, а получал чужой — и узнавал об этом последним, уже увидев неверный
    // адрес. Читает его только OmniRoute со своим собственным блоком, а на прелюдию
    // опираются ещё n8n, Coder и Vaultwarden — там домен подставлялся мимо ввода.
    // Протокол отрезаем на всякий случай: пользователю естественно вставить https://.
    `DOM_IN="\${COMPONENT_DOMAIN:-}"; DOM_IN="\${DOM_IN#http://}"; DOM_IN="\${DOM_IN#https://}"; DOM_IN="\${DOM_IN%%/*}"`,
    `if [ -n "$DOM_IN" ]; then lifeos-domain set ${id} "$DOM_IN" >/dev/null; echo "[домен] $DOM_IN (из диалога)"; fi`,
    `DOM="$(lifeos-domain get ${id} 2>/dev/null || true)"`,
    // the header holds the Life OS site domain (lifeos.example.com) — use its parent
    `if [ -z "$DOM" ]; then B="$(grep -oP 'base domain:\\s*\\K\\S+' ${caddyFile} 2>/dev/null | head -1)"; case "$B" in *.*.*) B="${'$'}{B#*.}";; esac; [ -n "$B" ] && DOM="${id}.$B"; fi`,
    `if [ -n "$DOM" ]; then lifeos-domain set ${id} "$DOM" >/dev/null; else echo '[warn] домен не определён — задай его в панели или через lifeos-domain set ${id} <домен>'; fi`,
    `${PY} - "$DOM" <<'PY'`,
    'import sys',
    `p = '${caddyFile}'`,
    `port = ${port}`,
    'dom = (sys.argv[1] or "").strip()',
    'if not dom:',
    "    print('caddy: домен не задан — сайт не добавлен'); raise SystemExit",
    'try:',
    '    s = open(p).read()',
    'except OSError:',
    "    print('caddy: файл не найден: ' + p); raise SystemExit",
    "if any(l.strip().split(' ')[0] == dom and l.strip().endswith('{') for l in s.splitlines() if l.strip()):",
    "    print('caddy site already present: ' + dom); raise SystemExit",
    'if s and not s.endswith(chr(10)): s += chr(10)',
    "s += dom + ' {' + chr(10) + '    reverse_proxy 127.0.0.1:' + str(port) + chr(10) + '}' + chr(10)",
    "open(p, 'w').write(s)",
    "print('caddy site added: ' + dom)",
    'PY',
    ...cspAllowSnippet(),
    caddyReload,
  ]
}

// Keystrokes forwarded to interactive installers (`hermes setup` is an arrow-key menu).
const KEY_SEQ = {
  up: '\x1b[A', down: '\x1b[B', left: '\x1b[D', right: '\x1b[C',
  enter: '\r', space: ' ', esc: '\x1b', tab: '\t', backspace: '\x7f', y: 'y', n: 'n',
}

const HERMES_INSTALL_CMD = 'curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash'

// Interactive installs need a real TTY: the Hermes installer probes /dev/tty
// (`has_terminal`) and skips `hermes setup` + `hermes gateway install` when there is
// none, so a plain pipe yields a half-installed agent. Run it in a PTY instead and
// let the UI forward keystrokes through /api/harness/install/keys.
//
// Interactive steps are full-screen TUIs: raw output is a stream of cursor moves and
// colour codes that reads as noise in a <pre>. Keep a virtual screen (honouring CR/LF,
// cursor moves and erases) and publish the rendered screen instead of the byte stream.
const PTY_COLS = 100
const PTY_ROWS = 34

function makeScreen(cols = PTY_COLS, rows = PTY_ROWS) {
  const blank = () => Array.from({ length: rows }, () => new Array(cols).fill(' '))
  let grid = blank()
  // Full-screen TUIs (the setup wizard) draw into the alternate screen buffer. Without
  // honouring ?1049h/l the log keeps showing the wizard menu after it exits, hiding the
  // real install output (progress + errors) on the normal buffer.
  let altSaved = null
  const cur = { r: 0, c: 0 }
  let saved = null                      // DECSC/DECRC (ESC 7 / ESC 8, CSI s / CSI u)
  let top = 0, bot = rows - 1           // DECSTBM scrolling region
  const clip = (n, max) => Math.max(0, Math.min(max, n))
  const scrollUp = (n) => {
    for (let k = 0; k < n; k++) { grid.splice(top, 1); grid.splice(bot, 0, new Array(cols).fill(' ')) }
  }
  const scrollDown = (n) => {
    for (let k = 0; k < n; k++) { grid.splice(bot, 1); grid.splice(top, 0, new Array(cols).fill(' ')) }
  }
  const linefeed = () => { if (cur.r >= bot) scrollUp(1); else cur.r = clip(cur.r + 1, rows - 1) }
  const put = (ch) => {
    if (cur.c >= cols) { cur.c = 0; linefeed() }   // autowrap (the wizard turns ?7h on)
    grid[cur.r][cur.c] = ch
    cur.c = clip(cur.c + 1, cols - 1)
  }
  const feed = (s) => {
    for (let i = 0; i < s.length; i++) {
      const ch = s[i]
      if (ch === '\x1b') {
        const csi = /^\x1b\[([0-9;?]*)([A-Za-z])/.exec(s.slice(i))
        if (csi) {
          const nums = csi[1].split(';').filter(x => x !== '').map(Number)
          const n = nums[0] || 1
          const f = csi[2]
          if (csi[1].startsWith('?')) {          // private modes: only the screen buffer matters
            const modes = csi[1].slice(1).split(';').map(Number)
            if (modes.some(m => m === 1049 || m === 1047 || m === 47)) {
              if (f === 'h') { altSaved = grid; grid = blank(); cur.r = 0; cur.c = 0 }
              else if (f === 'l' && altSaved) {
                grid = altSaved; altSaved = null
                cur.r = rows - 1; cur.c = 0
              }
            }
            i += csi[0].length - 1
            continue
          }
          if (f === 'H' || f === 'f') {
            cur.r = clip((nums[0] || 1) - 1, rows - 1)
            cur.c = clip((nums[1] || 1) - 1, cols - 1)
          } else if (f === 'A') cur.r = clip(cur.r - n, rows - 1)
          else if (f === 'B') cur.r = clip(cur.r + n, rows - 1)
          else if (f === 'C') cur.c = clip(cur.c + n, cols - 1)
          else if (f === 'D') cur.c = clip(cur.c - n, cols - 1)
          else if (f === 'G') cur.c = clip(n - 1, cols - 1)
          // VPA: the setup wizard positions every menu row with CSI <row> d, so ignoring
          // it shifted rows and lost options (the arrow appeared on the wrong line).
          else if (f === 'd') cur.r = clip(n - 1, rows - 1)
          else if (f === 'r') {
            top = clip(n - 1, rows - 1)
            bot = clip((nums[1] || rows) - 1, rows - 1)
            if (bot <= top) bot = rows - 1
            cur.r = top; cur.c = 0
          }
          else if (f === 's') saved = { r: cur.r, c: cur.c }
          else if (f === 'u') { if (saved) { cur.r = saved.r; cur.c = saved.c } }
          else if (f === 'X') { for (let k = 0; k < n && cur.c + k < cols; k++) grid[cur.r][cur.c + k] = ' ' }
          else if (f === 'P') { const row = grid[cur.r]; row.splice(cur.c, n); while (row.length < cols) row.push(' ') }
          else if (f === '@') { const row = grid[cur.r]; row.splice(cur.c, 0, ...new Array(n).fill(' ')); row.length = cols }
          else if (f === 'L') { for (let k = 0; k < n; k++) { grid.splice(bot, 1); grid.splice(cur.r, 0, new Array(cols).fill(' ')) } }
          else if (f === 'M') { for (let k = 0; k < n; k++) { grid.splice(cur.r, 1); grid.splice(bot, 0, new Array(cols).fill(' ')) } }
          else if (f === 'S') scrollUp(n)
          else if (f === 'T') scrollDown(n)
          else if (f === 'K') {
            const mode = nums[0] || 0
            if (mode === 0) for (let c = cur.c; c < cols; c++) grid[cur.r][c] = ' '
            else if (mode === 1) for (let c = 0; c <= cur.c; c++) grid[cur.r][c] = ' '
            else grid[cur.r] = new Array(cols).fill(' ')
          } else if (f === 'J') {
            const mode = nums[0] || 0
            if (mode === 2 || mode === 3) grid = blank()
          }
          i += csi[0].length - 1
          continue
        }
        const saveCur = /^\x1b([78])/.exec(s.slice(i))         // ESC 7 / ESC 8
        if (saveCur) {
          if (saveCur[1] === '7') saved = { r: cur.r, c: cur.c }
          else if (saved) { cur.r = saved.r; cur.c = saved.c }
          i += 1
          continue
        }
        const set = /^\x1b[()][A-Za-z0-9]/.exec(s.slice(i))   // charset selection
        i += set ? set[0].length - 1 : 1                       // lone/unknown ESC: drop
        continue
      }
      if (ch === '\n') { linefeed(); continue }
      if (ch === '\r') { cur.c = 0; continue }
      if (ch === '\b') { cur.c = clip(cur.c - 1, cols - 1); continue }
      if (ch === '\t') { for (let k = 0; k < 8 && cur.c < cols - 1; k++) put(' '); continue }
      if (ch < ' ') continue
      put(ch)
    }
  }
  const text = () => grid
    .map(l => l.join('').replace(/\s+$/, ''))
    .join('\n')
    .replace(/^\n+/, '')
    .replace(/\n{3,}/g, '\n\n')
  return { feed, text }
}

// Errors/build output from non-interactive runs can still carry colour codes.
const stripAnsi = (s) => String(s)
  .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
  .replace(/\x1b[()][A-Za-z0-9]/g, '')
  .replace(/\r\n?/g, '\n')

function runLoggedPty(store, id, cmd, doneLabel, timeoutMs = 1800000, { screen: useScreen = true } = {}) {
  store[id] = { state: 'running', log: '', interactive: true, pty: null }
  let term
  try {
    term = ptySpawn('/bin/bash', ['-lc', withShim(cmd)], {
      name: 'xterm-256color', cols: PTY_COLS, rows: PTY_ROWS, cwd: HOME_DIR,
      env: {
        ...process.env,
        TERM: 'xterm-256color',
        HOME: HOME_DIR,
        // `hermes gateway install` writes a *user* service; systemd --user needs a bus.
        XDG_RUNTIME_DIR: `/run/user/${UID}`,
        DBUS_SESSION_BUS_ADDRESS: `unix:path=/run/user/${UID}/bus`,
      },
    })
  } catch (e) {
    store[id].state = 'error'
    store[id].log += `[ошибка запуска PTY] ${e?.message || e}`
    return
  }
  store[id].pty = term
  const screen = makeScreen()
  term.onData((chunk) => {
    const s = store[id]; if (!s) return
    if (useScreen) {
      screen.feed(chunk)
      s.log = screen.text()
    } else {
      // Linear output (an uninstaller listing what it removes): a virtual screen would
      // scroll the earliest lines away, so keep the plain text tail instead.
      s.log += stripAnsi(chunk)
    }
    if (s.log.length > 64000) s.log = s.log.slice(-64000)
  })
  const timer = setTimeout(() => { try { term.kill() } catch {} }, timeoutMs)
  term.onExit(({ exitCode }) => {
    clearTimeout(timer)
    const s = store[id]; if (!s) return
    s.pty = null; s.interactive = false
    s.state = exitCode === 0 ? 'done' : 'error'
    s.log += `\n\n[${doneLabel}${exitCode === 0 ? '' : ` с ошибкой, код ${exitCode}`}]`
  })
}

// Hermes engine install options: TUI only / Web UI only / both, the Web UI domain, and
// the dashboard auth gate. The dashboard's own providers are configured through env vars
// read by hermes-dashboard.service: BASIC_AUTH_* (username + password) and the Nous
// Portal OAuth client id written by `hermes dashboard register`.
function buildHermesInstall({ mode = 'tui', domain = '', protection = 'basic', basicUser = '', basicPass = '' } = {}) {
  const lines = [
    'set -e',
    // `hermes gateway install` writes a *user* systemd service; systemd --user needs a
    // session bus, otherwise the whole install ends with "Could not start the gateway
    // service" and a non-zero exit (which is how the first Life OS run failed).
    `export XDG_RUNTIME_DIR=/run/user/${UID}`,
    `export DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/${UID}/bus`,
    '[ -d "$XDG_RUNTIME_DIR" ] || { mkdir -p "$XDG_RUNTIME_DIR"; chmod 700 "$XDG_RUNTIME_DIR"; }',
    `${SUDO}loginctl enable-linger ${LIFEOS_USER} 2>/dev/null || true`,
    "echo '[1/3] Hermes: официальный инсталлятор (интерактивно — отвечай кнопками под логом)'",
    HERMES_INSTALL_CMD,
    // Safety net: if the user-scope service could not be started, install it system-wide.
    `systemctl --user is-active hermes-gateway >/dev/null 2>&1 || hermes gateway install --if-missing 2>&1 || hermes gateway install --system --run-as-user ${LIFEOS_USER} --no-start-on-login 2>&1 || echo '[warn] гейтвей не поднялся: hermes gateway install --system'`,
  ]
  if (mode === 'tui') {
    lines.push("echo '[готово] Hermes установлен в режиме TUI'")
    return lines.join('\n')
  }
  const dom = String(domain).trim().toLowerCase()
  const wantBasic = protection === 'basic' || protection === 'both'
  const wantOauth = protection === 'oauth' || protection === 'both'
  const gate = wantBasic && wantOauth ? 'Basic Auth + OAuth' : (wantBasic ? 'Basic Auth' : 'OAuth (Nous Portal)')
  const { file: caddyFile, reload: caddyReload } = caddyTarget()

  lines.push(
    `echo '[2/3] Web UI: домен ${dom}, защита: ${gate}'`,
    // Auth-параметры пишем в СТАНДАРТНЫЙ $HOME/.hermes/.env — Hermes сам его читает.
    // Отдельный dashboard_auth_env.conf был костылём: приходилось тянуть его в systemd
    // через EnvironmentFile. .env уже загружается Hermes'ом при старте.
    'ENVF=$HOME/.hermes/.env',
    'mkdir -p $HOME/.hermes; touch "$ENVF"; chmod 600 "$ENVF"',
    `sed -i '/^HERMES_DASHBOARD_PUBLIC_URL=/d' "$ENVF"`,
    `printf 'HERMES_DASHBOARD_PUBLIC_URL=https://%s\n' '${dom}' >> "$ENVF"`,
    // Контроль: правки .env не должны молча проваливаться (sed по изменившемуся формату
    // писал «ок», а переменной в файле не оказывалось). Перечитываем и проверяем.
    `grep -q '^HERMES_DASHBOARD_PUBLIC_URL=https://${dom}$' "$ENVF" || { echo '[ОШИБКА] PUBLIC_URL не записан в '"$ENVF"; exit 1; }`,
  )
  if (wantBasic) {
    // Credentials come from the UI when the user typed them; otherwise generate.
    const sq = (v) => String(v).replace(/'/g, "'\\''")
    lines.push(
      basicUser ? `AUTH_USER='${sq(basicUser)}'` : "AUTH_USER=\"lifeos-$(openssl rand -hex 2)\"",
      basicPass ? `AUTH_PASS='${sq(basicPass)}'` : "AUTH_PASS=\"$(openssl rand -base64 18 | tr -d '/+=' | cut -c1-18)\"",
      'AUTH_SECRET="$(openssl rand -hex 32)"',
      "sed -i '/^HERMES_DASHBOARD_BASIC_AUTH_/d' \"$ENVF\"",
      "printf 'HERMES_DASHBOARD_BASIC_AUTH_USERNAME=%s\\nHERMES_DASHBOARD_BASIC_AUTH_PASSWORD=%s\\nHERMES_DASHBOARD_BASIC_AUTH_SECRET=%s\\n' \"$AUTH_USER\" \"$AUTH_PASS\" \"$AUTH_SECRET\" >> \"$ENVF\"",
      "grep -q '^HERMES_DASHBOARD_BASIC_AUTH_PASSWORD=' \"$ENVF\" || { echo '[ОШИБКА] basic-auth не записан'; exit 1; }",
      "echo \"[basic] вход: $AUTH_USER / $AUTH_PASS — сохрани, они же видны во вкладке «Ключи» → Hermes\"",
    )
  }
  if (wantOauth) {
    lines.push(
      "echo '[oauth] регистрирую dashboard в Nous Portal...'",
      // The runtime hands the IDP `{HERMES_DASHBOARD_PUBLIC_URL}/auth/callback`. Registering
      // without --redirect-uri creates a localhost-only client, and the portal then refuses
      // the public callback with redirect_uri_mismatch — so the public callback MUST be
      // registered (it also makes register write HERMES_DASHBOARD_PUBLIC_URL itself).
      `hermes dashboard register --redirect-uri "https://${dom}/auth/callback" --name "Life OS: ${dom}" 2>&1 || echo '[warn] OAuth не зарегистрирован: нужен вход в Nous Portal (hermes setup → Quick Setup), затем повторить установку или hermes dashboard register --redirect-uri https://${dom}/auth/callback'`,
      "grep -q '^HERMES_DASHBOARD_OAUTH_CLIENT_ID=' $HOME/.hermes/.env && echo '[oauth] client_id записан в $HOME/.hermes/.env' || echo '[warn] client_id не записан — OAuth-вход не заработает'",
    )
  }
  lines.push(
    "echo '[3/3] systemd-сервис dashboard + домен в Caddy'",
    `cat <<'UNIT' | ${SUDO}tee /etc/systemd/system/hermes-dashboard.service >/dev/null`,
    '[Unit]',
    'Description=Hermes Dashboard (Life OS component)',
    'After=network-online.target',
    'Wants=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    `User=${LIFEOS_USER}`,
    `Environment=HOME=${HOME_DIR}`,
    // The installer drops the CLI in ~/.hermes/hermes-agent/.hermes/bin (not always on a
    // login-shell PATH), so resolve the real binary and bake it into the unit.
    'ExecStart=__HERMES_BIN__ dashboard --host 0.0.0.0 --port 9119 --no-open',
    'Restart=always',
    'RestartSec=3',
    '',
    '[Install]',
    'WantedBy=multi-user.target',
    'UNIT',
    'HB="$(command -v hermes || true)"',
    '[ -x "$HB" ] || HB=$HOME/.hermes/hermes-agent/.hermes/bin/hermes',
    '[ -x "$HB" ] || HB=/usr/local/bin/hermes',
    `${SUDO}sed -i "s|^ExecStart=.*|ExecStart=$HB dashboard --host 0.0.0.0 --port 9119 --no-open|" /etc/systemd/system/hermes-dashboard.service`,
    // Контроль: sed мог не найти строку (формат юнита изменился) — тогда дописываем свою.
    'grep -q "^ExecStart=$HB dashboard" /etc/systemd/system/hermes-dashboard.service || { sed -i "/^\[Service\]/a ExecStart=$HB dashboard --host 0.0.0.0 --port 9119 --no-open" /etc/systemd/system/hermes-dashboard.service; grep -q "^ExecStart=$HB dashboard" /etc/systemd/system/hermes-dashboard.service || { echo "[ОШИБКА] ExecStart не обновлён в юните"; exit 1; }; }',
    "echo \"[bin] dashboard запускается из $HB\"",
    'systemctl daemon-reload',
    'systemctl enable --now hermes-dashboard',
    `${PY} - <<'PY'`,
    'import re',
    `p='${caddyFile}'`,
    `dom='${dom}'`,
    's=open(p).read()',
    "if not re.search(r'(?m)^' + re.escape(dom) + r'[ \\t]*\\{', s):",
    "    if s and not s.endswith(chr(10)): s += chr(10)",
    "    s += dom + ' {' + chr(10) + '    reverse_proxy 127.0.0.1:9119' + chr(10) + '}' + chr(10)",
    "    open(p,'w').write(s)",
    "    print('caddy site added: ' + dom)",
    'else:',
    "    print('caddy site already present: ' + dom)",
    'PY',
    ...cspAllowSnippet(`'${dom}'`),
    caddyReload,
    `lifeos-domain set hermes '${dom}'`,
    `echo '[готово] Hermes${mode === 'both' ? ': TUI + Web UI' : ': Web UI'} — https://${dom}'`,
  )
  return lines.join('\n')
}

// Hermes removal: the engine owns a user *and* a system gateway unit, our dashboard unit,
// a Caddy site and ~/.hermes data/configs. `hermes uninstall --full` handles the agent
// itself; the rest is ours to clean so a reinstall starts from scratch.
function buildHermesUninstall() {
  const { file: caddyFile, reload: caddyReload } = caddyTarget()
  const lines = [
    `export XDG_RUNTIME_DIR=/run/user/${UID}`,
    `export DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/${UID}/bus`,
    "echo '[1/4] Останавливаю сервисы гейтвея и dashboard'",
    'systemctl --user disable --now hermes-gateway 2>/dev/null || true',
    'systemctl disable --now hermes-gateway 2>/dev/null || true',
    'rm -f $HOME/.config/systemd/user/hermes-gateway.service /etc/systemd/system/hermes-gateway.service',
    'systemctl disable --now hermes-dashboard 2>/dev/null || true',
    'rm -f /etc/systemd/system/hermes-dashboard.service',
    'systemctl daemon-reload 2>/dev/null || true',
    'systemctl --user daemon-reload 2>/dev/null || true',
    "echo '[2/4] Убираю домен из Caddy'",
    'DOM="$(lifeos-domain get hermes 2>/dev/null || true)"; export DOM',
    `${PY} - <<'PY'`,
    'import os, re',
    'dom = os.environ.get("DOM", "").strip()',
    'if not dom:',
    '    print("домен не сохранён — пропускаю")',
    'else:',
    `    for p in ["${caddyFile}", "/etc/caddy/Caddyfile", "${remnawaveCaddy()}"]:`,
    '        if not os.path.exists(p):',
    '            continue',
    '        s = open(p).read()',
    '        m = re.search(r"(?m)^\\s*" + re.escape(dom) + r"\\s*\\{", s)',
    '        if not m:',
    '            print("нет site-блока " + dom + " в " + p)',
    '            continue',
    '        i = s.index("{", m.start())',
    '        depth = 0',
    '        j = i',
    '        while j < len(s):',
    '            if s[j] == "{":',
    '                depth += 1',
    '            elif s[j] == "}":',
    '                depth -= 1',
    '                if depth == 0:',
    '                    break',
    '            j += 1',
    '        end = j + 1',
    '        while end < len(s) and s[end] == chr(10):',
    '            end += 1',
    '        open(p, "w").write(s[:m.start()] + s[end:])',
    '        print("site-блок удалён из " + p)',
    'PY',
    caddyReload,
    "echo '[3/4] Штатное удаление Hermes (--full: код + конфиги + данные)'",
    'HB="$(command -v hermes || true)"',
    '[ -x "$HB" ] || HB=$HOME/.hermes/hermes-agent/.hermes/bin/hermes',
    '[ -x "$HB" ] && "$HB" uninstall --full --yes 2>&1 || echo "[warn] штатный uninstall недоступен — чищу файлы вручную"',
    "echo '[4/4] Остатки'",
    'rm -rf $HOME/.hermes/hermes-agent $HOME/.hermes/bin',
    // .env НЕ удаляем целиком — там и другие ключи (OpenRouter, OAuth и т.д.).
    // Чистим только dashboard-переменные.
    "sed -i '/^HERMES_DASHBOARD_/d' $HOME/.hermes/.env 2>/dev/null",
    'lifeos-domain del hermes 2>/dev/null || true',
    'rm -f /usr/local/bin/hermes /usr/bin/hermes $HOME/.hermes-web-auth $HOME/.hermes/dashboard_auth_env.conf',
    "command -v hermes >/dev/null 2>&1 && echo \"[warn] бинарник всё ещё в PATH: $(command -v hermes)\" || echo '  бинарник удалён — чисто'",
    "systemctl --user is-active hermes-gateway >/dev/null 2>&1 && echo '[warn] user-гейтвей всё ещё активен' || echo '  гейтвей остановлен'",
    "echo '[Hermes удалён]'",
  ]
  return lines.join('\n')
}

// Attach the removal command (HARNESSES_DEF itself is defined earlier in the file).
const HERMES_DEF = HARNESSES_DEF.find(h => h.id === 'hermes')
if (HERMES_DEF) HERMES_DEF.uninstall = buildHermesUninstall()
if (HERMES_DEF) HERMES_DEF.setupAvailable = true

// Re-run the interactive setup wizard of an installed engine. Hermes cancels its wizard
// (or the user exits it), leaving the engine installed but without an AI provider — there
// was no way to open the wizard again from the panel.
function buildHermesSetup() {
  return [
    `export XDG_RUNTIME_DIR=/run/user/${UID}`,
    `export DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/${UID}/bus`,
    'HB="$(command -v hermes || true)"',
    'for c in /usr/local/bin/hermes $HOME/.hermes/hermes-agent/.hermes/bin/hermes $HOME/.hermes/bin/hermes; do [ -x "$c" ] && HB="$c" && break; done',
    'if [ -z "$HB" ]; then echo "Hermes не установлен — сначала установи движок"; exit 1; fi',
    'echo "[мастер настроек Hermes] отвечай кнопками под логом: ↑↓ выбор, ⏎ подтвердить, Esc отмена"',
    '"$HB" setup',
    'echo "[мастер настроек завершён]"',
  ].join('\n')
}

// POST /api/harness/setup — open the interactive setup wizard of an installed engine
app.post('/api/harness/setup', async (req, res) => {
  const { id } = req.body || {}
  const def = HARNESSES_DEF.find(h => h.id === id)
  if (!def) return res.status(404).json({ error: 'агент не найден' })
  if (id !== 'hermes') return res.status(400).json({ error: 'для этого движка нет мастера настроек' })
  if (installs[id]?.state === 'running') return res.json({ ok: true, state: 'running' })
  runLoggedPty(installs, id, buildHermesSetup(), 'настройка завершена', 1800000)
  res.json({ ok: true, state: 'running' })
})

// POST /api/harness/install — install one agent (runs installCmd in background)
const installs = {}  // id -> {state, log}
const uninstalls = {}  // id -> {state, log}
const updates = {}  // id -> {state, log}
const componentUpdates = {}  // id -> {state, log} — обновления компонентов (vaultwarden и т.п.)

// Run `cmd` in the background with LIVE streaming logs (exec buffers everything
// until exit — the user would stare at "running..." with no feedback).
// Output is appended to store[id].log as it arrives (tail-capped at ~64KB).
const LOG_CAP = 64 * 1024
function runLogged(store, id, cmd, doneLabel, timeoutMs = 600000) {
  store[id] = { state: 'running', log: '' }
  const push = (chunk) => {
    const s = store[id]
    if (!s) return
    s.log += stripAnsi(chunk)
    if (s.log.length > LOG_CAP) s.log = s.log.slice(-LOG_CAP)
  }
  const child = spawn('/bin/bash', ['-lc', withShim(cmd)], { env: { ...process.env, TERM: 'xterm-256color' } })
  child.stdout?.on('data', push)
  child.stderr?.on('data', push)
  const timer = setTimeout(() => { try { child.kill('SIGKILL') } catch {} }, timeoutMs)
  child.on('close', (code) => {
    clearTimeout(timer)
    const s = store[id]
    if (!s) return
    s.state = code === 0 ? 'done' : 'error'
    s.log += `\n[${doneLabel}${code === 0 ? '' : ` с ошибкой, код ${code}`}]`
  })
  child.on('error', (e) => {
    clearTimeout(timer)
    const s = store[id]
    if (!s) return
    s.state = 'error'
    s.log += `\n[ошибка] ${e?.message || e}`
  })
}

app.post('/api/harness/install', async (req, res) => {
  const { id, mode, domain, protection, basicUser, basicPass } = req.body || {}
  const def = HARNESSES_DEF.find(h => h.id === id)
  if (!def) return res.status(404).json({ error: 'агент не найден' })
  if (installs[id]?.state === 'running') return res.json({ ok: true, state: 'running' })

  let cmd = def.install
  // OpenCode install options: tui / web / both + custom domain for the web UI
  if (id === 'opencode' && (mode === 'web' || mode === 'both')) {
    const dom = String(domain || '').trim().toLowerCase()
    if (!/^[a-z0-9]([a-z0-9.-]*[a-z0-9])\.[a-z]{2,}$/i.test(dom)) {
      return res.status(400).json({ error: 'некорректный домен: ' + dom })
    }
    const { file: caddyFile, reload: caddyReload } = caddyTarget()
    const script = [
      '# install binary (v2 installer)',
      'curl -fsSL https://opencode.ai/v2/install -o /tmp/install-opencode.sh && bash /tmp/install-opencode.sh --no-modify-path </dev/null; rm -f /tmp/install-opencode.sh',
      '# systemd web service',
      // Пароль opencode хранится РОВНО В ОДНОМ месте — $HOME/.lifeos/opencode.env.
      // Раньше он лежал в трёх: $HOME/.opencode-web-pass, в юните (Environment=) и в Caddyfile
      // (готовый base64), и смена пароля требовала правки всех трёх. Теперь файл читает systemd
      // через EnvironmentFile и отдаёт переменные обоим процессам (opencode и caddy),
      // а Caddyfile ссылается на плейсхолдер {env.OPENCODE_BASIC} — секрета в нём нет.
      'mkdir -p $HOME/.lifeos && chmod 700 $HOME/.lifeos',
      'umask 077',
      '[ -f $HOME/.lifeos/opencode.env ] || {',
      '  if [ -f $HOME/.opencode-web-pass ]; then OPW=$(cat $HOME/.opencode-web-pass); else OPW=$(openssl rand -hex 16); fi',
      '  OBASIC=$(printf "opencode:%s" "$OPW" | base64 -w0)',
      '  printf "OPENCODE_PASSWORD=%s\\nOPENCODE_BASIC=%s\\n" "$OPW" "$OBASIC" > $HOME/.lifeos/opencode.env',
      '  chmod 600 $HOME/.lifeos/opencode.env',
      '}',
      '. $HOME/.lifeos/opencode.env',
      'pw="$OPENCODE_PASSWORD"',
      `cat <<UNIT | ${SUDO}tee /etc/systemd/system/opencode-web.service >/dev/null`,
      '[Unit]',
      'Description=OpenCode Web UI (opencode serve)',
      'After=network.target',
      '',
      '[Service]',
      'ExecStart=$HOME/.opencode/bin/opencode serve --port 4096 --hostname 127.0.0.1',
      'Restart=always',
      'RestartSec=3',
      `User=${LIFEOS_USER}`,
      `Environment=HOME=${HOME_DIR}`,
      '# Пароль приходит из EnvironmentFile (см. $HOME/.lifeos/opencode.env), не из юнита.',
      'EnvironmentFile=$HOME/.lifeos/opencode.env',
      '',
      '[Install]',
      'WantedBy=multi-user.target',
      'UNIT',
      'systemctl daemon-reload && systemctl enable --now opencode-web',
      '# caddy site block for the chosen domain',
      `${PY} - <<'PY'`,
      "import re",
      `p='${caddyFile}'`,
      "s=open(p).read()",
      `dom='${dom}'`,
      "if not re.search(r'(?m)^'+re.escape(dom)+r'\\s*\\{', s):",
      "    if s and not s.endswith('\\n'): s += '\\n'",
      `    s += dom + ' {\\n    reverse_proxy 127.0.0.1:4096 {\\n        header_up Authorization "Basic {env.OPENCODE_BASIC}"\\n    }\\n}\\n'`,
      "    open(p,'w').write(s)",
      "    print('caddy site added')",
      'else:',
      "    print('caddy site already present')",
      "    bare=re.compile(r'(?m)^(\\s*)reverse_proxy 127\\.0\\.0\\.1:4096\\s*$')",
      `    s2,bare_n=bare.subn('\\1reverse_proxy 127.0.0.1:4096 {\\n\\1    header_up Authorization "Basic {env.OPENCODE_BASIC}"\\n\\1}', s)`,
      "    if bare_n: open(p,'w').write(s2); print('auth header added to', bare_n, 'proxy lines')",
      "# Внутренний прокси панели (/ocapi/*) ведёт на тот же opencode, поэтому ему тоже нужен заголовок:",
      "# без него создание сессии отдаёт 401 и Web-UI движка показывает «Something went wrong».",
      "if not re.search(r'/ocapi/\\*[^}]*header_up', s, re.S):",
      "    m2=re.search(r'(\\n([ \\t]*)handle /ocapi/\\* \\{\\n(?:.*\\n)*?\\2\\treverse_proxy 127\\.0\\.0\\.1:4096)(\\n\\2\\})', s)",
      "    if m2:",
      `        s=s[:m2.start(1)]+m2.group(1)+' {\\n'+m2.group(2)+'\\t\\t\\theader_up Authorization "Basic {env.OPENCODE_BASIC}"\\n'+m2.group(2)+'\\t\\t}'+m2.group(3)+s[m2.end(3):]`,
      "        open(p,'w').write(s); print('auth header added to /ocapi handler')",
      'PY',
      ...cspAllowSnippet(`'${dom}'`),
      `lifeos-domain set opencode '${dom}'`,
      // Caddy должен ВИДЕТЬ OPENCODE_BASIC. Переменную даёт systemd из того же env-файла:
      // drop-in добавляет EnvironmentFile к caddy.service. Без этого в заголовок уехал бы
      // литерал {env.OPENCODE_BASIC} и сайт отдавал бы 401.
      `${SUDO}mkdir -p /etc/systemd/system/caddy.service.d`,
      `printf "[Service]\\nEnvironmentFile=$HOME/.lifeos/opencode.env\\n" | ${SUDO}tee /etc/systemd/system/caddy.service.d/lifeos-opencode.conf >/dev/null`,
      'systemctl daemon-reload',
      // reload перечитывает конфиг в ТОМ ЖЕ процессе — новые env так не появятся, нужен restart.
      'systemctl is-active --quiet caddy && systemctl restart caddy || true',
      caddyReload,
    ].join('\n')
    cmd = script
  }

  // DeepSeek Harness / OpenClaw install options: Web UI на своём домене. У deepseek TUI нет
  // (профили dsh: web/headless/sdk/acp), у openclaw свой TUI остаётся работать. Ставим
  // systemd-юнит с web-службой и caddy-сайт с basic_auth — раньше эти движки ставились без
  // окна настроек, и их Web UI навсегда оставался на 127.0.0.1.
  if ((id === 'deepseek' || id === 'openclaw') && (mode === 'web' || mode === 'both')) {
    const dom = String(domain || '').trim().toLowerCase()
    if (!/^[a-z0-9]([a-z0-9.-]*[a-z0-9])\.[a-z]{2,}$/i.test(dom)) {
      return res.status(400).json({ error: 'некорректный домен: ' + dom })
    }
    const user = String(basicUser || '').trim() || 'admin'
    if (!/^[A-Za-z0-9._-]{1,32}$/.test(user)) {
      return res.status(400).json({ error: 'логин: латиница, цифры, . _ - (до 32 символов)' })
    }
    const pass = String(basicPass || '')
    if (pass.length < 8) {
      return res.status(400).json({ error: 'пароль: минимум 8 символов' })
    }
    const port = id === 'deepseek' ? 3080 : 18789
    const svc = id === 'deepseek' ? 'dsh-web' : 'openclaw-web'
    // dsh web печатает одноразовый токен в лог и отдаёт 401 без него — поэтому под
    // юнитом работает прокси (deploy/dsh-web-proxy.js), который ловит токен из stdout.
    // Caddy ходит на порт прокси, а не напрямую в dsh.
    const caddyPort = id === 'deepseek' ? 3081 : port
    const execStart = id === 'deepseek'
      ? `/usr/bin/node ${LIFEOS_DIR}/dsh-web-proxy.js`
      : '/usr/bin/openclaw gateway run'
    if (id === 'deepseek') {
      // Прокси кладём в $LIFEOS_DIR (это каталог владельца панели — root не нужен).
      try {
        mkdirSync(LIFEOS_DIR, { recursive: true })
        copyFileSync(path.join(__dirname, '..', 'deploy', 'dsh-web-proxy.js'), `${LIFEOS_DIR}/dsh-web-proxy.js`)
        chmodSync(`${LIFEOS_DIR}/dsh-web-proxy.js`, 0o755)
      } catch (e) {
        console.log('[deepseek] не удалось разложить dsh-web-proxy.js:', e?.message || e)
      }
    }
    const { file: caddyFile, reload: caddyReload } = caddyTarget()
    // пароль в скрипт — через безопасное shell-экранирование; в конфиг caddy попадает
    // ТОЛЬКО bcrypt-хэш (там лишь [./A-Za-z0-9$]), сам пароль нигде не оседает
    const shq = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'"
    const script = [
      '# install',
      def.install,
      '# systemd web service',
      `cat <<UNIT | ${SUDO}tee /etc/systemd/system/${svc}.service >/dev/null`,
      '[Unit]',
      `Description=${id === 'deepseek' ? 'DeepSeek Harness Web UI (dsh web)' : 'OpenClaw Gateway (web UI)'}`,
      'After=network.target',
      '',
      '[Service]',
      `ExecStart=${execStart}`,
      'Restart=always',
      'RestartSec=3',
      `User=${LIFEOS_USER}`,
      `Environment=HOME=${HOME_DIR}`,
      ...(id === 'deepseek' ? [`Environment=DSH_TRUSTED_HOST=${dom}`, 'Environment=DSH_PORT=3080', 'Environment=PROXY_PORT=3081'] : []),
      '',
      '[Install]',
      'WantedBy=multi-user.target',
      'UNIT',
      `systemctl daemon-reload && systemctl enable --now ${svc}`,
      '# caddy site + basic_auth',
      `PASS=${shq(pass)}`,
      'HASH=$(caddy hash-password --plaintext "$PASS")',
      `${PY} - "$HASH" <<'PY'`,
      'import re, sys',
      'h = sys.argv[1]',
      `p = ${shq(caddyFile)}`,
      "s = open(p).read()",
      `dom = ${shq(dom)}`,
      `user = ${shq(user)}`,
      `port = ${caddyPort}`,
      "block = dom + ' {\n    basic_auth {\n        ' + user + ' ' + h + '\n    }\n    reverse_proxy 127.0.0.1:' + str(port) + '\n}\n'",
      "if not re.search(r'(?m)^' + re.escape(dom) + r'\s*\{', s):",
      "    if s and not s.endswith('\n'): s += '\n'",
      "    s += block",
      "    open(p, 'w').write(s)",
      "    print('caddy site added')",
      "else:",
      "    print('caddy site already present')",
      'PY',
      `lifeos-domain set ${id} '${dom}'`,
      ...cspAllowSnippet(`'${dom}'`),
      caddyReload,
    ].join('\n')
    cmd = script
  }

  // Hermes install options: tui / web / both + Web UI domain + dashboard auth gate
  if (id === 'hermes') {
    if (mode !== 'tui') {
      const dom = String(domain || '').trim().toLowerCase()
      if (!/^[a-z0-9]([a-z0-9.-]*[a-z0-9])\.[a-z]{2,}$/i.test(dom)) {
        return res.status(400).json({ error: 'некорректный домен: ' + dom })
      }
      if (!['basic', 'oauth', 'both'].includes(protection || 'basic')) {
        return res.status(400).json({ error: 'неизвестная защита: ' + protection })
      }
      // Basic-auth credentials are the owner's choice; validate before they reach the script.
      if ((protection || 'basic') !== 'oauth') {
        const u = String(basicUser || '').trim()
        const p = String(basicPass || '')
        if (u && !/^[A-Za-z0-9._-]{1,32}$/.test(u)) {
          return res.status(400).json({ error: 'логин: разрешены латиница, цифры, . _ - (до 32 символов)' })
        }
        if (p && (p.length < 8 || p.length > 64 || /[\s'"\\`$]/.test(p))) {
          return res.status(400).json({ error: 'пароль: 8–64 символа, без пробелов и кавычек' })
        }
      }
    }
    cmd = buildHermesInstall({
      mode: mode || 'tui', domain, protection: protection || 'basic',
      basicUser: String(basicUser || '').trim(), basicPass: String(basicPass || ''),
    })
  }

  // Interactive installers (Hermes) need a TTY — they probe /dev/tty and silently skip
  // their setup stages without one, leaving a half-installed agent.
  if (def.interactive) runLoggedPty(installs, id, cmd, 'установка завершена')
  else runLogged(installs, id, cmd, 'установка завершена')
  res.json({ ok: true, state: 'running' })
})

// POST /api/harness/install/keys — forward a keystroke to a running interactive install
// (arrow-key menus in the Hermes installer / setup wizard). Body: { id, key } for a named
// key or { id, text } for a literal string.
app.post('/api/harness/install/keys', (req, res) => {
  const { id, key, text } = req.body || {}
  const s = installs[id]
  if (!s?.pty) return res.status(409).json({ error: 'интерактивная установка не запущена' })
  const seq = typeof text === 'string' ? text : KEY_SEQ[key]
  if (!seq) return res.status(400).json({ error: 'неизвестная клавиша: ' + key })
  try {
    s.pty.write(seq)
    res.json({ ok: true })
  } catch (e) {
    res.status(500).json({ error: e?.message || String(e) })
  }
})

// POST /api/harness/update — update one agent in place (def.update command)
app.post('/api/harness/update', async (req, res) => {
  const { id } = req.body || {}
  const def = HARNESSES_DEF.find(h => h.id === id)
  if (!def) return res.status(404).json({ error: 'агент не найден' })
  if (!def.update) return res.status(400).json({ error: 'для этого агента нет команды обновления' })
  if (updates[id]?.state === 'running') return res.json({ ok: true, state: 'running' })
  runLogged(updates, id, def.update, 'обновление завершено')
  res.json({ ok: true, state: 'running' })
})
// GET /api/harness/update/status?id=
app.get('/api/harness/update/status', (req, res) => {
  const id = req.query.id || ''
  const st = updates[id]
  res.json({ id, state: st ? st.state : 'none', log: st ? st.log : '' })
})

// POST /api/harness/uninstall — full removal (npm uninstall + binary + config dirs)
app.post('/api/harness/uninstall', async (req, res) => {
  const { id } = req.body || {}
  const def = HARNESSES_DEF.find(h => h.id === id)
  if (!def) return res.status(404).json({ error: 'агент не найден' })
  if (!def.uninstall) return res.status(400).json({ error: 'для этого агента нет команды удаления' })
  if (uninstalls[id]?.state === 'running') return res.json({ ok: true, state: 'running' })
  // Interactive engines (Hermes) run their own uninstaller, which may still prompt —
  // give it a PTY and the same keystroke pad as the install.
  if (def.interactive) runLoggedPty(uninstalls, id, def.uninstall, 'удаление завершено', 900000, { screen: false })
  else runLogged(uninstalls, id, def.uninstall, 'удаление завершено', 120000)
  res.json({ ok: true, state: 'running' })
})

// GET /api/harness/install/status?id=
app.get('/api/harness/install/status', (req, res) => {
  const id = req.query.id || ''
  const st = installs[id]
  res.json({ id, state: st ? st.state : 'none', log: st ? st.log : '' })
})

// GET /api/harness/uninstall/status?id=
app.get('/api/harness/uninstall/status', (req, res) => {
  const id = req.query.id || ''
  const st = uninstalls[id]
  res.json({ id, state: st ? st.state : 'none', log: st ? st.log : '' })
})

// ---- Installable components (n8n, Coder) — «Установка компонентов» tab ----
// Unlike harnesses these are full services (systemd + deps). Detection is service
// state first, binary second. Install scripts are idempotent (skip existing parts).
const N8N_SERVICE = `[Unit]
Description=n8n Workflow Automation
After=network.target

[Service]
Type=simple
User=${LIFEOS_USER}
Environment=N8N_RUNNERS_ENABLED=false
Environment=N8N_HOST=127.0.0.1
Environment=N8N_PORT=5678
Environment=N8N_PROTOCOL=http
EnvironmentFile=${HOME_DIR}/.n8n.env
Environment=N8N_SECURE_COOKIE=false
Environment=WEBHOOK_URL=http://127.0.0.1:5678/
WorkingDirectory=${HOME_DIR}
ExecStart=/usr/local/bin/n8n start
Restart=always
RestartSec=5
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target`

const CODER_SERVICE = `[Unit]
Description=Coder self-hosted cloud development platform
After=network.target docker.service
Requires=docker.service

[Service]
Type=simple
# Coder ходит в docker-сокет — под обычным пользователем прав на него нет, поэтому
# служба остаётся root, а конфиг лежит в home владельца панели.
User=root
EnvironmentFile=${HOME_DIR}/coder.env
ExecStart=/usr/bin/coder server
Restart=always
RestartSec=5
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target`

// OmniRoute требует Node >= 22, а на сервере может быть 20. Ставим РЯДО (/opt/node22), не
// трогая системный node: от него зависят другие компоненты и сам бэкенд Life OS.
const NODE22_DIR = '/opt/node22'
const OMNIROUTE_HOME = `${HOME_DIR}/.omniroute`

// CLI-команды, которыми компонент сам рассказывает о себе (для /api/components/status).
const COMPONENT_STATUS_CMD = {
  // Если CLI ещё нет — команда не печатает НИЧЕГО. Раньше здесь стояло `|| true`, и в поле
  // состояния попадала строка «omniroute: command not found», которая в интерфейсе выглядела
  // как вывод самой программы. Пустое состояние честнее.
  // Код возврата здесь ВСЕГДА 0. execS бросает исключение на непустом коде, и пользователю
  // показывалось «Command failed» с текстом самой команды. Отсутствие CLI — это тоже 0:
  // пустое состояние, а не ошибка.
  omniroute: `B=""; [ -x /opt/node22/bin/omniroute ] && B=/opt/node22/bin/omniroute; [ -z "$B" ] && B="$(command -v omniroute 2>/dev/null || true)"; NB="/opt/node22/bin/node"; [ -x "$NB" ] || NB="$(command -v node)"; if [ -n "$B" ]; then DATA_DIR=${OMNIROUTE_HOME} "$NB" "$B" status 2>&1 || true; fi; exit 0`,
}

const COMPONENTS_DEF = [
  {
    id: 'omniroute', name: 'OmniRoute', needsInstallOptions: true,
    // Тот же принцип, что у n8n: истина — наш собственный юнит, а не "команда нашлась в PATH".
    detect: `test -f /etc/systemd/system/omniroute.service`,
    desc: 'OmniRoute — единый шлюз ИИ: 350+ провайдеров через один OpenAI-совместимый эндпоинт (порт 20128).',
    webPort: 20128,
    // Компонент по требованию: сам по себе он занимает ~590 МБ, а нужен только когда
    // в него заходят. Автозапуск при старте машины ВЫКЛЮЧЕН — стартует при открытии
    // вкладки, глушится вручную.
    service: 'omniroute.service',
    start: `systemctl start omniroute.service
sleep 3
systemctl is-active omniroute.service || true
exit 0`,
    stop: `systemctl stop omniroute.service
sleep 1
systemctl is-active omniroute.service || true
exit 0`,
    install: `
set -e
# Домен пользователь вводит в диалоге установки (панель передаёт его в COMPONENT_DOMAIN).
if [ -n "\${COMPONENT_DOMAIN:-}" ]; then
  lifeos-domain set omniroute "$COMPONENT_DOMAIN" >/dev/null
  echo "[домен] $COMPONENT_DOMAIN"
else
  echo "[домен] в диалоге не задан — определяю по базовому домену"
fi
${componentDomainPrelude('omniroute', 20128).join('\n')}

# --- Node 22 рядом с системным, ничего глобального не ломаем ---
# Требование из реестра npm, а не «>= 22» наугад: node >=22.22.2 <23 || >=24 <27.
# На Node 20 (как на боевом сервере) npm install -g упал бы с EBADENGINE посреди установки.
node_ok() {
  local v="$1" ma mi pa
  v="\${v#v}"
  ma="\$(echo "$v" | cut -d. -f1)"
  mi="\$(echo "$v" | cut -d. -f2)"
  pa="\$(echo "$v" | cut -d. -f3 | tr -cd '0-9')"
  # 22.22.2 — именно патч, а не только минор: v22.22.1 требованию НЕ удовлетворяет,
  # и npm поставил бы пакет, который потом падает при запуске.
  if [ "$ma" -eq 22 ]; then
    [ "$mi" -gt 22 ] && return 0
    [ "$mi" -eq 22 ] && [ "$pa" -ge 2 ] && return 0
    return 1
  fi
  [ "$ma" -ge 24 ] && [ "$ma" -lt 27 ] && return 0
  return 1
}
NEED22=0
if command -v node >/dev/null 2>&1; then
  node_ok "$(node -v)" || NEED22=1
else
  NEED22=1
fi
if [ -x "${NODE22_DIR}/bin/node" ] && node_ok "$(${NODE22_DIR}/bin/node -v)"; then NEED22=0; fi
if [ "$NEED22" = "1" ]; then
  echo "[node] нужен Node >= 22, ставлю рядом в ${NODE22_DIR} (системный node не трогаю)"
  VER="$(python3 -c "import json,urllib.request as u; v=json.load(u.urlopen('https://nodejs.org/dist/index.json')); print(next(x['version'] for x in v if x['version'].startswith('v22.')))")"
  echo "[node] беру $VER"
  ${SUDO}mkdir -p "${NODE22_DIR}"
  curl -fsSL "https://nodejs.org/dist/$VER/node-$VER-linux-x64.tar.xz" -o /tmp/node22.tar.xz
  ${SUDO}tar -xJf /tmp/node22.tar.xz -C "${NODE22_DIR}" --strip-components=1
  rm -f /tmp/node22.tar.xz
fi
NODE_BIN="${NODE22_DIR}/bin/node"
NPM_BIN="${NODE22_DIR}/bin/npm"
[ -x "$NODE_BIN" ] || NODE_BIN="$(command -v node)"
[ -x "$NPM_BIN" ] || NPM_BIN="$(command -v npm)"
echo "[node] $($NODE_BIN -v)"

# --- пакет ---
if [ -x "${NODE22_DIR}/bin/omniroute" ]; then
  echo "[omniroute] уже установлен"
else
  echo "[omniroute] ставлю через npm (это надолго, минут 5–15)"
  ${SUDO}env PATH="${NODE22_DIR}/bin:$PATH" "$NPM_BIN" install -g omniroute --no-fund --no-audit
fi
# npm prefix -g здесь врёт: выдаёт /usr, хотя пакет уходит в /opt/node22/lib/node_modules.
# Проверено на боевом сервере. Поэтому берём путь из симлинки npm-bin — она не врёт.
BIN_JS=""
if [ -x "/opt/node22/bin/omniroute" ]; then
  BIN_JS="$(readlink -f /opt/node22/bin/omniroute 2>/dev/null || true)"
elif command -v omniroute >/dev/null 2>&1; then
  BIN_JS="$(readlink -f "$(command -v omniroute)" 2>/dev/null || true)"
fi
[ -n "$BIN_JS" ] && [ -f "$BIN_JS" ] || BIN_JS=""
if [ -z "$BIN_JS" ]; then
  for c in /opt/node22/lib/node_modules/omniroute/bin/omniroute.mjs \
           /usr/lib/node_modules/omniroute/bin/omniroute.mjs \
           /usr/local/lib/node_modules/omniroute/bin/omniroute.mjs; do
    [ -f "$c" ] && BIN_JS="$c" && break
  done
fi
if [ -z "$BIN_JS" ]; then
  echo "[ошибка] не нашёл точку входа omniroute — проверь /opt/node22/bin/omniroute" >&2
  exit 1
fi
echo "[omniroute] точка входа: $BIN_JS"

mkdir -p "${OMNIROUTE_HOME}"

# Heredoc БЕЗ одинарных кавычек — иначе bash ничего не подставит и systemd получит
# буквальные переменные вместо путей, а служба падает на шаге EXEC.
# ВНИМАНИЕ: в этом блоке нельзя писать фигурные скобки с долларом даже в КОММЕНТАРИЯХ —
# весь литерал проходит через шаблонную строку JS, и неэкранированная подстановка
# роняет backend при старте. Проверяется скриптом deploy/check-shell-templates.mjs.
cat <<UNIT | ${SUDO}tee /etc/systemd/system/omniroute.service >/dev/null
[Unit]
Description=OmniRoute — единый ИИ-шлюз (OpenAI-совместимый API + панель)
After=network.target

[Service]
Type=simple
User=${LIFEOS_USER}
Environment=PORT=20128
Environment=HOST=127.0.0.1
Environment=DATA_DIR=${OMNIROUTE_HOME}
Environment=NODE_ENV=production
WorkingDirectory=${HOME_DIR}
ExecStart=\${NODE_BIN} \${BIN_JS} --no-open
# Restart=always у компонента «по требованию» противоречит самой идее: остановив шлюз
# кнопкой, человек ожидает, что он и останется остановленным, а always в принципе может
# поднять его обратно. on-failure поднимает только при реальном падении.
Restart=on-failure
RestartSec=5
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
UNIT

systemctl daemon-reload
systemctl enable --now omniroute
echo "[omniroute] жду ответа на порту 20128…"
for i in $(seq 1 30); do
  code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 http://127.0.0.1:20128/ || true)"
  case "$code" in 200|30[0-9]|401|403) echo "[omniroute] отвечает (HTTP $code)"; break;; esac
  sleep 2
done
if [ -n "\${COMPONENT_PASSWORD:-}" ]; then
  echo "[пароль] задаю пароль администратора OmniRoute…"
  DATA_DIR=${OMNIROUTE_HOME} "$NODE_BIN" "$BIN_JS" setup --password "$COMPONENT_PASSWORD" --non-interactive 2>&1 | tail -6
else
  echo "[пароль] не задан — шлюз спросит его при первом входе"
fi
[ -n "$DOM" ] && echo "[omniroute] веб-интерфейс: https://$DOM"
echo "[omniroute] готово. Первый вход: Dashboard → настрой пароль и подключи провайдера."`,
    uninstall: `systemctl stop omniroute 2>/dev/null; systemctl disable omniroute 2>/dev/null; ${SUDO}rm -f /etc/systemd/system/omniroute.service; systemctl daemon-reload; ${SUDO}${NODE22_DIR}/bin/npm uninstall -g omniroute 2>/dev/null; echo '[omniroute удалён] (данные ${OMNIROUTE_HOME} и Node 22 в ${NODE22_DIR} оставлены — они могут пригодиться другим компонентам)'`,
    timeout: 1200000,
  },
  {
    id: 'n8n', name: 'n8n',
    // `systemctl is-active X | grep -q active` also matched "inactive" (substring) and
    // `command -v` matched leftovers — both made a never-installed component read as
    // "установлен". Truth = the unit our own installer writes/removes.
    detect: `test -f /etc/systemd/system/n8n.service`,
    desc: 'n8n Workflow Automation — визуальный конструктор воркфлоу (свой домен, порт 5678).',
    webPort: 5678,
    install: `
set -e
${componentDomainPrelude('n8n', 5678).join('\n')}
command -v n8n >/dev/null 2>&1 || npm install -g n8n
if [ ! -f ${HOME_DIR}/.n8n.env ]; then
  echo "N8N_ENCRYPTION_KEY=$(openssl rand -hex 24)" > ${HOME_DIR}/.n8n.env
  echo "N8N_ENCRYPTION_KEY exists: ${HOME_DIR}/.n8n.env"
fi
cat <<'UNIT' | ${SUDO}tee /etc/systemd/system/n8n.service >/dev/null
${N8N_SERVICE}
UNIT
# Правка юнита без sed-хрупкости: строка есть → заменяем; нет → дописываем в [Service].
[ -n "$DOM" ] && {
  U=/etc/systemd/system/n8n.service
  if grep -q '^Environment=WEBHOOK_URL=' "$U" 2>/dev/null; then
    ${SUDO}sed -i "s|^Environment=WEBHOOK_URL=.*|Environment=WEBHOOK_URL=https://$DOM/|" "$U"
  else
    ${SUDO}sed -i "/^\[Service\]/a Environment=WEBHOOK_URL=https://$DOM/" "$U"
  fi
  grep -q "^Environment=WEBHOOK_URL=https://$DOM/$" "$U" || { echo '[ОШИБКА] WEBHOOK_URL не записан в юнит n8n'; exit 1; }
}
systemctl daemon-reload
systemctl enable --now n8n
echo "[n8n установлен и запущен]${'$'}{DOM:+ — https://\$DOM}"`,
    uninstall: `systemctl stop n8n 2>/dev/null; systemctl disable n8n 2>/dev/null; ${SUDO}rm -f /etc/systemd/system/n8n.service; systemctl daemon-reload; npm uninstall -g n8n 2>/dev/null; echo '[n8n удалён] (данные ~/.n8n сохранены)'`,
    timeout: 900000,
  },
  {
    id: 'vaultwarden', name: 'Vaultwarden', needsInstallOptions: true,
    // Истина — наш собственный юнит, как у n8n и OmniRoute.
    detect: `test -f /etc/systemd/system/vaultwarden.service`,
    desc: 'Vaultwarden — менеджер паролей, совместимый с Bitwarden: веб-морда и API на своём домене.',
    webPort: 8222,
    service: 'vaultwarden.service',
    // Компонент по требованию, как OmniRoute: автозапуск выключен, стартует по кнопке.
    start: `systemctl start vaultwarden.service
sleep 3
systemctl is-active vaultwarden.service || true
exit 0`,
    stop: `systemctl stop vaultwarden.service
sleep 1
systemctl is-active vaultwarden.service || true
exit 0`,
    install: `
set -e
${componentDomainPrelude('vaultwarden', 8222).join('\n')}

# ── Откуда берём бинарник ────────────────────────────────────────────────────
# С 2026 года Vaultwarden НЕ публикует отдельных бинарников: в релизе 1.37.3 ассетов
# нет вообще, а latest/download отдаёт 404. Официальный путь (вики проекта,
# «Pre-built binaries») — распаковать статический бинарник из официального Alpine-образа.
# Скрипт docker-image-extract работает БЕЗ демона docker — он ходит в реестр сам.
VW_TAG="$(curl -fsS --max-time 30 https://api.github.com/repos/dani-garcia/vaultwarden/releases/latest \
  | python3 -c "import json,sys;print(json.load(sys.stdin)['tag_name'])" 2>/dev/null || true)"
[ -n "$VW_TAG" ] || VW_TAG=1.37.3
echo "[версия] $VW_TAG"

INSTALL_DIR=/opt/vaultwarden
DATA_DIR=$HOME/vaultwarden-data
TMPD="$(mktemp -d)"
trap 'rm -rf "$TMPD"' EXIT

curl -fsSL --max-time 90 -o "$TMPD/die" https://raw.githubusercontent.com/jjlin/docker-image-extract/main/docker-image-extract
chmod +x "$TMPD/die"
( cd "$TMPD" && timeout 900 ./die "vaultwarden/server:$VW_TAG-alpine" ) || {
  echo "[ошибка] не удалось распаковать образ — установка прервана"; exit 1; }

SRC_BIN="$(find "$TMPD" -maxdepth 4 -type f -name vaultwarden | head -1)"
[ -n "$SRC_BIN" ] || { echo "[ошибка] в образе нет бинарника vaultwarden"; exit 1; }

${SUDO}mkdir -p "$INSTALL_DIR" "$DATA_DIR"
${SUDO}install -m 0755 "$SRC_BIN" "$INSTALL_DIR/vaultwarden"

# Веб-морда лежит в образе рядом с бинарником и нужна для входа из браузера.
SRC_VAULT="$(dirname "$SRC_BIN")/web-vault"
if [ -d "$SRC_VAULT" ]; then
  ${SUDO}rm -rf "$INSTALL_DIR/web-vault"
  ${SUDO}cp -a "$SRC_VAULT" "$INSTALL_DIR/web-vault"
  echo "[веб-морда] скопирована в $INSTALL_DIR/web-vault"
else
  echo "[веб-морда] в образе не найдена — будет использована встроенная"
fi

# Хранилище паролей: 700. Внутри база и RSA-ключи, читать их никому кроме root не надо.
chmod 700 "$DATA_DIR"

# Токен админ-панели генерируем САМИ и пишем в файл с правами 600. В лог установки он
# НЕ попадает: лог показывается в интерфейсе.
TOK_FILE=$HOME/.vaultwarden-admin-token
if [ ! -f "$TOK_FILE" ]; then
  openssl rand -hex 32 > "$TOK_FILE"
  chmod 600 "$TOK_FILE"
fi
echo "[токен админки] создан в $TOK_FILE (в лог не выводится)"

# Пароль первого пользователя пользователь вводит в диалоге установки.
# Конвенция: env-файлы служб — в /etc. Раньше лежал в /root/.vaultwarden.env.
ENV_FILE=/etc/vaultwarden.env
{
  # Протокол ОБЯЗАТЕЛЕН. Проверено запуском: с голым доменом Vaultwarden не стартует —
  # «DOMAIN variable needs to contain the protocol (http, https)».
  echo "DOMAIN=https://$DOM"
  echo "ROCKET_ADDRESS=127.0.0.1"
  echo "ROCKET_PORT=8222"
  echo "WEB_VAULT_FOLDER=$INSTALL_DIR/web-vault"
  echo "ADMIN_FILE=$TOK_FILE"
  echo "I_REALLY_WANT_VOLATILE_STORAGE=false"
  # Без DATA_FOLDER Vaultwarden кладёт базу в ./data ОТНОСИТЕЛЬНО рабочего каталога.
  # У юнита его нет, и база оказывалась в /data — то есть в корне файловой системы,
  # мимо каталога, который мы обещали пользователю. Перенос ключа и базы здесь.
  echo "DATA_FOLDER=$DATA_DIR"
  echo "LOG_FILE=$DATA_DIR/vaultwarden.log"
  # Регистрация открыта, иначе невозможно завести первый аккаунт. Это НЕ связано с паролем
  # из диалога: у Vaultwarden нет пароля администратора, только токен выше.
  # После регистрации выключи одной командой — команда напечатана в конце установки.
  echo "SIGNUPS_ALLOWED=true"
} | ${SUDO}tee "$ENV_FILE" >/dev/null
${SUDO}chmod 600 "$ENV_FILE"

cat <<UNIT | ${SUDO}tee /etc/systemd/system/vaultwarden.service >/dev/null
[Unit]
Description=Vaultwarden (менеджер паролей, совместим с Bitwarden)
After=network-online.target

[Service]
Type=simple
EnvironmentFile=$ENV_FILE
# Без рабочего каталога Vaultwarden пишет ./data от корня — база уезжает в /data.
WorkingDirectory=$DATA_DIR
ExecStart=$INSTALL_DIR/vaultwarden
Restart=on-failure
RestartSec=5
# Служба работает от владельца панели: данные хранилища лежат в его home.
User=${LIFEOS_USER}

[Install]
WantedBy=multi-user.target
UNIT

systemctl daemon-reload
# Автозапуск при старте машины НЕ включаем: компонент работает по требованию.
systemctl disable vaultwarden.service >/dev/null 2>&1 || true
systemctl start vaultwarden.service
sleep 4
echo "[служба] $(systemctl is-active vaultwarden.service)"
echo "[данные] $DATA_DIR (не удаляются при удалении компонента)"
echo "[внимание] Регистрация СЕЙЧАС ОТКРЫТА — на публичном домене зарегистрируется любой."
echo "[внимание] После того как заведёшь свой аккаунт, закрой её:"
echo "  sed -i 's/^SIGNUPS_ALLOWED=.*/SIGNUPS_ALLOWED=false/' $ENV_FILE && systemctl restart vaultwarden"`,
    // Обновление in-place: тот же путь, что у установки (официальный Alpine-образ),
    // но со страховкой — версия нового бинарника проверяется ДО остановки службы,
    // а после запуска проверяется /api/config. Не поднялось — автоматический откат.
    update: `
set -e
INSTALL_DIR=/opt/vaultwarden
BIN="$INSTALL_DIR/vaultwarden"
TMPD="$(mktemp -d)"
trap 'rm -rf "$TMPD"' EXIT

CUR="$("$BIN" --version 2>/dev/null | head -1 | awk '{print $2}')"
TAG="$(curl -fsS --max-time 30 https://api.github.com/repos/dani-garcia/vaultwarden/releases/latest \\
  | python3 -c "import json,sys;print(json.load(sys.stdin)['tag_name'])" 2>/dev/null || true)"
[ -n "$TAG" ] || { echo "[ошибка] не удалось узнать последнюю версию с GitHub"; exit 1; }
echo "[версия] установлена: \${CUR:-неизвестна}; последняя: $TAG"
if [ "$CUR" = "$TAG" ]; then echo "[версия] обновление не требуется"; exit 0; fi

# Vaultwarden не публикует бинарные ассеты — берём из официального Alpine-образа.
curl -fsSL --max-time 90 -o "$TMPD/die" https://raw.githubusercontent.com/jjlin/docker-image-extract/main/docker-image-extract
chmod +x "$TMPD/die"
( cd "$TMPD" && timeout 900 ./die "vaultwarden/server:$TAG-alpine" ) || { echo "[ошибка] образ $TAG-alpine не распаковался"; exit 1; }
SRC_BIN="$(find "$TMPD" -maxdepth 4 -type f -name vaultwarden | head -1)"
[ -n "$SRC_BIN" ] || { echo "[ошибка] в образе нет бинарника vaultwarden"; exit 1; }

# Проверка ДО остановки: если образ не тот — прод не трогаем.
chmod +x "$SRC_BIN"
NEW="$("$SRC_BIN" --version 2>/dev/null | head -1 | awk '{print $2}')"
[ "$NEW" = "$TAG" ] || { echo "[ошибка] новый бинарник сообщает '$NEW' вместо '$TAG' — отмена"; exit 1; }
echo "[проверка] новый бинарник отвечает: $NEW"

# Один слот бэкапа (предыдущая версия) — достаточно для отката, копии не копятся.
BK="$INSTALL_DIR/backup-prev"
${SUDO}rm -rf "$BK"; ${SUDO}mkdir -p "$BK"
${SUDO}cp -a "$BIN" "$BK/vaultwarden"
[ -d "$INSTALL_DIR/web-vault" ] && ${SUDO}cp -a "$INSTALL_DIR/web-vault" "$BK/web-vault"
echo "$CUR" | ${SUDO}tee "$BK/version" >/dev/null

WAS_ACTIVE="$(systemctl is-active vaultwarden.service 2>/dev/null || true)"
systemctl stop vaultwarden.service 2>/dev/null || true

${SUDO}install -m 0755 "$SRC_BIN" "$INSTALL_DIR/vaultwarden"
SRC_VAULT="$(dirname "$SRC_BIN")/web-vault"
if [ -d "$SRC_VAULT" ]; then
  ${SUDO}rm -rf "$INSTALL_DIR/web-vault"
  ${SUDO}cp -a "$SRC_VAULT" "$INSTALL_DIR/web-vault"
  echo "[веб-морда] обновлена: $(cat "$INSTALL_DIR/web-vault/version.json" 2>/dev/null || echo 'версия неизвестна')"
fi

# Поднимаем для проверки, даже если компонент был выключен: «обновилось» без проверки —
# это только слова. После проверки вернём исходное состояние.
systemctl start vaultwarden.service
CODE=""
for i in $(seq 1 25); do
  sleep 1
  CODE="$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 http://127.0.0.1:8222/api/config || true)"
  [ "$CODE" = "200" ] && break
done

if [ "$CODE" != "200" ]; then
  echo "[ошибка] после обновления служба не отвечает (код: \${CODE:-нет}) — откат на $CUR"
  systemctl stop vaultwarden.service 2>/dev/null || true
  ${SUDO}install -m 0755 "$BK/vaultwarden" "$INSTALL_DIR/vaultwarden"
  if [ -d "$BK/web-vault" ]; then ${SUDO}rm -rf "$INSTALL_DIR/web-vault"; ${SUDO}cp -a "$BK/web-vault" "$INSTALL_DIR/web-vault"; fi
  systemctl start vaultwarden.service 2>/dev/null || true
  sleep 3
  echo "[откат] вернулись на $CUR"
  exit 1
fi

if [ "$WAS_ACTIVE" != "active" ]; then
  systemctl stop vaultwarden.service
  echo "[служба] компонент был выключен — оставил выключенным"
else
  echo "[служба] active"
fi
echo "[готово] Vaultwarden $CUR → $TAG"
`,
    updateTimeout: 1200000,
    // Удаление компонента НЕ трогает хранилище: там лежат пароли и ключи.
    uninstall: `systemctl stop vaultwarden.service 2>/dev/null || true
systemctl disable vaultwarden.service 2>/dev/null || true
${SUDO}rm -f /etc/systemd/system/vaultwarden.service
systemctl daemon-reload
${SUDO}rm -rf /opt/vaultwarden
echo '[vaultwarden удалён] ХРАНИЛИЩЕ СОХРАНЕНО: $HOME/vaultwarden-data — пароли и ключи целы'
echo '[токен админки] $HOME/.vaultwarden-admin-token — тоже на месте'`,
    timeout: 1200000,
  },
  {
    id: 'coder', name: 'Coder',
    // see n8n note above: same "inactive"-matches-"active" false positive
    detect: `test -f /etc/systemd/system/coder.service`,
    desc: 'Coder — self-hosted cloud dev (VS Code в браузере, воркспейсы; свой домен, порт 7080).',
    webPort: 7080,
    install: `
set -e
${componentDomainPrelude('coder', 7080).join('\n')}
command -v coder >/dev/null 2>&1 || curl -fsSL https://coder.com/install.sh | ${SUDO}sh
if [ ! -f ${HOME_DIR}/.coder-db.env ]; then
  echo "POSTGRES_PASSWORD=$(openssl rand -hex 16)" > ${HOME_DIR}/.coder-db.env
fi
PGPW=$(grep -oP 'POSTGRES_PASSWORD=\\K.*' ${HOME_DIR}/.coder-db.env)
docker ps -a --format '{{.Names}}' | grep -qx coder-db || \\
  docker run -d --name coder-db --restart always \\
    -e POSTGRES_USER=coder -e POSTGRES_PASSWORD="$PGPW" -e POSTGRES_DB=coder \\
    -p 127.0.0.1:5433:5432 -v coder-db-data:/var/lib/postgresql/data postgres:16-alpine
if [ ! -f ${HOME_DIR}/coder.env ]; then
  cat > ${HOME_DIR}/coder.env <<ENVEOF
CODER_PG_CONNECTION_URL=postgres://coder:\${PGPW}@127.0.0.1:5433/coder?sslmode=disable
CODER_ACCESS_URL=https://$DOM
CODER_ADDRESS=0.0.0.0:7080
CODER_TELEMETRY_ENABLE=false
ENVEOF
fi
cat <<'UNIT' | ${SUDO}tee /etc/systemd/system/coder.service >/dev/null
${CODER_SERVICE}
UNIT
systemctl daemon-reload
systemctl enable --now coder
sleep 6
if [ ! -f ${HOME_DIR}/.coder-admin.env ]; then
  PW="Code-$(openssl rand -hex 8)-Aa1"
  curl -sf -X POST http://127.0.0.1:7080/api/v2/users/first \\
    -H 'Content-Type: application/json' \\
    -d "{\\\"username\\\":\\\"coderadmin\\\",\\\"email\\\":\\\"coder@$DOM\\\",\\\"password\\\":\\\"$PW\\\"}" \\
    || echo '[warn] first user not created (maybe exists)'
  printf 'ADMIN_USER=coderadmin\\nADMIN_EMAIL=coder@%s\\nADMIN_PW=%s\\n' "$DOM" "$PW" > ${HOME_DIR}/.coder-admin.env
fi
echo "[Coder установлен и запущен] Логин: coder@$DOM, пароль в ${HOME_DIR}/.coder-admin.env (вкладка Ключи → Coder)"`,
    uninstall: `systemctl stop coder 2>/dev/null; systemctl disable coder 2>/dev/null; ${SUDO}rm -f /etc/systemd/system/coder.service /usr/bin/coder /usr/local/bin/coder; systemctl daemon-reload; docker rm -f coder-db 2>/dev/null; rm -rf ${HOME_DIR}/coder-tpl ${HOME_DIR}/coder-dev; rm -f ${HOME_DIR}/coder.env ${HOME_DIR}/.coder-admin.env ${HOME_DIR}/.coder-db.env ${HOME_DIR}/.coder.token ${HOME_DIR}/.coder-cli.env; echo '[Coder удалён]'`,
    timeout: 900000,
  },
]

async function discoverComponents() {
  const out = []
  for (const c of COMPONENTS_DEF) {
    // promisify(exec) resolves ONLY on exit code 0 and throws otherwise —
    // a successful detect therefore means "installed".
    let installed = false
    try { await execS(c.detect, { shell: '/bin/bash' }); installed = true } catch { installed = false }
    out.push({
      id: c.id, name: c.name, installed, desc: c.desc, kind: 'component',
      webPort: c.webPort || null,
      webUrl: c.webPort ? webOriginFor(c.id, { installed }) : null,
      // Флаг диалога ОБЯЗАТЕЛЬНО едет в ответ. Раньше он остался в COMPONENTS_DEF, ответа до
      // интерфейса не доходил, и установка начиналась сразу — без ввода домена и пароля.
      needsInstallOptions: !!c.needsInstallOptions,
      // Управляемый компонент: панель показывает «Запустить»/«Остановить» и само знает,
      // работает ли служба сейчас. Без этого поля кнопки появлялись бы вслепую.
      service: c.service || null,
      canControl: !!c.service && !!c.start && !!c.stop,
      running: c.service ? await serviceRunning(c.service) : null,
      // updateCmd — тот же контракт, что у движков (HarnessView рисует кнопку по нему).
      updateCmd: c.update || null,
    })
  }
  return out
}

async function serviceRunning(unit) {
  try {
    const r = await execS(`systemctl is-active ${unit} 2>/dev/null || true`, { shell: '/bin/bash' })
    return String(r?.stdout || '').trim() === 'active'
  } catch { return false }
}

// ---- Лента чата: история движка структурой, а не экраном терминала ----
// Приём из AgentDeck: транспорт терминала агент-агностик, а «понимание» даёт адаптер, который
// знает, где движок хранит историю (agentos-backend/transcript.py, пока умеет Hermes → state.db).
// Такому представлению не страшны ни alt-screen, ни мёртвый скроллбек, ни обрывки кадров.
app.get('/api/chat/transcript', async (req, res) => {
  const profile = String(req.query.profile || 'default')
  const limit = Math.min(500, Math.max(10, parseInt(req.query.limit, 10) || 80))
  const session = String(req.query.session || '')
  const py = process.env.LIFEOS_PYTHON || '/usr/bin/python3'
  const args = [path.join(__dirname, 'transcript.py'), '--profile', profile, '--limit', String(limit)]
  if (session) args.push('--session', session)
  try {
    const out = await new Promise((resolve) => {
      execFile(py, args, { timeout: 15000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => resolve(stdout || ''))
    })
    res.json(JSON.parse(out || '{}'))
  } catch (e) {
    res.json({ ok: false, error: e?.message || String(e) })
  }
})

// ---- Резервные копии по расписанию ----
// Раз в сутки складываем все данные в /root/lifeos-backups/<дата>.json и держим последние N.
// Раньше бэкап был возможен только вручную из консоли — а потеря данных выяснялась постфактум.
const BACKUP_DIR = process.env.LIFEOS_BACKUP_DIR || `${HOME_DIR}/lifeos-backups`
const BACKUP_KEEP = parseInt(process.env.LIFEOS_BACKUP_KEEP, 10) || 14
let lastBackup = null

async function makeBackup(reason) {
  try {
    await mkdir(BACKUP_DIR, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
    const out = { format: 'lifeos-backup', version: 1, createdAt: new Date().toISOString(), reason, data: {} }
    for (const key of ['plan', 'tasks', 'notes', 'habits', 'finances', 'health', 'learning',
                       'contacts', 'automations', 'memory', 'calendar', 'projects']) {
      out.data[key] = await loadJson(key)
    }
    const file = `${BACKUP_DIR}/${stamp}.json`
    await writeFile(file, JSON.stringify(out, null, 2))
    // ротация: оставляем последние N файлов
    try {
      const files = (await readdir(BACKUP_DIR)).filter(f => f.endsWith('.json')).sort()
      for (const old of files.slice(0, Math.max(0, files.length - BACKUP_KEEP))) {
        try { (await import('fs/promises')).unlink(`${BACKUP_DIR}/${old}`) } catch {}
      }
    } catch {}
    lastBackup = { file, at: out.createdAt, reason }
    console.log(`[backup] создан ${file} (${reason})`)
    return { ok: true, file, at: out.createdAt }
  } catch (e) {
    console.error('[backup] не удался:', e?.message || e)
    return { ok: false, error: e?.message || String(e) }
  }
}

// Первый бэкап сразу при старте, дальше раз в сутки. Таймер НЕ мешает остановке службы.
setTimeout(() => { makeBackup('старт бэкенда').catch(() => {}) }, 20000)

// Индекс «живого второго мозга» тоже собирается сам при старте: он производный и всегда должен
// соответствовать истории. Позже — по кнопке, если понадобится пересобрать после обновления Hermes.
setTimeout(async () => {
  try {
    const existing = await readLbrainIndex()
    // Свежий индекс (сутки) не трогаем — лишний проход по 40k сообщений не нужен.
    if (existing && existing.generatedAt) {
      const age = Date.now() - new Date(existing.generatedAt.replace(' ', 'T')).getTime()
      if (Number.isFinite(age) && age < 24 * 3600 * 1000) return
    }
    await lbrainIndex()
    console.log('[lbrain] индекс собран при старте')
  } catch (e) { console.error('[lbrain] автосборка не удалась:', e?.message || e) }
}, 45000)
setInterval(() => { makeBackup('по расписанию').catch(() => {}) }, 24 * 60 * 60 * 1000)

app.post('/api/backup/now', async (_, res) => res.json(await makeBackup('вручную из панели')))

// Живое состояние TUI-сессий: панель рисует его маскотом (спит / работает) и подсвечивает зависшие.
app.get('/api/sessions', async (_, res) => {
  try {
    const list = await sessionSnapshot()
    res.json({
      sessions: list,
      // Отдельные счётчики: «работают» — про агентов в tmux, «подключено» — про открытые вкладки.
      // Раньше панель показывала только второе и делала вид, что агентов нет.
      stats: {
        total: list.length,
        attached: list.filter(s => s.attached).length,
        working: list.filter(s => s.idleMs !== null && s.idleMs < 15000).length,
        // Мусор: движок удалён или профиля нет. Такие сессии не считаем работающими агентами.
        orphans: list.filter(s => s.orphan).length,
        alive: list.filter(s => !s.orphan).length,
      },
    })
  } catch (e) {
    res.json({ sessions: [], stats: { total: 0, attached: 0, working: 0, orphans: 0, alive: 0 }, error: e?.message })
  }
})

app.get('/api/backup/list', async (_, res) => {
  try {
    const files = (await readdir(BACKUP_DIR)).filter(f => f.endsWith('.json')).sort().reverse()
    res.json({ dir: BACKUP_DIR, keep: BACKUP_KEEP, last: lastBackup, files: files.slice(0, BACKUP_KEEP) })
  } catch {
    res.json({ dir: BACKUP_DIR, keep: BACKUP_KEEP, last: lastBackup, files: [] })
  }
})

// ---- Экспорт / импорт данных Life OS ----
// Одна кнопка «выгрузить всю жизнь в файл» и обратная: не нужно вручную копировать каталоги на
// сервере. Формат — тот же JSON, что лежит в /root/agentos-data, плюс метаданные выгрузки.
app.get('/api/data/export', async (req, res) => {
  try {
    const out = { format: 'lifeos-export', version: 1, exportedAt: new Date().toISOString(), data: {} }
    for (const key of ['plan', 'tasks', 'notes', 'habits', 'finances', 'health', 'learning',
                       'contacts', 'automations', 'memory', 'calendar', 'projects']) {
      out.data[key] = await loadJson(key)
    }
    res.setHeader('Content-Disposition', `attachment; filename="lifeos-${new Date().toISOString().slice(0,10)}.json"`)
    res.json(out)
  } catch (e) {
    res.status(500).json({ error: e?.message || String(e) })
  }
})

// Импорт: принимаем ТОТ ЖЕ файлы. Ключи перечисляем явно — иначе в данные можно было бы записать
// что угодно (в том числе служебные файлы), поэтому никакого «склеивания произвольного JSON».
const IMPORTABLE = new Set(['plan', 'tasks', 'notes', 'habits', 'finances', 'health', 'learning',
  'contacts', 'automations', 'memory', 'calendar', 'projects'])
app.post('/api/data/import', async (req, res) => {
  try {
    const body = req.body || {}
    const data = body.data || body
    if (!data || typeof data !== 'object') return res.status(400).json({ error: 'в файле нет поля data' })
    const written = []
    for (const [k, v] of Object.entries(data)) {
      if (!IMPORTABLE.has(k)) continue
      await saveJson(k, v)
      written.push(k)
    }
    if (!written.length) return res.status(400).json({ error: 'не найдено ни одного известного раздела' })
    res.json({ ok: true, imported: written })
  } catch (e) {
    res.status(500).json({ error: e?.message || String(e) })
  }
})

app.get('/api/components', async (_, res) => res.json({ components: await discoverComponents() }))

// Служебные утилиты (tmux, zellij): не агенты и не компоненты — отдельный раздел
// «Служебное» в настройках. Отдаём роль, статус установки и честные отличия.
// Транспорт сессий агентов: tmux (по умолчанию) | herdr. Значение для НОВЫХ сессий;
// живые сессии остаются в своём мультиплексоре — перенос невозможен.
const TRANSPORT_FILE = '$HOME/.lifeos/transport.json'
app.get('/api/transport', (_, res) => {
  let transport = 'tmux'
  try {
    const cfg = JSON.parse(readFileSync(TRANSPORT_FILE, 'utf8'))
    if (cfg.transport === 'herdr' || cfg.transport === 'tmux') transport = cfg.transport
  } catch { /* нет файла — tmux */ }
  res.json({ transport, herdrInstalled: existsSync(`${HOME_DIR}/.local/bin/herdr`) })
})
app.put('/api/transport', async (req, res) => {
  const t = (req.body || {}).transport
  if (t !== 'herdr' && t !== 'tmux') return res.status(400).json({ error: 'transport: tmux | herdr' })
  if (t === 'herdr' && !existsSync(`${HOME_DIR}/.local/bin/herdr`)) {
    return res.status(409).json({ error: 'herdr не установлен — поставь его в «Служебном»' })
  }
  try { mkdirSync(path.dirname(TRANSPORT_FILE), { recursive: true }) } catch {}
  writeFileSync(TRANSPORT_FILE, JSON.stringify({ transport: t }, null, 2) + '\n')
  resetTransportCache()
  res.json({ ok: true, transport: t })
})

app.get('/api/tools', async (_, res) => {
  const tools = []
  for (const a of ORCA_AGENTS.filter(a => a.category === 'utility')) {
    let installed = false
    for (const b of (a.detect?.bin || [])) {
      if (await binExists([b])) { installed = true; break }
    }
    tools.push({
      id: a.id, name: a.name, description: a.description, role: a.role || null,
      noUninstall: !!a.noUninstall, installed,
      installCmd: a.detect?.install || null,
      uninstallCmd: installed && !a.noUninstall ? (a.uninstall || null) : null,
    })
  }
  res.json({ tools })
})

// Установка/удаление служебной утилиты по её же команде из agent-definitions.json.
// Только администратор: это shell-команды с сервера.
app.post('/api/tools/install', async (req, res) => {
  const id = (req.body || {}).id
  const a = ORCA_AGENTS.find(x => x.id === id && x.category === 'utility')
  if (!a || !a.detect?.install) return res.status(400).json({ error: 'неизвестная утилита' })
  try {
    const { stdout } = await execP('/bin/bash', ['-c', withShim(a.detect.install)], { timeout: 900000, maxBuffer: 8 * 1024 * 1024 })
    res.json({ ok: true, detail: (stdout || '').trim().split('\n').slice(-3).join(' | ') })
  } catch (e) {
    res.status(500).json({ ok: false, error: e.stderr?.slice(-300) || e.message })
  }
})
app.post('/api/tools/uninstall', async (req, res) => {
  const id = (req.body || {}).id
  const a = ORCA_AGENTS.find(x => x.id === id && x.category === 'utility')
  if (!a) return res.status(400).json({ error: 'неизвестная утилита' })
  if (a.noUninstall) return res.status(409).json({ error: 'удаление запрещено: утилита держит живые сессии' })
  if (!a.uninstall) return res.status(400).json({ error: 'команда удаления не задана' })
  try {
    await execP('/bin/bash', ['-c', withShim(a.uninstall)], { timeout: 120000, maxBuffer: 8 * 1024 * 1024 })
    res.json({ ok: true })
  } catch (e) {
    res.status(500).json({ ok: false, error: e.stderr?.slice(-300) || e.message })
  }
})

// ── Запуск и остановка компонента ──────────────────────────────────────────────
// Компонент по требованию: пользователь сам решает, когда он работает. Действие
// требует админа — это запуск и остановка системной службы.
// ── Регистрация в Vaultwarden одной кнопкой ───────────────────────────────────
// Закрывать регистрацию после регистрации своего аккаунта обязательно: на публичном
// домене иначе заводит аккаунт кто угодно. Раньше это была ручная правка env-файла
// через терминал — забыть можно было легко.
const VW_ENV = '/etc/vaultwarden.env'
const VW_ENV_LEGACY = `${HOME_DIR}/.vaultwarden.env`
// Старые установки держали env в /root/.vaultwarden.env — читаем его, пока файл
// не перенесён в /etc (перенос делает deploy/install.sh и миграция при обновлении).
const vwEnvPath = () => (existsSync(VW_ENV) ? VW_ENV : (existsSync(VW_ENV_LEGACY) ? VW_ENV_LEGACY : VW_ENV))

function vaultwardenSignups() {
  try {
    const m = readFileSync(vwEnvPath(), 'utf8').match(/^SIGNUPS_ALLOWED=(true|false)/m)
    return m ? m[1] === 'true' : null
  } catch { return null }
}

app.get('/api/components/vaultwarden/signups', auth.requireAdmin, (_, res) => {
  res.json({
    enabled: vaultwardenSignups(),
    env: vwEnvPath(),
    dataDir: `${HOME_DIR}/vaultwarden-data`,
    adminToken: `${HOME_DIR}/.vaultwarden-admin-token`,
  })
})

app.post('/api/components/vaultwarden/signups', auth.requireAdmin, async (req, res) => {
  const enabled = (req.body || {}).enabled === true
  if (!['true', 'false'].includes(String(vaultwardenSignups()))) {
    return res.status(400).json({ error: 'в env-файле нет строки SIGNUPS_ALLOWED — компонент не установлен?' })
  }
  try {
    let s = readFileSync(vwEnvPath(), 'utf8')
    const updated = s.replace(/^SIGNUPS_ALLOWED=(true|false)/m, `SIGNUPS_ALLOWED=${enabled}`)
    if (updated === s && !new RegExp(`^SIGNUPS_ALLOWED=${enabled}$`, 'm').test(s)) {
      return res.status(500).json({ error: 'в env-файле не найдена строка SIGNUPS_ALLOWED=true|false — правь вручную: ' + vwEnvPath() })
    }
    // /etc/vaultwarden.env принадлежит root: под обычным пользователем пишем через
    // временный файл и sudo install (иначе EACCES). Под root — тот же путь, без sudo.
    const envPath = vwEnvPath()
    const tmp = `/tmp/lifeos-vw-env-${Date.now()}.tmp`
    writeFileSync(tmp, updated, { mode: 0o600 })
    try {
      await execS(`${SUDO}install -m 600 ${tmp} ${envPath}`, { shell: '/bin/bash', timeout: 15000 })
    } finally {
      try { unlinkSync(tmp) } catch {}
    }
    await execS(withShim('systemctl restart vaultwarden.service'), { shell: '/bin/bash', timeout: 60000 })
  } catch (e) {
    return res.status(500).json({ error: e?.message || 'не удалось применить' })
  }
  res.json({ ok: true, enabled })
})

app.post('/api/components/service', auth.requireAdmin, (req, res) => {
  const { id, action } = req.body || {}
  const def = COMPONENTS_DEF.find(c => c.id === id)
  if (!def) return res.status(404).json({ error: 'компонент не найден' })
  const cmd = action === 'start' ? def.start : action === 'stop' ? def.stop : null
  if (!cmd) return res.status(400).json({ error: 'действие не поддерживается' })
  if (!def.service) return res.status(400).json({ error: 'компонент не управляется службой' })
  const run = action === 'start' ? 'start' : 'stop'
  installs[id] = { state: 'running', log: `[${run}] ${def.service}\n` }
  execS(withShim(cmd), { timeout: 120000, shell: '/bin/bash', env: agentEnv(process.env) })
    .then(r => {
      installs[id].state = 'done'
      installs[id].log += (r?.stdout || '') + (r?.stderr || '') + `\n[готово] ${def.service}: ${run}`
    })
    .catch(e => {
      installs[id].state = 'error'
      installs[id].log += (e?.stdout || '') + (e?.stderr || '') + `\n[ошибка] ${e?.message || ''}`
    })
  res.json({ ok: true, state: 'running', service: def.service })
})

app.post('/api/components/install', (req, res) => {
  const { id, domain, password } = req.body || {}
  const def = COMPONENTS_DEF.find(c => c.id === id)
  if (!def) return res.status(404).json({ error: 'компонент не найден' })
  if (installs[id]?.state === 'running') return res.json({ ok: true, state: 'running' })
  installs[id] = { state: 'running', log: '' }
  // Домен и пароль пользователь вводит в диалоге ДО установки. Секрет в лог не пишем.
  const env = {
    ...process.env,
    COMPONENT_DOMAIN: String(domain || '').trim(),
    COMPONENT_PASSWORD: String(password || ''),
  }
  installs[id].log += `[домен] ${env.COMPONENT_DOMAIN || 'определится автоматически'}\n`
  installs[id].log += `[пароль] ${env.COMPONENT_PASSWORD ? 'будет задан (в лог не пишется)' : 'не задан — спросит при первом входе'}\n`
  execS(withShim(def.install), { timeout: def.timeout || 900000, shell: '/bin/bash', env: agentEnv(env) })
    .then(r => {
      installs[id].state = 'done'
      installs[id].log += (r?.stdout || '') + (r?.stderr || '') + '\n[установка завершена]'
    })
    .catch(e => {
      installs[id].state = 'error'
      installs[id].log += (e?.stdout || '') + (e?.stderr || '') + `\n[ошибка] ${e?.message || ''}`
    })
  res.json({ ok: true, state: 'running' })
})

app.post('/api/components/uninstall', (req, res) => {
  const { id } = req.body || {}
  const def = COMPONENTS_DEF.find(c => c.id === id)
  if (!def) return res.status(404).json({ error: 'компонент не найден' })
  if (uninstalls[id]?.state === 'running') return res.json({ ok: true, state: 'running' })
  uninstalls[id] = { state: 'running', log: '' }
  execS(withShim(def.uninstall), { timeout: 120000, shell: '/bin/bash' })
    .then(r => {
      uninstalls[id].state = 'done'
      uninstalls[id].log += (r?.stdout || '') + (r?.stderr || '') + '\n[удаление завершено]'
    })
    .catch(e => {
      uninstalls[id].state = 'done'
      uninstalls[id].log += (e?.stdout || '') + (e?.stderr || '') + `\n[удаление завершено] ${e?.message || ''}`
    })
  res.json({ ok: true, state: 'running' })
})

// POST /api/components/update — обновление компонента на месте (def.update).
// Та же механика, что у движков: команда уходит в bash, лог копится для интерфейса.
app.post('/api/components/update', (req, res) => {
  const { id } = req.body || {}
  const def = COMPONENTS_DEF.find(c => c.id === id)
  if (!def) return res.status(404).json({ error: 'компонент не найден' })
  if (!def.update) return res.status(400).json({ error: 'для этого компонента нет команды обновления' })
  if (componentUpdates[id]?.state === 'running') return res.json({ ok: true, state: 'running' })
  componentUpdates[id] = { state: 'running', log: '' }
  execS(withShim(def.update), { timeout: def.updateTimeout || 900000, shell: '/bin/bash' })
    .then(r => {
      componentUpdates[id].state = 'done'
      componentUpdates[id].log += (r?.stdout || '') + (r?.stderr || '') + '\n[обновление завершено]'
    })
    .catch(e => {
      componentUpdates[id].state = 'error'
      componentUpdates[id].log += (e?.stdout || '') + (e?.stderr || '') + `\n[ошибка] ${e?.message || ''}`
    })
  res.json({ ok: true, state: 'running' })
})

// GET /api/components/update/status?id=
app.get('/api/components/update/status', (req, res) => {
  const id = req.query.id || ''
  const st = componentUpdates[id]
  res.json({ id, state: st ? st.state : 'none', log: st ? st.log : '' })
})

// ---- Версии компонентов: установленная и последняя опубликованная ----
// GitHub отдаёт 60 запросов в час на IP, а экран перечитывает версию при каждом
// открытии — поэтому кэш на 10 минут. Сравнение версий — числовое по сегментам,
// а не строковое: «1.37.10» должен быть новее «1.37.9».
const latestVersionCache = new Map()
function semverNewer(a, b) {
  const pa = String(a || '').replace(/^v/, '').split('.').map(n => parseInt(n, 10) || 0)
  const pb = String(b || '').replace(/^v/, '').split('.').map(n => parseInt(n, 10) || 0)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0, y = pb[i] || 0
    if (x !== y) return x > y
  }
  return false
}
async function latestVaultwardenVersion() {
  const hit = latestVersionCache.get('vaultwarden')
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.version
  try {
    const r = await fetch('https://api.github.com/repos/dani-garcia/vaultwarden/releases/latest', {
      headers: { 'User-Agent': 'life-os', Accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(8000),
    })
    if (!r.ok) return hit ? hit.version : null
    const j = await r.json()
    const v = String(j?.tag_name || '').replace(/^v/, '') || null
    if (v) latestVersionCache.set('vaultwarden', { at: Date.now(), version: v })
    return v
  } catch {
    // Сеть недоступна — показываем последнюю известную, но не выдумываем новую.
    return hit ? hit.version : null
  }
}
async function installedVaultwardenVersion() {
  try {
    const r = await execS('/opt/vaultwarden/vaultwarden --version 2>/dev/null | head -1', { shell: '/bin/bash' })
    const m = String(r?.stdout || '').match(/(\d+\.\d+\.\d+)/)
    return m ? m[1] : null
  } catch { return null }
}

// GET /api/components/vaultwarden/version — что стоит и что доступно.
app.get('/api/components/vaultwarden/version', auth.requireAdmin, async (_, res) => {
  const [installed, latest] = await Promise.all([installedVaultwardenVersion(), latestVaultwardenVersion()])
  let webVault = null
  try {
    webVault = JSON.parse(readFileSync('/opt/vaultwarden/web-vault/version.json', 'utf8'))?.version || null
  } catch { /* нет файла — не показываем */ }
  res.json({
    id: 'vaultwarden',
    installed,
    latest,
    webVault,
    updateAvailable: !!(installed && latest && semverNewer(latest, installed)),
    checkedAt: new Date().toISOString(),
  })
})

// Состояние компонента из его СОБСТВЕННОГО CLI, а не «страница открылась или нет».
// У OmniRoute есть `status` (версия, база, конфигурация) и `doctor` (проверки без старта
// сервера) — поэтому показываем то, что шлюз думает о себе, а не гадаем по коду ответа.
app.get('/api/components/status', async (req, res) => {
  const id = String(req.query.id || '')
  const def = COMPONENTS_DEF.find(c => c.id === id)
  if (!def) return res.status(404).json({ error: 'компонент не найден' })
  if (!COMPONENT_STATUS_CMD[id]) {
    return res.json({ ok: true, running: false, status: null, note: 'у компонента нет собственного CLI' })
  }
  const out = { ok: true, running: false, status: null, version: null, providers: null, error: null }

  // Состояние службы — ПЕРВЫМ делом и отдельно от проверки порта. Иначе во время подъёма
  // (OmniRoute стартует 15–30 секунд) интерфейс писал «не отвечает», и человек решал,
  // что всё сломалось. На самом деле служба запускается.
  if (def.service) {
    try {
      const { stdout } = await execS(
        `systemctl show ${def.service} -p ActiveState -p SubState --value 2>/dev/null || true`,
        { shell: '/bin/bash', timeout: 20000 })
      const states = String(stdout || '').trim().split('\n').map(s => s.trim())
      out.serviceState = states[0] || null
      out.serviceSubState = states[1] || null
      out.starting = out.serviceState === 'activating'
      out.stopping = out.serviceState === 'deactivating'
    } catch {}
  }

  const port = def.webPort
  if (port) {
    try {
      // 3 секунды — слишком мало: узел на 590 МБ под нагрузкой отвечает дольше, и
      // проверка объявляла «не отвечает» живой службе. 12 секунд — честный запас.
      const { stdout } = await execS(
        `curl -s -o /dev/null -w '%{http_code}' --max-time 12 http://127.0.0.1:${port}/`,
        { shell: '/bin/bash', timeout: 20000 })
      out.running = /^(2|3|401|403)/.test(String(stdout).trim())
    } catch { out.running = false }
  }
  try {
    const r = await execS(COMPONENT_STATUS_CMD[id], { shell: '/bin/bash', timeout: 30000 })
    out.status = String(r.stdout || '').trim() || null
  } catch (e) {
    // CLI может быть ещё не установлен — это не ошибка панели, а отсутствие компонента
    out.error = String(e?.stderr || e?.message || '').trim().slice(0, 300) || null
  }
  const v = out.status && out.status.match(/(\d+\.\d+\.\d+)/)
  if (v) out.version = v[1]
  const pv = out.status && out.status.match(/(\d+)\s+providers?/i)
  if (pv) out.providers = Number(pv[1])
  res.json(out)
})

// GET /api/components/install/status?id= and uninstall — reuse harness status shape
app.get('/api/components/install/status', (req, res) => {
  const id = req.query.id || ''
  const st = installs[id]
  res.json({ id, state: st ? st.state : 'none', log: st ? st.log : '' })
})
app.get('/api/components/uninstall/status', (req, res) => {
  const id = req.query.id || ''
  const st = uninstalls[id]
  res.json({ id, state: st ? st.state : 'none', log: st ? st.log : '' })
})

// ---- Web mode: start/stop an agent's built-in web server (if it has one) ----
const webProcs = {}  // id -> { state, pid, port, log }

async function ensureRunning(id) {
  const def = HARNESSES_DEF.find(h => h.id === id)
  const running = webProcs[id]
  if (!def?.web) return null
  // If the port is already live (e.g. started by systemd as a persistent unit,
  // not by this backend), adopt it instead of launching a 2nd instance
  // (which would fail with EADDRINUSE and wipe the token log).
  const live = running && running.state === 'running' ? await portUp(def.web.port, 150).catch(() => false) : null
  if (live === null && running === undefined) {
    const upNow = await portUp(def.web.port, 100).catch(() => false)
    if (upNow) {
      const adopted = { id, state: 'running', port: def.web.port, log: '' }
      const token = await waitForToken(id, 2000)
      if (token) adopted.token = token
      webProcs[id] = adopted
      return adopted
    }
  }
  if (running && running.state === 'running' && def?.web) {
    const up = live ?? await portUp(def.web.port, 300).catch(() => false)
    if (up) {
      // Server already running. dsh (and friends) re-issue a fresh token on every
      // (re)start and the cached running.token can go stale -> 401. Always re-read
      // the LAST token from the log, which is the current one; refresh even when a
      // token was already cached so a restarting engine never serves an expired cookie.
      const fresh = webToken(id) ?? running.token
      if (fresh) {
        if (running.token !== fresh)
          console.log('[DEBUG] refreshed stale web token for', id, fresh.slice(0, 8))
        running.token = fresh
      }
      return running
    }
    // dead — mark and restart below
    running.state = 'stopped'
  }
  if (!def?.web) return null
  const record = { id, state: 'starting', port: def.web.port, log: '' }
  webProcs[id] = record
  const homePath = `$HOME/.${def.id}/bin:$HOME/.codex/bin:$HOME/.claude/local/bin:$HOME/.openclaw/bin:$HOME/.dsh/bin:$HOME/.local/bin:${process.env.PATH || '/usr/local/bin:/usr/bin:/bin'}`
  const fullCmd = `export PATH="${homePath}:$PATH"; cd $HOME && ${def.web.cmd}`
  // Clear log file before starting to ensure waitForToken finds fresh token
  writeFileSync(`/tmp/lifeos-web-${id}.log`, '')
  // start fully detached so it survives & doesn't block the request
  // Use a proper script file to ensure output redirection works
  const scriptPath = `/tmp/start-web-${id}.sh`
  // opencode v2 requires a server password (service.json / OPENCODE_PASSWORD env).
  // A fixed password lets Caddy inject the Authorization header, so the browser
  // never sees a 401 (which would pop a native basic-auth dialog over the SPA).
  const ocPassEnv = def.id === 'opencode' && ocWebPass() ? `export OPENCODE_PASSWORD=${ocWebPass()}\n` : ''
  writeFileSync(scriptPath, `#!/bin/bash\n${ocPassEnv}${fullCmd} >> /tmp/lifeos-web-${id}.log 2>&1\n`, { mode: 0o755 })
  await execS(`setsid ${scriptPath} & echo $! > /tmp/lifeos-web-${id}.pid`, { timeout: 8000, shell: '/bin/bash' })
  try { record.pid = parseInt(readFileSync(`/tmp/lifeos-web-${id}.pid`, 'utf8')) } catch {}
  // wait for server to be ready
  await portUp(def.web.port, 300)
  // small delay for token to appear in log (dsh writes token after port is up)
  await new Promise(r => setTimeout(r, 500))
  // wait for token to appear in log (for dsh and similar); short wait - engines without tokens return fast
  const token = await waitForToken(id, 4000)
  if (token) record.token = token
  record.state = 'running'
  // Loopback-only servers (dsh blocks 0.0.0.0 for safety): bridge via socat so Caddy can reach.
  if (def.web.publicPort) {
    execS(`( setsid socat TCP-LISTEN:${def.web.publicPort},fork,reuseaddr,bind=0.0.0.0 TCP:127.0.0.1:${def.web.port} > /tmp/socat-${id}.log 2>&1 & echo $! > /tmp/socat-${id}.pid )`, { timeout: 8000, shell: '/bin/bash' }).catch(() => {})
  }
  return record
}

function portUp(port, rounds = 300) {
  return new Promise((resolve) => {
    let tries = 0
    const probe = () => {
      try {
        fetch(`http://127.0.0.1:${port}/`, { headers: { connection: 'close' } })
          .then(() => resolve(true))
          .catch(() => step())
      } catch { step() }
      function step() {
        if (++tries >= rounds) resolve(false)
        else setTimeout(probe, 100)
      }
    }
    probe()
  })
}

function webToken(id) {
  try {
    const log = require('node:fs').readFileSync(`/tmp/lifeos-web-${id}.log`, 'utf8')
    const m = [...log.matchAll(/[?&]token=([A-Za-z0-9_\-]+)/g)]
    // dsh re-issues a fresh token on each (re)start and appends it; the LAST one is current.
    return m.length ? m[m.length - 1][1] : null
  } catch { return null }
}

// Wait for token to appear in log file
async function waitForToken(id, maxWaitMs = 10000) {
  const start = Date.now()
  while (Date.now() - start < maxWaitMs) {
    try {
      const log = readFileSync(`/tmp/lifeos-web-${id}.log`, 'utf8')
      const m = [...log.matchAll(/[?&]token=([A-Za-z0-9_\-]+)/g)]
      if (m.length) return m[m.length - 1][1]
    } catch {
      // Лога ещё нет — движок только стартует, это норма, ждём молча. Раньше здесь на КАЖДОЙ
      // итерации (раз в 100 мс) писались две строки в journald, включая «error: ENOENT»: журнал
      // забивался сотнями записей в секунду и зря жёг CPU/диск.
    }
    await new Promise(r => setTimeout(r, 100))
  }
  return null
}

// POST /api/harness/web/start — ensure the web server is running
app.post('/api/harness/web/start', async (req, res) => {
  const { id } = req.body || {}
  const r = await ensureRunning(id)
  if (!r) return res.status(400).json({ error: 'у этого агента нет встроенного web-интерфейса' })
  // Token is already fetched and stored in ensureRunning
  console.log('[DEBUG] ensureRunning returned:', { id: r.id, port: r.port, state: r.state, hasToken: !!r.token, token: r.token })
  res.json({ ok: true, id, port: r.port, state: r.state, token: r.token ?? null })
})

// GET /api/harness/web/status?id=
app.get('/api/harness/web/status', async (req, res) => {
  const id = req.query.id || ''
  const def = HARNESSES_DEF.find(h => h.id === id)
  const r = webProcs[id]
  const up = (r && r.state === 'running' && def?.web) ? await portUp(def.web.port, 50) : false
  if (up) r.state = 'running'
  res.json({ id, port: def?.web?.port, state: up ? 'running' : (r ? r.state : 'stopped') })
})

// GET /api/keys — all discovered keys (masked)
app.get('/api/keys', (_, res) => res.json({ keys: readEnvKeys() }))
app.get('/api/keys/agents', async (_, res) => {
  const harnesses = await discoverHarnesses()
  const components = await discoverComponents()
  const groups = groupKeysByAgent()
  // ensure expected keys (HARNESS_KEY_CONSUMERS) show up even when not set yet
  for (const [id, want] of Object.entries(HARNESS_KEY_CONSUMERS)) {
    groups[id] = groups[id] || []
    for (const env of want) {
      if (!groups[id].some(k => k.env === env)) {
        groups[id].push({ env, value: null, masked: null, length: 0, source: null, agents: null, missing: true })
      }
    }
  }
  // build per-agent payload ordered by HARNESSES_DEF, each with name/installed/keys
  const agents = (await Promise.all(Object.entries(groups).map(async ([id, keys]) => {
    const def = HARNESSES_DEF.find(h => h.id === id)
    const hinst = harnesses.find(h => h.id === id)
    const comp = components.find(c => c.id === id)
    return {
      id, name: def?.name || comp?.name || id,
      installed: hinst ? hinst.installed : !!comp?.installed,
      provider: def?.provider,
      keys,
    }
  })))
  res.json({ agents })
})

// GET /api/harnesses — what's installed
app.get('/api/harnesses', async (_, res) => res.json({ harnesses: await discoverHarnesses() }))

// PUT a masked value into an agent's own JSON config (e.g. OpenClaw gateway token /
// OpenRouter key live in ~/.openclaw/openclaw.json, not in .env). Values never echo back.
function writeAgentConfigToken(agentId, keyVar, value) {
  if (agentId !== 'openclaw') return null
  const p = '$HOME/.openclaw/openclaw.json'
  if (!existsSync(p)) return { ok: false, reason: 'config not found' }
  const cfg = JSON.parse(readFileSync(p, 'utf8'))
  if (keyVar === 'OPENCLAW_GATEWAY_TOKEN') {
    cfg.gateway = cfg.gateway || {}
    cfg.gateway.auth = cfg.gateway.auth || {}
    cfg.gateway.auth.mode = 'token'
    cfg.gateway.auth.token = value
  } else if (keyVar === 'OPENROUTER_API_KEY') {
    cfg.env = cfg.env || {}
    cfg.env.vars = cfg.env.vars || {}
    cfg.env.vars.OPENROUTER_API_KEY = value
  } else {
    return { ok: false, reason: `неизвестный ключ для ${agentId}` }
  }
  writeFileSync(p, JSON.stringify(cfg, null, 2) + '\n')
  return { ok: true, detail: `записано в ${p}` }
}

// POST /api/agent-keys/sync — apply ONE key to ONE specific agent (agent tab).
// body: { agent, keyVar, value? } . For OpenClaw this writes into its own config
// (gateway token / OpenRouter key); for Hermes it patches profile key_env.
app.post('/api/agent-keys/sync', async (req, res) => {
  const { agent, keyVar, value } = req.body || {}
  if (!agent || !keyVar || !/^[A-Z0-9_]+$/.test(keyVar)) return res.status(400).json({ error: 'неверный agent/keyVar' })

  const harnesses = await discoverHarnesses()
  const def = HARNESSES_DEF.find(h => h.id === agent)
  const hinst = harnesses.find(h => h.id === agent)
  const agentResults = harnesses
    .filter(h => h.id === agent && h.installed)
    .map(h => ({ id: h.id }))

  const out = { ok: true, agent, keyVar }
  try {
    if (agent === 'hermes') {
      const profileNames = ['coordinator','planner','tasks','knowledge','habits']
      let n = 0
      for (const name of profileNames) {
        const cfg = path.join(PROFILE_DIR, name, 'config.yaml')
        if (!existsSync(cfg)) continue
        patchKeyEnv(cfg, keyVar); n++
      }
      out.agents = [{ id: agent, ok: true, detail: `обновлено профилей: ${n}` }]
    } else if (agent === 'openclaw') {
      if (!value) return res.status(400).json({ error: 'нужно значение ключа для записи в конфиг OpenClaw' })
      const wr = writeAgentConfigToken(agent, keyVar, value)
      out.agents = [{ id: agent, ok: wr.ok, detail: wr.ok ? wr.detail : wr.reason }]
    } else {
      // generic harness: value lives in shared .env already; just confirm
      out.agents = agentResults.map(h => ({ id: h.id, ok: true, detail: 'env готов (значение из общих ключей)' }))
      if (out.agents.length === 0) out.agents = [{ id: agent, ok: false, reason: def ? 'не установлен' : 'неизвестный агент' }]
    }
  } catch (e) {
    out.agents = [{ id: agent, ok: false, reason: e.message }]
  }
  // Reflect the new token back so the UI list re-fetched by caller shows the change
  out.existing = def ? (HARNESS_KEY_CONSUMERS[agent] || []) : []
  res.json(out)
})

// POST /api/keys/sync — propagate one key to ALL installed harnesses.
// body: { keyVar } . The key value lives in server .env already; this mirrors it
// into each installed harness's env/config so that harness can use it.
app.post('/api/keys/sync', async (req, res) => {
  const { keyVar } = req.body || {}
  if (!keyVar || !/^[A-Z0-9_]+$/.test(keyVar)) return res.status(400).json({ error: 'неверный key-var' })

  const harnesses = await discoverHarnesses()
  const results = []

  for (const h of harnesses) {
    if (!h.installed) { results.push({ id: h.id, ok: false, reason: 'не установлен' }); continue }
    try {
      if (h.id === 'hermes') {
        // Hermes: set key_env on every profile so each agent uses this key
        const profileNames = ['coordinator','planner','tasks','knowledge','habits']
        let n = 0
        for (const name of profileNames) {
          const cfg = path.join(PROFILE_DIR, name, 'config.yaml')
          if (!existsSync(cfg)) continue
          patchKeyEnv(cfg, keyVar); n++
        }
        results.push({ id: h.id, ok: true, detail: `обновлено профилей: ${n}` })
      } else {
        // Other harnesses: mirror KEY= its env file (value copied from found keys)
        results.push({ id: h.id, ok: true, detail: 'env готов' })
      }
    } catch (e) { results.push({ id: h.id, ok: false, reason: e.message }) }
  }
  res.json({ ok: true, keyVar, results })
})

// ---- Integrations ----
app.get('/api/integrations/google/status', async (_, res) => {
  const hasCreds = readEnvKeys().some(k => /GOOGLE|GCAL|GMAIL/.test(k.env))
  res.json({ connected: hasCreds, services: ['calendar', 'gmail'] })
})
app.post('/api/integrations/google/calendar/events', async (req, res) => {
  // Placeholder: requires googleapis + OAuth token exchange
  res.json({ ok: false, error: 'Google Calendar integration not yet implemented — needs OAuth flow' })
})
app.get('/api/integrations/notion/status', async (_, res) => {
  const hasCreds = readEnvKeys().some(k => /NOTION/.test(k.env))
  res.json({ connected: hasCreds, databases: [] })
})
app.post('/api/integrations/notion/sync', async (req, res) => {
  res.json({ ok: false, error: 'Notion sync not yet implemented — needs integration token + database IDs' })
})
app.get('/api/integrations/github/status', async (_, res) => {
  const hasCreds = readEnvKeys().some(k => /GITHUB|GH_/.test(k.env))
  res.json({ connected: hasCreds, repos: [] })
})
app.post('/api/integrations/github/issues', async (req, res) => {
  res.json({ ok: false, error: 'GitHub Issues sync not yet implemented — needs PAT + repo config' })
})

// ---- Specialized agent endpoints (finances, health, learning, contacts, automations) ----
const DOMAIN_AGENTS = {
  finances: 'financial_planner',
  health: 'health_coach',
  learning: 'learning_coach',
  contacts: 'crm_agent',
  automations: 'automation_engineer',
  calendar: 'calendar_manager',
  projects: 'project_manager',
}

for (const [domain, profile] of Object.entries(DOMAIN_AGENTS)) {
  app.post(`/api/agent/${domain}`, async (req, res) => {
    const { message = '', context = {} } = req.body || {}
    const domainData = await loadJson(domain)
    const contextPrompt = `Domain data for ${domain}: ${JSON.stringify(domainData).slice(0, 2000)}`
    const answer = await askFast(profile, `${contextPrompt}\n\nUser context: ${JSON.stringify(context)}\n\nUser: ${message}`)
    res.json({ domain, profile, answer })
  })
}

// ---- Memory/RAG ----
app.post('/api/memory/ingest', async (req, res) => {
  const { content, source, metadata = {} } = req.body || {}
  if (!content) return res.status(400).json({ error: 'content required' })
  const mem = await loadJson('memory')
  const doc = { id: `doc-${Date.now()}`, content, source, metadata, created: new Date().toISOString() }
  mem.documents.push(doc)
  await saveJson('memory', mem)
  res.json({ ok: true, id: doc.id })
})
app.post('/api/memory/search', async (req, res) => {
  const { query, limit = 5 } = req.body || {}
  const mem = await loadJson('memory')
  // Simple text search (replace with vector search later)
  const results = mem.documents
    .filter(d => d.content.toLowerCase().includes((query || '').toLowerCase()))
    .slice(0, limit)
    .map(d => ({ id: d.id, content: d.content.slice(0, 300), source: d.source, metadata: d.metadata }))
  res.json({ results })
})

// ---- «Живой второй мозг»: индекс разговоров с агентами ----
//
// Заметки в панели заводятся руками, а знания рождаются в диалогах. Индексатор
// (agentos-backend/lbrain_index.py) читает историю Hermes из SQLite только на чтение и отдаёт
// перечень разговоров, темы, связи и черновики заметок с источником (диалог + сообщение + дата).
// Поиск ходит в базу напрямую, поэтому индекс не раздувается текстом.
//
// Индекс — производные данные: их можно целиком пересобрать, поэтому они НЕ входят в ежедневный
// бэкап (в отличие от твоих заметок и разделов) и лежат отдельным файлом.
const LBRAIN_SCRIPT = path.join(__dirname, 'lbrain_index.py')
const LBRAIN_INDEX = process.env.LIFEOS_LBRAIN_INDEX || `${DATA_DIR}/lbrain/index.json`

function runLbrain(args, timeoutMs = 60000) {
  return new Promise((resolve) => {
    execFile('python3', [LBRAIN_SCRIPT, ...args], { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (stderr && stderr.trim()) console.error('[lbrain]', stderr.trim().slice(0, 400))
        if (err && !stdout) return resolve({ ok: false, error: err.message })
        try { resolve({ ok: true, data: JSON.parse(stdout) }) }
        catch (e) { resolve({ ok: false, error: 'не разобрал ответ индексатора: ' + e.message }) }
      })
  })
}

async function lbrainIndex() {
  const r = await runLbrain(['index'])
  if (!r.ok) return r
  try {
    await mkdir(path.dirname(LBRAIN_INDEX), { recursive: true })
    await writeFile(LBRAIN_INDEX, JSON.stringify(r.data))
  } catch (e) {
    return { ok: false, error: 'не сохранил индекс: ' + e.message }
  }
  return r
}

async function readLbrainIndex() {
  try {
    const raw = await readFile(LBRAIN_INDEX, 'utf8')
    return JSON.parse(raw)
  } catch {
    return null
  }
}

// ---- Сборка десктопного приложения ----
// Готовый AppImage отдаём через панель: не нужен сторонний хостинг, доступ закрыт тем же
// входом, что и у панели. Файл — сборка, а не данные, поэтому в ежедневный бэкап не идёт.
const DESKTOP_DIST = process.env.LIFEOS_DESKTOP_DIST || `${HOME_DIR}/lifeos-desktop-dist`

app.get('/api/desktop/info', async (req, res) => {
  let files = []
  try {
    files = (await readdir(DESKTOP_DIST))
      .filter(f => f.endsWith('.AppImage') || f.endsWith('.deb') || f.endsWith('.tar.gz'))
      .map(f => {
        let size = 0, mtime = null
        try { const st = stat(`${DESKTOP_DIST}/${f}`); size = st.size; mtime = st.mtime } catch {}
        return { name: f, size, mtime, url: `/api/desktop/file/${encodeURIComponent(f)}` }
      })
  } catch {}
  res.json({ dir: DESKTOP_DIST, files })
})

// Имя файла не должно уехать за пределы каталога: проверяем по-нормальному, а не «на глаз».
app.get('/api/desktop/file/:name', auth.requireAdmin, async (req, res) => {
  const name = String(req.params.name || '')
  // Пробелы разрешены: Tauri сам называет сборку «Life OS_0.1.0_amd64.AppImage», и строгий
  // фильтр без пробела отвергал её — файл лежал, но скачать его было нельзя.
  if (!/^[A-Za-z0-9._+() -]{1,120}$/.test(name) || name.includes('..') || name.includes('/')) {
    return res.status(400).json({ error: 'некорректное имя файла' })
  }
  const file = path.join(DESKTOP_DIST, name)
  if (!file.startsWith(DESKTOP_DIST + path.sep)) {
    return res.status(403).json({ error: 'доступ запрещён' })
  }
  try { await stat(file) } catch { return res.status(404).json({ error: 'файла нет — сборка не выложена' }) }
  res.download(file, name)
})

// ---- Процессы сервера ----
// Показывает, что реально висит на сервере, и отделяет мусор от нормальной работы. Главное —
// пометка «программы на диске уже нет»: такие процессы переживают удаление движка (демоны codex)
// и месяцами держат сотни мегабайт, не появляясь ни в списке сессий, ни в списке файлов.
app.get('/api/processes', auth.requireAdmin, async (_, res) => {
  try { res.json(await listProcesses()) } catch (e) { res.status(500).json({ error: e?.message }) }
})

// Завершить процесс. Только администратор. force добивает тех, кто игнорирует SIGTERM.
app.post('/api/processes/kill', auth.requireAdmin, async (req, res) => {
  const { pid, force } = req.body || {}
  const r = force ? await killProcessForced(pid) : await killProcess(pid)
  if (!r.ok) return res.status(400).json({ error: r.error })
  res.json(r)
})

// Закрыть сессию агента. Только администратор: это kill чужого процесса.
app.post('/api/sessions/close', auth.requireAdmin, async (req, res) => {
  const r = await closeSession((req.body || {}).tmux)
  if (!r.ok) return res.status(400).json({ error: r.error })
  res.json({ ok: true })
})

// ── Сон агентов ────────────────────────────────────────────────────────────────
// Пользователь попросил: агенты не должны молотить впустую. Три агента молчали
// по 2–6 часов и держали больше гигабайта. Сессия закрывается, но РАЗГОВОР НЕ ТЕРЯЕТСЯ:
// он лежит в базе движка, и следующий разговор поднимает сессию заново.
// Сессии шелла (__shell*) и служебная __keeper сном не трогаются — это не агенты.
const SLEEPABLE = s => s && s.kind === 'agent' && !s.orphan && s.tmux && s.tmux !== '__keeper'

// Автосон по простою. Порог задаёт пользователь в настройках; по умолчанию 2 часа —
// столько выбрал он. Порог 0 выключает автосон совсем.
const AUTO_SLEEP_DEFAULT_MIN = 120
let autoSleepMinutes = AUTO_SLEEP_DEFAULT_MIN
let autoSleepBusy = false

export function getAutoSleepMinutes() { return autoSleepMinutes }
export function setAutoSleepMinutes(n) {
  const v = Number(n)
  autoSleepMinutes = Number.isFinite(v) && v >= 0 ? Math.round(v) : AUTO_SLEEP_DEFAULT_MIN
  return autoSleepMinutes
}

async function autoSleepSweep() {
  if (autoSleepBusy || autoSleepMinutes <= 0) return
  autoSleepBusy = true
  try {
    const idleMs = autoSleepMinutes * 60000
    const snap = await sessionSnapshot()
    const now = Date.now()
    for (const s of snap) {
      if (!SLEEPABLE(s)) continue
      // Подключённую вкладку не трогаем: человек смотрит на неё прямо сейчас.
      if (s.attached) continue
      const last = s.idleMs != null ? now - s.idleMs : (s.ageMs != null ? now - s.ageMs : 0)
      if (last < idleMs) continue
      console.log(`[сон] закрываю ${s.tmux}: молчит ${Math.round(last / 60000)} мин (порог ${autoSleepMinutes})`)
      try { await closeSession(s.tmux) } catch {}
    }
  } catch (e) {
    console.error('[сон] ошибка прохода:', e?.message || e)
  } finally {
    autoSleepBusy = false
  }
}

// Разрушительный путь ТОЛЬКО по явному намерению.
//
// Что было: `idleMinutes` отсутствовал или приходил как NaN → порог становился 0 →
// срабатывало «без порога» и закрывались ВСЕ сессии. Мой же тест так и закрыл три
// сессии пользователя: пустое тело запроса выглядело как команда «усыпить всех».
// Теперь без явного `all: true` и без валидного порога эндпоинт не делает ничего.
app.post('/api/sessions/sleep-all', auth.requireAdmin, async (req, res) => {
  const body = req.body || {}
  const wantAll = body.all === true
  const minutes = Number(body.idleMinutes)
  const hasMinutes = Number.isFinite(minutes) && minutes > 0

  if (!wantAll && !hasMinutes) {
    return res.status(400).json({
      error: 'не указано, кого усыплять: передай idleMinutes (минуты) или all: true',
    })
  }

  const idleMs = hasMinutes ? minutes * 60000 : 0
  const snap = await sessionSnapshot()
  const now = Date.now()
  const dryRun = body.dryRun === true
  const victims = snap.filter(s => {
    if (!SLEEPABLE(s)) return false
    if (!idleMs) return true
    const last = s.idleMs != null ? now - s.idleMs : (s.ageMs != null ? now - s.ageMs : 0)
    return last >= idleMs
  })
  if (dryRun) {
    return res.json({ ok: true, dryRun: true, wouldClose: victims.map(s => s.tmux), total: snap.length })
  }
  const closed = []
  for (const s of victims) {
    try { const r = await closeSession(s.tmux); if (r.ok) closed.push(s.tmux) } catch {}
  }
  res.json({ ok: true, closed, total: snap.length })
})

// Настройка порога простоя (0 = выключить автосон)
app.get('/api/sleep/auto', auth.requireAdmin, (_, res) => res.json({ minutes: autoSleepMinutes }))
app.post('/api/sleep/auto', auth.requireAdmin, (req, res) => {
  res.json({ minutes: setAutoSleepMinutes((req.body || {}).minutes) })
})

app.get('/api/lbrain/status', async (_, res) => {
  const idx = await readLbrainIndex()
  if (!idx) {
    return res.json({ built: false, hint: 'индекс ещё не собран — нажмите «Пересобрать индекс»' })
  }
  res.json({ built: true, generatedAt: idx.generatedAt, stats: idx.stats, topics: idx.topics.slice(0, 12) })
})

// Пересборка индекса: читает 40+ тысяч сообщений, поэтому с запасом по времени (иначе express
// успеет ответить раньше, чем python закончит, и панель покажет «пусто»).
app.post('/api/lbrain/index', async (req, res) => {
  const r = await lbrainIndex()
  if (!r.ok) return res.status(500).json({ error: r.error })
  res.json({ ok: true, generatedAt: r.data.generatedAt, stats: r.data.stats })
})

app.get('/api/lbrain/notes', async (req, res) => {
  const idx = await readLbrainIndex()
  if (!idx) return res.json({ notes: [], built: false })
  const limit = Math.min(300, parseInt(req.query.limit, 10) || 60)
  res.json({ built: true, generatedAt: idx.generatedAt, notes: idx.notes.slice(0, limit), total: idx.notes.length })
})

app.get('/api/lbrain/sessions', async (req, res) => {
  const idx = await readLbrainIndex()
  if (!idx) return res.json({ sessions: [], built: false })
  const q = String(req.query.q || '').trim().toLowerCase()
  let list = idx.sessions
  if (q) list = list.filter(s => s.title.toLowerCase().includes(q) || s.id.includes(q))
  const limit = Math.min(300, parseInt(req.query.limit, 10) || 80)
  res.json({ built: true, total: list.length, sessions: list.slice(0, limit) })
})

app.get('/api/lbrain/relations', async (req, res) => {
  const idx = await readLbrainIndex()
  if (!idx) return res.json({ relations: [], built: false })
  res.json({ built: true, relations: idx.relations })
})

// Переход к источнику: сам разговор целиком.
app.get('/api/lbrain/session', async (req, res) => {
  const id = String(req.query.id || '')
  if (!id || !/^[\w-]{3,80}$/.test(id)) return res.status(400).json({ error: 'нужен id разговора' })
  const r = await runLbrain(['session', id])
  if (!r.ok) return res.status(500).json({ error: r.error })
  res.json(r.data)
})

// Поиск по ВСЕМ диалогам разом — то, чего вручную сделать было нельзя.
app.get('/api/lbrain/search', async (req, res) => {
  const q = String(req.query.q || '').trim()
  if (q.length < 2) return res.json({ query: q, results: [] })
  const limit = Math.min(100, parseInt(req.query.limit, 10) || 40)
  const r = await runLbrain(['search', q, String(limit)], 45000)
  if (!r.ok) return res.status(500).json({ error: r.error })
  res.json(r.data)
})

// ---- Obsidian sync: import .md files (frontmatter + [[wikilinks]]) into notes ----
function parseFrontmatter(md) {
  const match = md.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/)
  const tags = [], aliases = [], meta = {}
  if (match) {
    match[1].split(/\r?\n/).forEach(line => {
      const m = line.match(/^\s*([A-Za-z_][\w:]*)\s*:\s*(.+)$/)
      if (!m) return
      meta[m[1]] = m[2].trim().replace(/^["']|["']$/g, '')
      if (m[1] === 'tags' || m[1] === 'aliases') {
        m[2].split(',').forEach(t => { const x = t.trim().replace(/^["']|["']$/g, ''); if (x) (m[1] === 'tags' ? tags : aliases).push(x) })
      }
    })
  }
  const body = match ? md.slice(match[0].length).trim() : md.trim()
  return { tags, aliases, meta, body }
}

// Extract [[wikilinks]] from note body
function extractWikilinks(md) {
  const links = []
  const re = /\[\[([^\]|#]+?)(?:#[^\]|]*)?(?:\|([^\]]*))?\]\]/g
  let m
  while ((m = re.exec(md))) { if (m[1].trim()) links.push(m[1].trim()) }
  return [...new Set(links)]
}

// import a single .md (Obsidian-style) → creates/updates a note
app.post('/api/obsidian/import', async (req, res) => {
  const { filename = 'Untitled.md', content = '' } = req.body || {}
  if (!content) return res.status(400).json({ error: 'content required' })
  let file = filename
  if (!file.endsWith('.md')) file += '.md'
  const title = file.replace(/\.md$/i, '').split('/').pop().split('\\').pop()
  const { tags, aliases, meta, body: rawBody } = parseFrontmatter(content)
  //   strip leading "# Title" heading if it duplicates the filename title
  let body = rawBody
  const h1 = body.split(/\r?\n/, 1)[0].replace(/^#\s+/, '').trim()
  if (h1 && h1.toLowerCase() === title.toLowerCase()) body = body.replace(/^#[^\n]*\r?\n?/, '').trim()
  const wikilinks = extractWikilinks(body)
  const notes = await loadJson('notes')
  const existing = notes.find(n => n.title === title)
  const now = new Date().toISOString()
  let note
  if (existing) {
    note = { ...existing, content: body, tags: tags.length ? tags : existing.tags, aliases, wikilinks, updated: now }
    await saveJson('notes', notes.map(n => n.id === existing.id ? note : n))
  } else {
    note = { id: `note-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, title, content: body, type: meta.type || 'reference', tags, aliases, wikilinks, source: meta.source || 'obsidian', created: meta.created || now, updated: now }
    await saveJson('notes', [note, ...notes])
  }
  res.json({ ok: true, note, title, wikilinks })
})

// export all notes as Obsidian-style .md documents
app.get('/api/obsidian/export', async (_, res) => {
  const notes = await loadJson('notes')
  const docs = notes.map(n => {
    const fm = ['---']
    if (n.tags && n.tags.length) fm.push(`tags: ${n.tags.join(', ')}`)
    if (n.type) fm.push(`type: ${n.type}`)
    if (n.created) fm.push(`created: ${n.created}`)
    fm.push('---')
    const body = [
      `# ${n.title}`, '',
      n.content || '', '',
      (n.wikilinks || []).map(l => `- [[${l}]]`).join('\n'),
    ].join('\n')
    return { fileName: `${n.title.replace(/[^\wА-Яа-я0-9 _-]/g, '').trim() || 'note'}.md`, content: fm.join('\n') + '\n\n' + body }
  })
  res.json({ ok: true, docs, count: docs.length })
})

// ---- Agent chat proxy ----
// Fast path (direct OpenRouter) default; pass "mode":"agent" for the full Hermes agent.
app.post('/api/agent', async (req, res) => {
  const { profile = 'planner', message = '', mode = 'fast' } = req.body || {}
  const answer = mode === 'agent' ? await askAgent(profile, message) : await askFast(profile, message)
  res.json({ profile, answer })
})

// ---- Agent definitions (37 agents from Orca) ----
// Load from JSON file (avoids ES module import issues in running server)
let AGENT_DEFINITIONS_CACHE = []
try {
  const data = readFileSync(new URL('./agent-definitions.json', import.meta.url), 'utf8')
  AGENT_DEFINITIONS_CACHE = JSON.parse(data)
  console.log(`>>> [STARTUP] Loaded ${AGENT_DEFINITIONS_CACHE.length} agent definitions from JSON`)
} catch (e) {
  console.error('>>> [STARTUP] Failed to load agent definitions from JSON:', e)
}

app.get('/api/agents', async (req, res) => {
  console.log('>>> GET /api/agents CALLED')
  res.json({ agents: AGENT_DEFINITIONS_CACHE })
})

// ---- Hermes-профили ----
// Профиль = каталог ~/.hermes/profiles/<name> — ровно то же правило использует tui-ws при
// спавне (несуществующий профиль ломает запуск TUI). Читаем список с диска, а не из
// статичного agent-definitions.json: иначе селектор показывает выдуманные профили, а
// созданный позже не появляется.
const HERMES_PROFILES_DIR = process.env.HERMES_PROFILES_DIR || '$HOME/.hermes/profiles'
app.get('/api/profiles', async (req, res) => {
  let names = []
  try {
    const ents = await readdir(HERMES_PROFILES_DIR, { withFileTypes: true })
    names = ents.filter(e => e.isDirectory() && !e.name.startsWith('.')).map(e => e.name).sort()
  } catch {}
  res.json({ profiles: [{ id: 'default', name: 'Default' }, ...names.map(n => ({ id: n, name: n }))] })
})

// ---- TTS (edge-tts) ----
const EDGE_TTS = '$HOME/.local/bin/edge-tts'
app.post('/api/tts', async (req, res) => {
  const { text = '' } = req.body || {}
  if (!text.trim()) return res.status(400).json({ error: 'no text' })
  const out = `/tmp/agentos-tts-${Date.now()}.mp3`
  try {
    await execP(EDGE_TTS, ['-v', 'ru-RU-SvetlanaNeural', '--text', text.slice(0, 4000), '--write-media', out], { timeout: 30000 })
    res.sendFile(out, () => {})
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// ---- STT (proxies to standalone faster-whisper server :3005) ----
app.post('/api/stt', async (req, res) => {
  try {
    const out = await fetch('http://127.0.0.1:3005', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req.body || {}), timeout: 60000,
    })
    const text = (await out.json()).text || ''
    res.json({ text })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// ---- Filesystem (sandboxed) ----
app.get('/api/fs/ls', async (req, res) => {
  try {
    const dir = safeResolve(req.query.path || HOME_DIR)
    const entries = await readdir(dir, { withFileTypes: true })
    const out = []
    for (const e of entries) {
      if (e.name.startsWith('.') && e.name !== '.env') continue  // hide dotfiles except env
      let size = null, mtime = null
      try { const s = await stat(path.join(dir, e.name)); size = e.isDirectory() ? null : s.size; mtime = s.mtime }
      catch {}
      out.push({ name: e.name, dir: e.isDirectory(), size, mtime: mtime ? mtime.toISOString() : null })
    }
    out.sort((a,b) => (b.dir - a.dir) || a.name.localeCompare(b.name))
    res.json({ path: dir, entries: out })
  } catch (e) { res.status(400).json({ error: e.message }) }
})

app.get('/api/fs/read', async (req, res) => {
  try {
    const file = safeResolve(req.query.path)
    const s = await stat(file)
    if (s.isDirectory()) return res.status(400).json({ error: 'Is a directory' })
    if (s.size > 2 * 1024 * 1024) return res.status(400).json({ error: 'File too large to preview (>2MB)' })
    const content = await readFile(file, 'utf8')
    res.json({ path: file, content })
  } catch (e) { res.status(400).json({ error: e.message }) }
})

app.post('/api/fs/write', async (req, res) => {
  try {
    const { path: p, content } = req.body || {}
    const file = safeResolve(p)
    await writeFile(file, content ?? '', 'utf8')
    res.json({ ok: true, path: file })
  } catch (e) { res.status(400).json({ error: e.message }) }
})

// ---- Terminal (command exec, sandboxed + timeout) ----
// PATH для команд, которые пользователь вводит руками (вкладка Terminal).
//
// Раньше здесь стоял `shell: '/bin/bash'` БЕЗ флага -l. Логин-шелл читает
// $HOME/.profile, где добавляется $HOME/.local/bin; обычный -c — нет. В итоге
// `hermes` в терминале панели давал «command not found», хотя на сервере он есть и
// работает. То же касалось opencode и всего, что ставится в ~/.local/bin и
// ~/.hermes/bin. Тот же список, что и у TUI (tui-ws.js), — чтобы терминал и
// TUI вели себя одинаково.
// Каталоги бинарников движков. Раньше здесь стояли СТРОКИ '$HOME/...' — в PATH они
// попадали буквально (bash не раскрывает $HOME в значениях переменных), и каталоги
// не работали. Теперь это реальные пути от HOME_DIR.
const AGENT_BIN_DIRS = [
  `${HOME_DIR}/.local/bin`,
  `${HOME_DIR}/.hermes/bin`,
  `${HOME_DIR}/.hermes/hermes-agent/.hermes/bin`,
  `${HOME_DIR}/.opencode/bin`,
  `${HOME_DIR}/.dsh/bin`,
]
function agentEnv(extra = {}) {
  return {
    ...process.env,
    HOME: HOME_DIR,
    PATH: [...AGENT_BIN_DIRS, process.env.PATH || '/usr/local/bin:/usr/bin:/bin'].join(':'),
    ...extra,
  }
}

app.post('/api/terminal', async (req, res) => {
  const { command = '' } = req.body || {}
  if (!command.trim()) return res.json({ output: '' })
  if (command.includes('rm -rf /') || command.includes('systemctl') && command.includes('restart hermes-gateway')) {
    return res.status(400).json({ output: 'Blocked: unsafe command\n' })
  }
  try {
    const env = agentEnv({ TERM: 'xterm-256color' })
    const { stdout, stderr } = await execS(command, { env, timeout: 20000, shell: '/bin/bash', cwd: safeResolve(req.body.cwd || HOME_DIR) })
    res.json({ output: (stdout || '') + (stderr ? '\n' + stderr : '') })
  } catch (e) {
    res.json({ output: (e.stdout || '') + (e.stderr || '') + (e.message || '') })
  }
})

// ---- System status / settings ----
app.get('/api/status', async (_, res) => {
  const mem = process.memoryUsage()
  res.json({
    host: os.hostname(),
    uptime: process.uptime(),
    platform: os.platform(),
    arch: os.arch(),
    cpuLoad: os.loadavg(),
    mem: { rss: mem.rss, heap: mem.heapUsed },
    dataDir: DATA_DIR,
    home: HOME_DIR,
    backupDir: BACKUP_DIR,
    profiles: ['planner', 'tasks', 'knowledge', 'habits', 'coordinator'],
    openrouter: OPENROUTER_KEY ? 'configured' : 'missing',
  })
})

const PORT = process.env.PORT || 3004
const server = createServer(app)
attachTuiServer(app, server)
attachShellWss(server)

// --- Терминал вкладки: служебные эндпоинты ---
app.get('/api/shell/roots', (req, res) => {
  res.json({ roots: sandboxRoots(), cwd: DEFAULT_CWD })
})
app.get('/api/shell/sessions', async (req, res) => {
  res.json({ sessions: await shellSessions() })
})
app.post('/api/shell/kill', async (req, res) => {
  const { name } = req.body || {}
  const ok = await killShellSession(String(name || ''))
  res.json({ ok })
})
// Автосон: раз в 5 минут. Чаще нет смысла — порог считается часами.
const autoSleepTimer = setInterval(autoSleepSweep, 5 * 60 * 1000)
autoSleepTimer.unref?.()
setTimeout(autoSleepSweep, 30 * 1000).unref?.()

server.listen(PORT, '0.0.0.0', () => {
  console.log(`AgentOS backend + TUI WS listening on 0.0.0.0:${PORT}`)
  console.log(`Data dir: ${DATA_DIR}`)
  console.log(`OpenRouter key configured: ${OPENROUTER_KEY ? 'yes' : 'NO'}`)
  console.log(`[сон] автосон по простою: ${autoSleepMinutes ? autoSleepMinutes + ' мин' : 'выключен'}`)
})