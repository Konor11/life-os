#!/usr/bin/env bash
# =============================================================================
# Life OS — one-command production install
#
#   sudo bash deploy/install.sh
#
# Installs ONLY Life OS (backend + dashboard) from this repo:
#   1. npm install (backend, dashboard)
#   2. dashboard production build (Vite; needs the raised heap)
#   3. agent-definitions.json (генерится из src/config/agents — в рантайме
#      server.js читает его через readFileSync, ESM он не умеет)
#   4. ОДИН systemd-юнит: lifeos.service — backend (:3004) + dashboard (:3002)
#      под супервизором deploy/lifeos-stack.sh; упал один процесс —
#      systemd перезапускает стек целиком
#   5. enable --now + health check
#   6. (опционально) Caddyfile для os.<domain> — только Life OS
#
# Optional components (AI engines, n8n, Coder) are NOT installed here —
# they are installed from the UI: Настройки life os → «Установка компонентов».
# =============================================================================
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
echo "==> Life OS directory: $DIR"

# ------------------------------------------------ пользователь и его home ----
# Установщик запускают через sudo, но панель должна работать в home того человека,
# который её ставит: у него уже стоят агенты, его ключи и его shell. Раньше всё было
# захардкожено в /root — при установке из-под обычного пользователя конфиги агентов
# уезжали в /root и были недоступны владельцу, а его собственный `hermes` смотрел
# в ~/.hermes: панель и CLI расходились.
LIFEOS_USER="${LIFEOS_USER:-${SUDO_USER:-$(id -un)}}"
LIFEOS_HOME="$(getent passwd "$LIFEOS_USER" 2>/dev/null | cut -d: -f6)"
[ -n "$LIFEOS_HOME" ] || LIFEOS_HOME="/root"
LIFEOS_DIR="$LIFEOS_HOME/.lifeos"
export LIFEOS_USER LIFEOS_HOME LIFEOS_DIR
echo "==> Пользователь: $LIFEOS_USER (home: $LIFEOS_HOME)"

# ------------------------------------------------------------------- domain ----
# Спрашиваем домен СРАЗУ, до всех установок. При `curl | bash` stdin — пайп
# (bash читает из него сам скрипт), поэтому терминал берём через /dev/tty.
PREV_DOMAIN=""
if [ -f "$DIR/deploy/Caddyfile" ]; then
  PREV_DOMAIN=$(grep -vE '^\s*(#|$)' "$DIR/deploy/Caddyfile" | head -1 | awk '{print $1}')
fi

if [ -t 0 ]; then
  # обычный запуск: stdin — терминал
  if [ -n "$PREV_DOMAIN" ]; then
    read -rp "Домен для Life OS (например, os.example.com) [$PREV_DOMAIN]: " BASE_DOMAIN
    BASE_DOMAIN="${BASE_DOMAIN:-$PREV_DOMAIN}"
  else
    read -rp "Домен для Life OS (например, os.example.com): " BASE_DOMAIN
  fi
elif { printf '' >/dev/tty; } 2>/dev/null; then
  # curl | bash: stdin — пайп, но терминал доступен
  printf 'Домен для Life OS (например, os.example.com): ' >/dev/tty
  TTY_DOMAIN=""
  IFS= read -r TTY_DOMAIN </dev/tty || TTY_DOMAIN=""
  if [ -n "$TTY_DOMAIN" ]; then
    BASE_DOMAIN="$TTY_DOMAIN"
  else
    BASE_DOMAIN="${LIFEOS_DOMAIN:-$PREV_DOMAIN}"
  fi
else
  # совсем нет терминала (CI)
  BASE_DOMAIN="${LIFEOS_DOMAIN:-$PREV_DOMAIN}"
fi

if [ -n "$BASE_DOMAIN" ]; then
  echo "==> Домен Life OS: $BASE_DOMAIN"
else
  echo "==> Домен не задан — Caddyfile не сгенерируется."
  echo "    Для неинтерактивной установки: LIFEOS_DOMAIN=example.com curl -fsSL ... | bash"
fi

# ------------------------------------------------------- логин и пароль ----
# Установщик логин и пароль НЕ спрашивает: при первом открытии панель сама показывает форму
# первоначальной настройки (/api/auth/setup) — там их и придумывают.
# Для неинтерактивной установки (CI, чужие скрипты) учётные данные можно задать заранее:
#   LIFEOS_LOGIN=admin LIFEOS_PASSWORD='пароль-8+' ... | bash
# Файл /root/.lifeos/auth.json не перезаписывается, если он уже есть: обновление установщика
# не должно сбрасывать пароль, который пользователь сменил в Настройках.
if [ -n "${LIFEOS_LOGIN:-}" ] && [ -n "${LIFEOS_PASSWORD:-}" ]; then
  if [ -f "$LIFEOS_DIR/auth.json" ]; then
    echo "==> $LIFEOS_DIR/auth.json уже есть — учётные данные установщика не трогаем (смена — в Настройках)"
  else
    mkdir -p "$LIFEOS_DIR" && chmod 700 "$LIFEOS_DIR"
    LIFEOS_AUTH_LOGIN="$LIFEOS_LOGIN" LIFEOS_AUTH_PASSWORD="$LIFEOS_PASSWORD" LIFEOS_DIR="$LIFEOS_DIR" node -e '
      const crypto = require("crypto"), fs = require("fs");
      const p = process.env.LIFEOS_AUTH_PASSWORD, l = process.env.LIFEOS_AUTH_LOGIN;
      const salt = crypto.randomBytes(16).toString("hex");
      const hash = crypto.scryptSync(p, Buffer.from(salt, "hex"), 64, { N: 16384, r: 8, p: 1 }).toString("hex");
      fs.writeFileSync(process.env.LIFEOS_DIR + "/auth.json", JSON.stringify({
        login: l, salt, hash, createdAt: new Date().toISOString(), version: 1 }, null, 2), { mode: 0o600 });
    '
    chmod 600 "$LIFEOS_DIR/auth.json"
    echo "==> Учётные данные созданы из переменных окружения: $LIFEOS_LOGIN"
  fi
else
  echo "==> Логин и пароль панели спросит первый запуск (или задайте LIFEOS_LOGIN и LIFEOS_PASSWORD)."
fi


command -v systemctl >/dev/null 2>&1 || { echo "✘ systemd не найден — этот скрипт для прод-сервера с systemd"; exit 1; }

# -------------------------------------------------- install prerequisites ----
# Определяем пакетный менеджер (apt/dnf/yum/pacman/zypper)
PKG=""
if command -v apt-get >/dev/null 2>&1; then PKG="apt"
elif command -v dnf >/dev/null 2>&1; then PKG="dnf"
elif command -v yum >/dev/null 2>&1; then PKG="yum"
elif command -v pacman >/dev/null 2>&1; then PKG="pacman"
elif command -v zypper >/dev/null 2>&1; then PKG="zypper"
fi

install_pkg() {
  case "$PKG" in
    apt)    apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "$1" ;;
    dnf)    dnf install -y -q "$1" ;;
    yum)    yum install -y -q "$1" ;;
    pacman) pacman -S --noconfirm "$1" ;;
    zypper) zypper --non-interactive install "$1" ;;
  esac
}

# curl — нужен для health check
if ! command -v curl >/dev/null 2>&1; then
  echo "==> ставлю curl"
  [ -n "$PKG" ] && install_pkg curl || { echo "✘ curl не найден и пакетный менеджер не определён — поставь вручную"; exit 1; }
fi

# Node.js 18+ — ставим через NodeSource, если нет или слишком старый
NODE_OK=0
if command -v node >/dev/null 2>&1; then
  NODE_MAJOR=$(node -v | sed 's/^v//' | cut -d. -f1)
  [ "$NODE_MAJOR" -ge 18 ] 2>/dev/null && NODE_OK=1
fi
if [ "$NODE_OK" != "1" ]; then
  echo "==> ставлю Node.js 20 (NodeSource)"
  if [ "$PKG" = "apt" ]; then
    curl -fsSL https://deb.nodesource.com/setup_20.x | bash - >/dev/null
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq nodejs
  elif [ "$PKG" = "dnf" ] || [ "$PKG" = "yum" ]; then
    curl -fsSL https://rpm.nodesource.com/setup_20.x | bash - >/dev/null
    "$PKG" install -y -q nodejs
  else
    echo "✘ не могу поставить Node автоматически (pkg=$PKG) — поставь Node 18+ вручную"
    exit 1
  fi
fi
command -v node >/dev/null 2>&1 || { echo "✘ node не появился после установки"; exit 1; }
command -v npm  >/dev/null 2>&1 || { echo "✘ npm не появился после установки"; exit 1; }

# Сборочные тулзы — нативные модули (node-pty) собираются через node-gyp,
# которому нужны make и g++; python3 тоже нужен (обычно уже есть)
if ! command -v make >/dev/null 2>&1 || ! command -v g++ >/dev/null 2>&1 || ! command -v python3 >/dev/null 2>&1; then
  echo "==> ставлю build tools (make, g++, python3)"
  case "$PKG" in
    apt)    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq build-essential python3 ;;
    dnf)    dnf install -y -q gcc-c++ make python3 ;;
    yum)    yum install -y -q gcc-c++ make python3 ;;
    pacman) pacman -S --noconfirm base-devel python ;;
    zypper) zypper --non-interactive install gcc-c++ make python3 ;;
    *)      echo "✘ не могу поставить build tools автоматически (pkg=$PKG) — поставь make и g++ вручную"; exit 1 ;;
  esac
fi

# Caddy — ставим через официальный репозиторий, если нет ни бинарника, ни docker-caddy
CADDY_PRESENT=0
command -v caddy >/dev/null 2>&1 && CADDY_PRESENT=1
docker ps --format '{{.Names}}' 2>/dev/null | grep -q '^caddy$' && CADDY_PRESENT=1
if [ "$CADDY_PRESENT" != "1" ]; then
  echo "==> ставлю Caddy"
  if [ "$PKG" = "apt" ]; then
    apt-get install -y -qq debian-keyring debian-archive-keyring apt-transport-https curl >/dev/null
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --batch --yes --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg 2>/dev/null
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | tee /etc/apt/sources.list.d/caddy-stable.list >/dev/null
    apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq caddy
  elif [ "$PKG" = "dnf" ] || [ "$PKG" = "yum" ]; then
    tee /etc/yum.repos.d/caddy.repo >/dev/null <<'REPO'
[caddy-stable]
name=Caddy Stable Repository
baseurl=https://dl.cloudsmith.io/public/caddy/stable/rpm/el_any/
gpgcheck=1
repo_gpgcheck=1
enabled=1
gpgkey=https://dl.cloudsmith.io/public/caddy/stable/gpg.key
REPO
    "$PKG" install -y -q caddy
  else
    echo "✘ не могу поставить Caddy автоматически (pkg=$PKG) — поставь вручную: https://caddyserver.com/docs/install"
    echo "   (продолжаю без Caddy — сгенерирую только Caddyfile)"
  fi
fi

# ------------------------------------------------------- stop legacy units ----
systemctl disable --now lifeos-stack.service 2>/dev/null || true
systemctl disable --now agentos-backend.service 2>/dev/null || true
systemctl disable --now agentos-dashboard.service 2>/dev/null || true
pkill -f '[a]gentos-stack.sh' 2>/dev/null || true
pkill -f '[n]ode server.js' 2>/dev/null || true
pkill -f '[s]erve -s .*agentos-dashboard/dist' 2>/dev/null || true
sleep 1

# ---------------------------------------------------------------- backend ----
echo "==> [1/6] backend: npm install"
cd "$DIR/agentos-backend"
npm install --no-audit --no-fund

# ---------------------------------------------------------------- frontend ----
echo "==> [2/6] dashboard: npm install"
cd "$DIR/agentos-dashboard"
npm install --no-audit --no-fund

echo "==> [3/6] dashboard: production build"
NODE_OPTIONS="--max-old-space-size=4096" npm run build

# agent-definitions.json — ЕДИНЫЙ источник определений движков (там же базовые записи
# с baseEngine:true). Установщик его больше НЕ перегенерирует из
# dashboard/src/config/agents/index.js: та регенерация затирала базовые движки.
node -e "
const fs = require('fs');
const d = JSON.parse(fs.readFileSync('$DIR/agentos-backend/agent-definitions.json', 'utf8'));
console.log('agent-definitions.json:', d.length, 'agents');
"

# ---------------------------------------------------------------- units ----
echo "==> [4/6] systemd unit: lifeos.service (backend + dashboard в одном)"

if ! command -v serve >/dev/null 2>&1; then
  npm install -g serve >/dev/null 2>&1 || true
fi

cat > /etc/systemd/system/lifeos.service <<UNIT
[Unit]
Description=LifeOS stack (agentos backend :3004 + dashboard :3002)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$LIFEOS_USER
Environment=HOME=$LIFEOS_HOME
Environment=LIFEOS_USER=$LIFEOS_USER
Environment=LIFEOS_DIR=$LIFEOS_DIR
ExecStart=$DIR/deploy/lifeos-stack.sh
Restart=always
RestartSec=3
TimeoutStopSec=15
KillMode=control-group

[Install]
WantedBy=multi-user.target
UNIT

chmod +x "$DIR/deploy/lifeos-stack.sh" "$DIR/agentos-backend/start_backend.sh"

# CLI реестра доменов: установщики движков/компонентов зовут `lifeos-domain set/get`,
# а не пишут по файлу на каждый домен (см. deploy/lifeos-domain).
install -m 755 "$DIR/deploy/lifeos-domain" /usr/local/bin/lifeos-domain

# Каталог репозитория и данные должны принадлежать владельцу панели: служба теперь
# работает не от root, и root-овые node_modules ей недоступны.
chown -R "$LIFEOS_USER":"$LIFEOS_USER" "$DIR" 2>/dev/null || true
[ -d "$LIFEOS_DIR" ] && chown -R "$LIFEOS_USER":"$LIFEOS_USER" "$LIFEOS_DIR" 2>/dev/null || true

# Права для панели. Под обычным пользователем кнопки установки/обновления/удаления
# компонентов управляют systemd, пишут юниты в /etc и ставят файлы в /opt — без sudo
# они падали бы с permission denied. Даём владельцу панели NOPASSWD-sudo; backend зовёт
# системные команды через `sudo -n` (см. SUDO/withShim в agentos-backend/server.js).
if [ "$LIFEOS_USER" != "root" ]; then
  cat > /etc/sudoers.d/lifeos <<SUDOERS
# Life OS: владелец панели ($LIFEOS_USER) управляет службами и компонентами из веб-панели
$LIFEOS_USER ALL=(ALL) NOPASSWD: ALL
SUDOERS
  chmod 440 /etc/sudoers.d/lifeos
  if command -v visudo >/dev/null 2>&1; then
    visudo -cf /etc/sudoers.d/lifeos >/dev/null 2>&1 || { echo "⚠ sudoers-файл не прошёл проверку — удаляю"; rm -f /etc/sudoers.d/lifeos; }
  fi
  # user-сервисы (hermes gateway) и systemd --user требуют linger
  loginctl enable-linger "$LIFEOS_USER" 2>/dev/null || true
fi

systemctl daemon-reload

# Домашние каталоги/пользователя панель читает отсюда, а не из /root: заменяемо через env.
mkdir -p /etc/lifeos
cat > /etc/lifeos/install.conf <<ICONF
# Life OS install-time identity, written by deploy/install.sh
LIFEOS_USER=$LIFEOS_USER
LIFEOS_HOME=$LIFEOS_HOME
LIFEOS_DIR=$LIFEOS_DIR
ICONF

systemctl enable --now lifeos.service

# Сервер tmux держит ОТДЕЛЬНЫЙ юнит. Внутри cgroup панели он умирал бы при каждом
# `systemctl restart lifeos` — вместе со всеми живыми сессиями агентов. Отдельный юнит и есть
# персистентность TUI: закрыл вкладку или перезапустил панель — агент продолжает работать.
# ВАЖНО: window-size в конфиге НЕ задаём — в tmux 3.6 (Debian) любая запись этой опции роняет
# сервер tmux, и TUI перестаёт запускаться вовсе (проверено).
if ! command -v tmux >/dev/null 2>&1; then
  DEBIAN_FRONTEND=noninteractive apt-get install -y tmux >/dev/null 2>&1 || true
fi

cat > "$LIFEOS_HOME/.lifeos-tmux.conf" <<'TMUXCONF'
# Life OS: терминал панели. Бэкенд перезаписывает этот файл при старте.
set -g default-terminal "tmux-256color"
set -g status off
set -g history-limit 20000
set -g mouse off
set -g escape-time 10
set -g focus-events on
set -g destroy-unattached off
TMUXCONF
chown "$LIFEOS_USER":"$LIFEOS_USER" "$LIFEOS_HOME/.lifeos-tmux.conf" 2>/dev/null || true

cat > /etc/systemd/system/lifeos-tui.service <<UNIT
[Unit]
Description=Life OS: tmux-сервер для TUI-сессий агентов (переживает перезапуск панели)
After=network.target

[Service]
Type=oneshot
RemainAfterExit=yes
User=$LIFEOS_USER
Environment=HOME=$LIFEOS_HOME
ExecStart=/usr/bin/tmux -L lifeos -f $LIFEOS_HOME/.lifeos-tmux.conf new-session -d -s __keeper "sleep infinity"
ExecStop=-/usr/bin/tmux -L lifeos kill-server

[Install]
WantedBy=multi-user.target
UNIT

systemctl daemon-reload
if command -v tmux >/dev/null 2>&1; then systemctl enable --now lifeos-tui.service >/dev/null 2>&1 || true; fi

# ---------------------------------------------------------------- health ----
echo "==> [5/6] health check"
ok=0
for i in $(seq 1 15); do
  b=$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 http://127.0.0.1:3004/api/status || true)
  d=$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 http://127.0.0.1:3002/ || true)
  if [ "$b" = "200" ] && [ "$d" = "200" ]; then ok=1; break; fi
  sleep 2
done

if [ "$ok" != "1" ]; then
  echo "✘ health check не прошёл. Логи: journalctl -u lifeos -n 50"
  exit 1
fi

echo ""
echo "✔ Life OS установлен и запущен (lifeos.service)"
echo "   backend  : http://127.0.0.1:3004/api/status → 200"
echo "   dashboard: http://127.0.0.1:3002/ → 200"
echo "   Логи     : journalctl -u lifeos -f"

# ---------------------------------------------------------------- Caddy ------
echo "==> [6/6] Caddyfile для os.<domain> (опционально)"

if ! command -v caddy >/dev/null 2>&1 && ! docker ps --format '{{.Names}}' | grep -q '^caddy$'; then
  echo "   Caddy не обнаружен (ни systemd, ни docker). Сгенерирую deploy/Caddyfile —"
  echo "   настройте его вручную или положите в /etc/caddy/Caddyfile и перезапустите Caddy."
  GENERATE_ONLY=1
else
  GENERATE_ONLY=0
fi

if [ -z "$BASE_DOMAIN" ]; then
  echo "   Домен не задан — пропускаю генерацию Caddyfile."
  echo "   Настройте Caddy вручную: deploy/Caddyfile → /etc/caddy/Caddyfile"
else
  if ! [[ "$BASE_DOMAIN" =~ ^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$ ]]; then
    echo "   ⚠ Формат домена подозрительный: '$BASE_DOMAIN' — ожидается example.com"
    echo "   Генерирую как есть, проверьте вручную."
  fi

  OS_DOMAIN="$BASE_DOMAIN"

  # Движки и компоненты открываются в iframe со страницы Life OS, поэтому CSP должен
  # разрешать их домены. Здесь задаём всё семейство (<id>.example.com для lifeos.example.com);
  # установщик движка дополнительно вписывает в CSP свой домен, если тот вне семейства.
  case "$OS_DOMAIN" in
    *.*.*) FRAME_WILD="*.${OS_DOMAIN#*.}" ;;
    *)     FRAME_WILD="*.${OS_DOMAIN}" ;;
  esac

  echo "   Генерирую Caddyfile для: $OS_DOMAIN (Life OS)"
  echo "   Домены движков в CSP: https://$FRAME_WILD"

  cat > "$DIR/deploy/Caddyfile" <<CADDY
# Auto-generated by deploy/install.sh for base domain: $BASE_DOMAIN
# DO NOT EDIT MANUALLY — re-run install.sh to regenerate.
# Домены движков (Hermes, OpenCode) добавляются в этот файл при их установке из панели.

$OS_DOMAIN {
    handle /api/* {
        reverse_proxy 127.0.0.1:3004
    }
    handle /ws/* {
        reverse_proxy 127.0.0.1:3004
    }
    handle /ocapi/* {
        uri replace /ocapi /api
        reverse_proxy 127.0.0.1:4096
    }
    handle /agent/openclaw/* {
        reverse_proxy 127.0.0.1:6286
    }
    handle {
        reverse_proxy 127.0.0.1:3002
        header Cache-Control "no-store, no-cache, max-age=0"
    }
    header {
        Content-Security-Policy "default-src 'self' https://fonts.googleapis.com https://fonts.gstatic.com https://unpkg.com; script-src 'self' 'unsafe-inline' 'unsafe-eval' https://unpkg.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: blob:; connect-src 'self' wss://$OS_DOMAIN https://$OS_DOMAIN https://$FRAME_WILD; frame-src 'self' https://$OS_DOMAIN https://$FRAME_WILD"
        X-Content-Type-Options "nosniff"
        Referrer-Policy "strict-origin-when-cross-origin"
    }
}
CADDY

  echo "   ✓ deploy/Caddyfile обновлён"

  if [ "$GENERATE_ONLY" = "0" ]; then
    if docker ps --format '{{.Names}}' | grep -q '^caddy$'; then
      echo "   Перезапускаю Caddy (docker)..."
      if [ -f /etc/caddy/Caddyfile ]; then
        cp "$DIR/deploy/Caddyfile" /etc/caddy/Caddyfile
      fi
      docker restart caddy >/dev/null && echo "   ✓ Caddy перезапущен" || echo "   ⚠ docker restart caddy не удался — проверьте вручную"
    elif systemctl is-active --quiet caddy 2>/dev/null; then
      echo "   Перезагружаю Caddy (systemd)..."
      cp "$DIR/deploy/Caddyfile" /etc/caddy/Caddyfile
      systemctl reload caddy && echo "   ✓ Caddy перезагружен" || echo "   ⚠ systemctl reload caddy не удался — проверьте вручную"
    else
      echo "   Caddy найден, но не как docker и не как systemd — примените deploy/Caddyfile вручную"
    fi
  fi
fi

echo ""
echo "=== ИТОГ ==="
if [ -n "${BASE_DOMAIN:-}" ]; then
  echo "Life OS:      https://$OS_DOMAIN"
fi
echo "Компоненты (n8n, Coder, движки): вкладка «Установка компонентов» в UI"
echo "Логи:         journalctl -u lifeos -f"