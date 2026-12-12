# Docker 项目管理（Cockpit 插件）

一个直接嵌进 Cockpit 的 Docker Compose 项目管理面板：Debian / Ubuntu 上装好 Cockpit 后，在浏览器里就能管理所有 Compose 项目，不用再开 SSH 敲命令。

---

## 功能

**顶部标签：项目 / 设置**

页面顶部是「项目」「设置」两个标签，设置不再藏在齿轮按钮里；切换标签不影响后台刷新节奏。

**顶部概览条**

列表页顶部是一条 Docker 运行概览，六格：项目数（含运行中数量）、容器（运行/总数）、CPU（容器合计 / 核数）、内存（占用 / 总内存）、网络（累计收发）、磁盘（镜像+容器+卷+构建缓存，附镜像数）。数据来自 `docker info`、`docker stats --no-stream`、`docker system df`，随列表一起 8 秒刷新。

**布局**

页面宽度跟随浏览器，不设最大宽度；概览条的六格文字与内边距按容器宽度等比缩放（`cqw` + `clamp`，小屏有下限保证可读），项目卡片列宽在 300–440px 之间随视口浮动。窗口小于 900px 时概览条降为 3 列，小于 560px 降为 2 列、卡片单列。

**资源清理**

顶栏「清理」按钮（或点击概览条的「磁盘」格）打开清理面板：四类资源各自展开成明细列表，逐项列出未使用的镜像（仓库:标签 · 时间 · 大小）、已停止的容器（状态 · 镜像）、未使用的数据卷、未使用的网络，每项独立勾选，分组标题的全选框可一键切换整组，顶部有全局「全选」与「已选 N 项，镜像约 X」的汇总。

"未使用"的判定依据是 `docker ps -a` 的实际占用：被任何容器（含已停止）引用的镜像 / 挂载的数据卷 / 接入的网络都不会出现在列表里。确认后按类型合并成一条命令执行（`docker rmi -f` / `docker rm -f` / `docker volume rm` / `docker network rm`），只删勾选项，不使用 `prune` 全量清理。

顶栏「清理」按钮（或点击概览条的「磁盘」格）打开清理面板，按四类统计未被使用的资源并给出可回收空间：未使用的镜像（`docker image prune -a`）、已停止的容器（`docker container prune`）、未使用的数据卷（`docker volume prune`）、未使用的网络（`docker network prune`）。每类可单独勾选，无内容的条目自动置灰，确认后逐条执行并回显过程输出。

**项目列表**

- 自动扫描 Compose 目录下的每个子文件夹（识别 `compose.yaml` / `compose.yml` / `docker-compose.yaml` / `docker-compose.yml`）
- 卡片显示：运行状态（含运行容器数）、项目路径、**服务数量**、**镜像总体积**（本地未拉取的镜像会提示“镜像未拉取”）
- 每个项目固定一排操作图标：**启动 / 重启 / 升级 / 日志 / 删除**
- 顶部「**全部更新**」：一次确认后依次对所有项目执行 `pull` + `up -d --remove-orphans`，全程流式输出
- 列表每 8 秒自动刷新；服务数/镜像体积按 compose 文件修改时间缓存，不会反复解析

**项目详情**（点击卡片进入）

- 顶部汇总：服务数、容器总数、运行中、异常、镜像体积、CPU 合计、内存占用 / 总限额
- 容器明细表：容器名、服务、状态（含健康检查）、镜像、端口映射、实时 CPU、内存
- 单容器操作：重启、查看实时日志、进入容器终端
- **容器终端**：对话框式真终端（xterm.js + `docker exec -it`），支持 bash / ash / sh 自动探测、窗口尺寸自适应（`stty rows/cols`）、块状蓝色光标，可直接在里面跑 `vim`、`nano`、`top` 等交互程序
- 项目级操作：启动 / 停止 / 重启 / 升级 / 日志 / 删除

**设置页**

- **Compose 项目目录**：之后所有新建项目都在这个目录下以子文件夹创建，保存时自动 `mkdir -p`
- **镜像加速地址**：写入 `/etc/docker/daemon.json` 的 `registry-mirrors`，支持多行，保留文件里其它配置；可选保存后自动重启 Docker
- **运行环境检测**：Docker 版本、Compose 版本、`docker.service` 状态
- 查看当前 `daemon.json` 原文

**其它**

- 新建项目：填名称 + 粘贴 compose 内容即可创建目录并一键拉起
- 升级 = `docker compose pull` + `up -d --remove-orphans`，全程流式输出
- 删除时可选：是否删数据卷、是否删镜像、是否删项目目录（默认勾选删目录）
- 日志为实时流，支持自动滚动、清空、关闭
- 界面显示插件版本号：顶栏标题旁徽标、设置页「运行环境」首行、设置页底部版本行
- 自动跟随 Cockpit 的浅色 / 深色主题

**加载性能（v1.9.0）**

- xterm.js（约 290 KB）改为按需加载：首屏不再同步引入，点「进入容器终端」时才拉取，弹窗先显示“正在加载终端组件…”
- 概览统计的 `docker info` / `docker stats` / `docker system df` 三条命令并行执行，不再串行等待
- 最慢的 `docker system df` 从首屏链路摘出，先渲染界面、再后台补齐磁盘读数（自动轮询最多每 60 秒跑一次）
- 项目列表与概览统计并行发起；镜像体积列表缓存 60 秒；概览数据写入 sessionStorage，刷新页面时数字立即显示
- 实测：远程服务器上首屏项目卡片约 1.2 秒出现，首屏 HTML 中不含任何 xterm 脚本

**加载性能（v1.9.1）**

- 两阶段渲染：`docker compose ls` 一返回就先画出卡片，服务数 / 镜像体积随后补齐；`docker info` 一到就先刷新概览数字，`docker stats`（约 1 秒）与磁盘统计后台补
- `find` 与 `docker compose ls` 并行执行，不再串行
- `docker images` 与逐项目的 `compose config` 并行跑
- 项目列表、项目元信息、镜像体积写入 sessionStorage：刷新页面时卡片和数字瞬间出现，再静默校正
- `docker stats` 与 `docker info` 同时发起（原先串行），CPU / 内存 / 网络沿用上一次的缓存值先显示，采样回来再覆盖
- 实测（远程服务器冷启动、清空 sessionStorage）：项目卡片约 0.39 秒出现，概览统计约 1.57 秒全部补齐；v1.9.0 同期约 1.17 秒

---

## 安装

### 方式一：deb 包（推荐）

```bash
sudo dpkg -i cockpit-dockerman_1.9.1_all.deb
sudo apt -f install   # 若提示缺少依赖
```

装完访问 `https://<服务器IP>:9090/dockerman/`，或从 Cockpit 左侧菜单 **系统 → Docker 项目管理** 进入（`menu` 键，非 `tools`）。

deb 安装时自动完成：创建 `/etc/dockerman/config.json`、创建 `/docker`、重启 `cockpit.socket` 刷新菜单。

卸载：

```bash
sudo dpkg -r cockpit-dockerman          # 保留 /etc/dockerman
sudo dpkg -P cockpit-dockerman          # 连配置一起删
```

### 方式二：源码 + 安装脚本

```bash
sudo apt install -y cockpit docker.io docker-compose-plugin   # 若尚未安装
sudo bash install.sh
sudo bash install.sh uninstall [--purge]
```

### 自己重新打包

```bash
bash build-deb.sh 1.9.1        # 输出 dist/cockpit-dockerman_1.9.1_all.deb
```

版本号只有一个来源：`app.js` 顶部的 `APP_VERSION`。打包脚本会读取它，若与命令行参数不一致会给出提示，避免包里版本和界面显示对不上。

---

## 权限说明

插件通过 `cockpit.spawn(..., {superuser: "try"})` 调用 docker，即复用当前登录用户的 sudo 权限：

- 用户需在 `sudo` 组，否则页面顶部会出现「需要管理员权限」提示条，点击即可弹出 Cockpit 的授权框
- 首次执行操作时 Cockpit 可能会要求输入密码，属正常行为
- 出于安全考虑，不修改 sudoers、不放开 docker socket 权限

---

## 目录结构

```
dockerman/
├── manifest.json       # Cockpit 插件清单（menu 键 → 注册到「系统」菜单最末，order 110）
├── index.html          # 页面结构 + 内联 SVG 图标
├── app.css             # 样式（浅色/深色主题自适应）
├── app.js              # 全部逻辑：扫描项目、服务数/镜像体积、批量更新、日志流、容器终端、设置
├── install.sh          # 源码方式安装 / 卸载
├── build-deb.sh        # 生成 deb 包
├── cockpit-mock.js     # 本地预览用的模拟 Cockpit API（生产不安装）
├── vendor/             # xterm.js / addon-fit.js / xterm.css（MIT，按需加载）
├── dist/               # 构建产物（deb）
├── docs/               # 界面截图
└── README.md
```

---

## 本地预览（无需服务器）

直接用浏览器打开 `index.html` 即可——检测不到 Cockpit 时会自动加载 `cockpit-mock.js`，用 4 个示例项目和模拟数据把界面完整跑起来，方便先看效果再部署。

---

## 默认配置

`/etc/dockerman/config.json`

```json
{
  "composeDir": "/docker",
  "registryMirrors": []
}
```

改完也可以手动 `systemctl restart docker` 让镜像加速生效。

---

## 兼容性

| 组件 | 版本 |
| --- | --- |
| Cockpit | ≥ 246（Debian 12、Ubuntu 22.04 / 24.04 自带版本均可） |
| Docker Engine | ≥ 20.10 |
| Docker Compose | v2 插件（`docker compose`，非 v1 的 `docker-compose`） |

降级兼容策略：

- 不支持 `docker compose ls --format json` 时，回退到解析 `docker ps -a` 的容器标签判断项目状态
- 不支持 `docker compose config --format json` 时，回退到 `config --services`（只显示服务数）
- 精简版 `find` 不支持 `-printf` 时，回退到普通列举（此时服务数/镜像体积不做缓存）