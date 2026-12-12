#!/usr/bin/env bash
# ==========================================================
# Docker Manager for Cockpit —— 安装 / 卸载脚本
# 适用：Debian / Ubuntu + Cockpit + Docker
# ==========================================================
set -euo pipefail

PKG="dockerman"
DEST="/usr/share/cockpit/${PKG}"
CONF_DIR="/etc/dockerman"
CONF="${CONF_DIR}/config.json"
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEFAULT_DIR="/docker"

c_ok()   { printf '\033[32m✓ %s\033[0m\n' "$*"; }
c_warn() { printf '\033[33m! %s\033[0m\n' "$*"; }
c_err()  { printf '\033[31m✗ %s\033[0m\n' "$*" >&2; }

need_root() {
  if [ "$(id -u)" -ne 0 ]; then
    c_err "请用 root 运行：sudo bash install.sh"
    exit 1
  fi
}

uninstall() {
  need_root
  echo "移除 ${DEST} …"
  rm -rf "$DEST"
  c_ok "已卸载插件（配置保留在 ${CONF}）"
  if [ "${1:-}" = "--purge" ]; then
    rm -rf "$CONF_DIR"
    c_ok "配置文件已删除"
  fi
  echo "如需彻底清理，可执行：rm -rf ${DEFAULT_DIR}"
  exit 0
}

install_all() {
  need_root

  # 1. 依赖检查
  if ! command -v docker >/dev/null 2>&1; then
    c_warn "未检测到 docker 命令，请先安装 Docker Engine"
  else
    c_ok "Docker：$(docker --version 2>/dev/null | head -n1)"
  fi
  if ! docker compose version >/dev/null 2>&1; then
    c_warn "未检测到 docker compose 插件，请安装：apt install docker-compose-plugin"
  else
    c_ok "Compose：$(docker compose version --short 2>/dev/null || echo ok)"
  fi
  if [ ! -d /usr/share/cockpit ]; then
    c_warn "未检测到 /usr/share/cockpit，请先安装 Cockpit：apt install cockpit"
    mkdir -p /usr/share/cockpit
  fi

  # 2. 安装静态文件
  mkdir -p "$DEST"
  install -m 644 "${SRC}/manifest.json"  "${DEST}/manifest.json"
  install -m 644 "${SRC}/index.html"     "${DEST}/index.html"
  install -m 644 "${SRC}/app.css"        "${DEST}/app.css"
  install -m 644 "${SRC}/app.js"         "${DEST}/app.js"
  # cockpit-mock.js 仅本地预览使用，生产环境不安装
  c_ok "插件文件已安装到 ${DEST}"

  # 3. 配置目录与默认配置
  mkdir -p "$CONF_DIR"
  if [ ! -f "$CONF" ]; then
    cat > "$CONF" <<EOF
{
  "composeDir": "${DEFAULT_DIR}",
  "registryMirrors": []
}
EOF
    c_ok "已生成默认配置 ${CONF}"
  else
    c_ok "保留已有配置 ${CONF}"
  fi
  chmod 644 "$CONF"

  # 4. Compose 项目目录
  if [ ! -d "$DEFAULT_DIR" ]; then
    mkdir -p "$DEFAULT_DIR"
    c_ok "已创建 Compose 目录 ${DEFAULT_DIR}"
  fi

  # 5. 重启 cockpit 以刷新菜单（不影响正在进行的会话）
  if systemctl list-unit-files | grep -q '^cockpit.socket'; then
    systemctl try-restart cockpit.socket >/dev/null 2>&1 || true
  fi

  echo
  echo "============================================================"
  echo " 安装完成"
  echo "============================================================"
  echo " 访问地址： https://<服务器IP>:9090/dockerman/"
  echo " 菜单入口： Cockpit 左侧「系统」→ Docker 项目管理"
  echo " 配置文件： ${CONF}"
  echo " 项目目录： ${DEFAULT_DIR}"
  echo
  echo " 提示：使用 Docker 需要当前登录用户在 sudo 组，"
  echo "       页面首次操作会弹出 Cockpit 的管理员授权窗口。"
  echo "============================================================"
}

case "${1:-install}" in
  install)            install_all ;;
  uninstall)          uninstall "${2:-}" ;;
  *)                  echo "用法: $0 [install|uninstall [--purge]]"; exit 1 ;;
esac