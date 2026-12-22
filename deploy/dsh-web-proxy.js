#!/usr/bin/env node
// dsh-web-proxy: обёртка над `dsh web` — захватывает токен из stdout и подставляет его
// ТОЛЬКО при отсутствии сессионного cookie. dsh web валидирует токен, ставит cookie
// dsh-auth-… и делает 303 на чистый URL; после этого cookie уже несёт авторизацию и
// токен не нужен. Если добавить токен повторно — dsh web снова сделает 303 → бесконечный цикл.
//
// Зачем обёртка: `dsh web` печатает URL с одноразовым токеном в лог, и браузер без
// прокси получает 401 «authentication required». Прокси перехватывает токен из вывода
// и добавляет его к первому запросу.
//
// Настройки — через окружение (юнит systemd задаёт их вместе с HOME):
//   DSH_BIN=/usr/bin/dsh  DSH_PORT=3080  PROXY_PORT=3081  DSH_TRUSTED_HOST=<домен>
// HOME наследуется от процесса (systemd Environment=HOME=…) — никаких /root в коде.

const { spawn } = require('child_process')
const http = require('http')
const net = require('net')

const DSH_BIN = process.env.DSH_BIN || '/usr/bin/dsh'
const DSH_PORT = parseInt(process.env.DSH_PORT || '3080', 10)
const PROXY_PORT = parseInt(process.env.PROXY_PORT || '3081', 10)
const TRUSTED_HOST = process.env.DSH_TRUSTED_HOST || ''

const DSH_ARGS = ['web', '--no-open', '--port', String(DSH_PORT), '--host', '127.0.0.1']
if (TRUSTED_HOST) DSH_ARGS.push('--trusted-host', TRUSTED_HOST)

let token = ''
let dshProc = null

function startDsh() {
  // HOME не переопределяем: systemd уже задал HOME владельца панели.
  dshProc = spawn(DSH_BIN, DSH_ARGS, { env: { ...process.env } })
  const onOut = (d) => {
    const s = d.toString()
    process.stdout.write(s)
    const m = s.match(/token=([\w-]+)/)
    if (m) { token = m[1]; console.log('[proxy] token захвачен') }
  }
  dshProc.stdout.on('data', onOut)
  dshProc.stderr.on('data', onOut)
  dshProc.on('exit', (code) => {
    console.log(`[proxy] dsh web вышел (${code}), перезапуск через 3с`)
    token = ''
    setTimeout(startDsh, 3000)
  })
}
startDsh()

// Нужен ли токен? Нет — если уже есть сессионный cookie dsh-auth ИЛИ токен в URL.
const needsToken = (req, url) => {
  if (url.includes('token=')) return false
  const cookie = req.headers.cookie || ''
  if (cookie.includes('dsh-auth')) return false
  return !!token
}

const addToken = (req, url) => {
  if (!needsToken(req, url)) return url
  return url + (url.includes('?') ? '&' : '?') + 'token=' + token
}

const proxy = http.createServer((req, res) => {
  const url = addToken(req, req.url)
  const opts = { host: '127.0.0.1', port: DSH_PORT, path: url, method: req.method, headers: { ...req.headers } }
  const p = http.request(opts, (pr) => { res.writeHead(pr.statusCode, pr.headers); pr.pipe(res) })
  p.on('error', () => { res.writeHead(502, { 'Content-Type': 'text/plain' }); res.end('dsh web недоступен') })
  req.pipe(p)
})

proxy.on('upgrade', (req, socket, head) => {
  let url = req.url
  if (token && !url.includes('token=') && !(req.headers.cookie || '').includes('dsh-auth')) {
    url += (url.includes('?') ? '&' : '?') + 'token=' + token
  }
  const u = new URL(url, `http://127.0.0.1:${DSH_PORT}`)
  const pSocket = net.connect(DSH_PORT, '127.0.0.1', () => {
    const lines = [`${req.method} ${u.pathname}${u.search} HTTP/1.1`]
    for (const [k, v] of Object.entries(req.headers)) lines.push(`${k}: ${v}`)
    pSocket.write(lines.join('\r\n') + '\r\n\r\n')
    if (head && head.length) pSocket.write(head)
    socket.pipe(pSocket); pSocket.pipe(socket)
  })
  pSocket.on('error', () => socket.destroy())
  socket.on('error', () => pSocket.destroy())
})

proxy.listen(PROXY_PORT, () => console.log(`[proxy] слушаю :${PROXY_PORT}`))

process.on('SIGTERM', () => { if (dshProc) dshProc.kill(); proxy.close(); process.exit(0) })
