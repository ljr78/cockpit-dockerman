#!/usr/bin/env bash
# ==========================================================
# 构建 Debian 安装包：dist/cockpit-dockerman_<version>_all.deb
# 用法： bash build-deb.sh [version]
# ==========================================================
set -euo pipefail

PKG="cockpit-dockerman"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FILE_VERSION="$(sed -n "s/.*var APP_VERSION = '\([^']*\)'.*/\1/p" "${ROOT}/app.js" | head -n1)"
VERSION="${1:-${FILE_VERSION:-0.0.1}}"
if [ -n "${FILE_VERSION}" ] && [ "${FILE_VERSION}" != "${VERSION}" ]; then
  echo "! 注意：app.js 中版本为 ${FILE_VERSION}，本次打包使用 ${VERSION}（界面会显示 ${FILE_VERSION}）" >&2
fi
BUILD="${ROOT}/.build/${PKG}_${VERSION}_all"
DIST="${ROOT}/dist"

rm -rf "${ROOT}/.build"
mkdir -p "${BUILD}/DEBIAN" \
         "${BUILD}/usr/share/cockpit/dockerman" \
         "${BUILD}/usr/share/doc/${PKG}" \
         "${DIST}"

# ---- 程序文件（不含本地预览用的 mock 与截图） ----
install -m 644 "${ROOT}/manifest.json" "${BUILD}/usr/share/cockpit/dockerman/manifest.json"
install -m 644 "${ROOT}/index.html"    "${BUILD}/usr/share/cockpit/dockerman/index.html"
install -m 644 "${ROOT}/app.css"       "${BUILD}/usr/share/cockpit/dockerman/app.css"
install -m 644 "${ROOT}/app.js"        "${BUILD}/usr/share/cockpit/dockerman/app.js"

# ---- 内置前端依赖（xterm.js 终端仿真，MIT） ----
mkdir -p "${BUILD}/usr/share/cockpit/dockerman/vendor"
install -m 644 "${ROOT}/vendor/xterm.js"      "${BUILD}/usr/share/cockpit/dockerman/vendor/xterm.js"
install -m 644 "${ROOT}/vendor/xterm.css"     "${BUILD}/usr/share/cockpit/dockerman/vendor/xterm.css"
install -m 644 "${ROOT}/vendor/addon-fit.js"  "${BUILD}/usr/share/cockpit/dockerman/vendor/addon-fit.js"

install -m 644 "${ROOT}/README.md" "${BUILD}/usr/share/doc/${PKG}/README.md"

SIZE_KB=$(du -sk --exclude=DEBIAN "${BUILD}" | cut -f1)

# ---- control ----
cat > "${BUILD}/DEBIAN/control" <<EOF
Package: ${PKG}
Version: ${VERSION}
Section: admin
Priority: optional
Architecture: all
Maintainer: Liu Shengxin <liu@localhost>
Installed-Size: ${SIZE_KB}
Depends: cockpit
Recommends: docker.io | docker-ce | moby-engine, docker-compose-plugin | docker-compose-v2
Description: Docker Compose project manager for Cockpit
 A Cockpit module to manage Docker Compose projects from the browser:
 scan a configurable compose directory, start / stop / restart / upgrade
 / delete projects with one click, browse all containers of a project
 with live CPU and memory usage, stream logs, and configure the Docker
 registry mirror in the settings page.
 .
 中文说明：在 Cockpit 中管理 Docker Compose 项目（启动、重启、升级、
 删除、日志、容器明细、镜像加速设置）。
EOF

# ---- 维护者脚本 ----
cat > "${BUILD}/DEBIAN/postinst" <<'EOF'
#!/bin/sh
set -e
case "$1" in
  configure)
    mkdir -p /etc/dockerman
    if [ ! -f /etc/dockerman/config.json ]; then
      cat > /etc/dockerman/config.json <<'JSON'
{
  "composeDir": "/docker",
  "registryMirrors": []
}
JSON
      chmod 644 /etc/dockerman/config.json
    fi
    mkdir -p /docker
    if systemctl list-unit-files 2>/dev/null | grep -q '^cockpit.socket'; then
      systemctl try-restart cockpit.socket >/dev/null 2>&1 || true
    fi
  ;;
esac
exit 0
EOF

cat > "${BUILD}/DEBIAN/postrm" <<'EOF'
#!/bin/sh
set -e
if [ "$1" = "purge" ]; then
  rm -rf /etc/dockerman
fi
exit 0
EOF

chmod 755 "${BUILD}/DEBIAN/postinst" "${BUILD}/DEBIAN/postrm"

# ---- 打包 ----
OUT="${DIST}/${PKG}_${VERSION}_all.deb"
dpkg-deb --build --root-owner-group "${BUILD}" "${OUT}"
rm -rf "${ROOT}/.build"

echo
echo "已生成：${OUT}"
dpkg-deb -I "${OUT}" | sed -n '1,20p'