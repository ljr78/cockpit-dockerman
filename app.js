/* ==========================================================
 * Docker Manager for Cockpit
 * 单文件前端应用：项目管理 / 容器详情 / 日志 / 设置
 * ========================================================== */
(function () {
  'use strict';

  /* ------------------------------------------------------------------
   * 常量与状态
   * ------------------------------------------------------------------ */
  var APP_VERSION = '1.9.1';
  var CONFIG_PATH = '/etc/dockerman/config.json';
  var DAEMON_JSON = '/etc/docker/daemon.json';
  var DEFAULT_CONFIG = { composeDir: '/docker', registryMirrors: [] };
  var FILE_ORDER = ['compose.yaml', 'compose.yml', 'docker-compose.yaml', 'docker-compose.yml'];

  var perf = null;   // 首屏性能打点，init 时初始化

  var state = {
    config: { composeDir: '', registryMirrors: [] },
    projects: [],
    view: 'projects',
    current: null,
    containers: [],
    stats: {},
    overview: null,
    diskPending: false,
    lastDiskAt: 0,
    busy: false,
    timer: null,
    logs: { proc: null, follow: true, sub: '' }
  };

  var $ = function (sel, root) { return (root || document).querySelector(sel); };

  /* ------------------------------------------------------------------
   * 基础工具
   * ------------------------------------------------------------------ */
  function esc(s) {
    return String(s === undefined || s === null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function icon(name) {
    return '<svg viewBox="0 0 24 24" aria-hidden="true"><use href="#i-' + name + '"/></svg>';
  }

  function stripAnsi(s) {
    return String(s).replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '');
  }

  function toast(msg, type) {
    var el = $('#toast');
    el.textContent = msg;
    el.className = 'dm-toast ' + (type || '');
    clearTimeout(el._t);
    el._t = setTimeout(function () { el.className = 'dm-toast hidden'; }, 2600);
  }

  function parseJsonLoose(text) {
    var t = String(text || '').trim();
    if (!t) return [];
    try {
      var v = JSON.parse(t);
      return Array.isArray(v) ? v : [v];
    } catch (e) { /* 按行解析 */ }
    var out = [];
    t.split('\n').forEach(function (line) {
      line = line.trim();
      if (!line) return;
      try { out.push(JSON.parse(line)); } catch (e2) { /* ignore */ }
    });
    return out;
  }

  var hasCockpit = function () {
    return typeof window.cockpit !== 'undefined' && !!window.cockpit.spawn;
  };

  function isPermError(err) {
    var m = (err && (err.message || err.toString())) || '';
    return /access.?denied|not permitted|permission|no polkit|authorization|鉴权|权限|sudo/i.test(m);
  }

  /* ------------------------------------------------------------------
   * 命令执行
   * ------------------------------------------------------------------ */
  function exec(argv, opts) {
    opts = opts || {};
    return new Promise(function (resolve, reject) {
      if (!hasCockpit()) { reject(new Error('当前不在 Cockpit 环境中')); return; }
      var proc;
      try {
        proc = cockpit.spawn(argv, { superuser: opts.superuser || 'try', err: 'message' });
      } catch (e) { reject(e); return; }
      if (opts.input !== undefined) {
        try { proc.input(opts.input); } catch (e) { /* ignore */ }
      }
      proc.then(function (out) { resolve(out === undefined || out === null ? '' : String(out)); })
        .catch(function (err) { reject(err); });
    });
  }

  function execSafe(argv, opts) {
    return exec(argv, opts).catch(function (err) {
      if (isPermError(err)) showAdminBanner(true);
      throw err;
    });
  }

  /* ------------------------------------------------------------------
   * 管理员权限
   * ------------------------------------------------------------------ */
  function showAdminBanner(show) {
    $('#adminBanner').classList.toggle('hidden', !show);
  }

  function grantAdmin() {
    if (!hasCockpit()) return;
    var proc = cockpit.spawn(['/bin/true'], { superuser: 'require', err: 'message' });
    proc.then(function () {
      showAdminBanner(false);
      toast('已获得管理员权限', 'ok');
      reloadAll();
    }).catch(function () { toast('授权失败，请检查账号 sudo 权限', 'err'); });
  }

  /* ------------------------------------------------------------------
   * 配置读写
   * ------------------------------------------------------------------ */
  async function loadConfig() {
    var cfg = { composeDir: DEFAULT_CONFIG.composeDir, registryMirrors: [] };
    try {
      var txt = await execSafe(['cat', CONFIG_PATH]);
      var parsed = JSON.parse(txt || '{}');
      if (parsed && typeof parsed === 'object') {
        cfg.composeDir = parsed.composeDir || DEFAULT_CONFIG.composeDir;
        cfg.registryMirrors = Array.isArray(parsed.registryMirrors) ? parsed.registryMirrors : [];
      }
    } catch (e) {
      /* 首次运行：尝试落盘默认配置 */
      saveConfig(cfg).catch(function () { });
    }
    state.config = cfg;
    return cfg;
  }

  async function writeFile(path, text) {
    if (window.cockpit && typeof cockpit.file === 'function') {
      var f = cockpit.file(path, { superuser: 'try' });
      await f.replace(text);
      try { if (f.close) f.close(); } catch (e) { /* ignore */ }
      return;
    }
    await execSafe(['tee', path], { input: text });
  }

  async function readFile(path) {
    if (window.cockpit && typeof cockpit.file === 'function') {
      var f = cockpit.file(path, { superuser: 'try' });
      var txt = await f.read();
      try { if (f.close) f.close(); } catch (e) { /* ignore */ }
      return txt == null ? '' : txt;
    }
    return await execSafe(['cat', path]);
  }

  async function saveConfig(cfg) {
    await execSafe(['mkdir', '-p', '/etc/dockerman']);
    await writeFile(CONFIG_PATH, JSON.stringify(cfg, null, 2) + '\n');
    state.config = cfg;
  }

  /* ------------------------------------------------------------------
   * 项目扫描
   * ------------------------------------------------------------------ */
  function deriveName(dir) {
    var base = dir.replace(/\/+$/, '').split('/').pop() || 'project';
    return base.toLowerCase().replace(/[^a-z0-9_-]/g, '');
  }

  function parseStatus(text) {
    var s = String(text || '');
    var run = /running\((\d+)\)/.exec(s);
    if (run) return { state: 'running', running: parseInt(run[1], 10) };
    var ex = /exited\((\d+)\)/.exec(s);
    if (ex) return { state: 'stopped', running: 0 };
    var pa = /paused\((\d+)\)/.exec(s);
    if (pa) return { state: 'paused', running: 0 };
    if (!s) return { state: 'none', running: 0 };
    return { state: 'unknown', running: 0 };
  }

  async function listComposeProjects() {
    var dir = (state.config.composeDir || '').trim().replace(/\/+$/, '');
    if (!dir) return [];

    // compose ls 与 find 并行，省掉一次串行等待
    var lsPromise = execSafe(['docker', 'compose', 'ls', '--all', '--format', 'json']);
    lsPromise.catch(function () { /* 老版本 compose 无该子命令，稍后回退到 docker ps */ });

    var files = [];
    try {
      var out = await execSafe(['find', dir, '-maxdepth', '2', '-type', 'f', '(',
        '-name', 'compose.yaml', '-o', '-name', 'compose.yml',
        '-o', '-name', 'docker-compose.yaml', '-o', '-name', 'docker-compose.yml', ')',
        '-printf', '%p\t%T@\n']);
      files = out.split('\n').map(function (s) { return s.trim(); }).filter(Boolean);
    } catch (e) {
      // 某些精简版 find 不支持 -printf，回退到普通列举
      try {
        var out2 = await execSafe(['find', dir, '-maxdepth', '2', '-type', 'f', '(',
          '-name', 'compose.yaml', '-o', '-name', 'compose.yml',
          '-o', '-name', 'docker-compose.yaml', '-o', '-name', 'docker-compose.yml', ')']);
        files = out2.split('\n').map(function (s) { return s.trim(); }).filter(Boolean);
      } catch (e2) { /* 目录不存在等情况 */ }
    }

    var byDir = {};
    files.forEach(function (line) {
      var tab = line.indexOf('\t');
      var f = tab >= 0 ? line.slice(0, tab).trim() : line;
      var mtime = tab >= 0 ? parseFloat(line.slice(tab + 1)) || 0 : 0;
      var i = f.lastIndexOf('/');
      var d = i < 0 ? '' : f.slice(0, i);
      var b = f.slice(i + 1);
      if (!d || d === dir) return;              // 只把子目录视为项目
      if (!FILE_ORDER.includes(b)) return;
      if (!byDir[d] || FILE_ORDER.indexOf(b) < FILE_ORDER.indexOf(byDir[d].base)) {
        byDir[d] = { dir: d, file: f, base: b, mtime: mtime };
      }
    });

    // 通过 docker compose ls 获取真实项目名与状态
    var lsMap = {};
    var lsByName = {};
    var lsOk = false;
    try {
      var lsOut = await lsPromise;
      parseJsonLoose(lsOut).forEach(function (it) {
        if (!it || !it.Name) return;
        lsByName[it.Name] = it;
        String(it.ConfigFiles || '').split(',').forEach(function (cf) {
          var k = cf.trim();
          if (k) lsMap[k] = it;
        });
      });
      lsOk = true;
    } catch (e) { /* 老版本 compose 无该子命令 */ }

    // 兜底：从 docker ps 读取
    var containerMap = null;
    if (!lsOk) {
      try {
        var psOut = await execSafe(['docker', 'ps', '-a', '--format', '{{json .}}']);
        containerMap = {};
        parseJsonLoose(psOut).forEach(function (c) {
          var lab = parseLabels(c.Labels);
          var proj = lab['com.docker.compose.project'];
          if (!proj) return;
          if (!containerMap[proj]) containerMap[proj] = { total: 0, running: 0 };
          containerMap[proj].total++;
          if (String(c.State || '').toLowerCase() === 'running') containerMap[proj].running++;
        });
      } catch (e) { containerMap = null; }
    }

    var list = Object.keys(byDir).map(function (d) {
      var p = byDir[d];
      var info = lsMap[p.file] || lsByName[deriveName(d)];
      var name = info ? info.Name : deriveName(d);
      var st = info ? parseStatus(info.Status) : { state: 'none', running: 0 };
      var total = 0;
      if (!info && containerMap && containerMap[name]) {
        st = { state: containerMap[name].running > 0 ? 'running' : 'stopped', running: containerMap[name].running };
        total = containerMap[name].total;
      }
      return {
        name: name, dir: d, file: p.file, base: p.base, mtime: p.mtime || 0,
        state: st.state, running: st.running, total: total,
        services: 0, imageBytes: 0, imageMissing: false,
        statusText: info ? String(info.Status || '') : ''
      };
    });

    list.sort(function (a, b) { return a.name.localeCompare(b.name); });
    return list;
  }

  /* ------------------------------------------------------------------
   * 项目元信息：服务数量 / 镜像体积
   * ------------------------------------------------------------------ */
  var metaCache = {};

  function normImage(img) {
    var v = String(img || '').trim();
    if (!v || v.indexOf('@') >= 0) return v;
    var last = v.split('/').pop();
    return last.indexOf(':') >= 0 ? v : v + ':latest';
  }

  var imageSizeCache = { at: 0, map: (function () {
    try {
      var raw = sessionStorage.getItem('dockerman.images.cache');
      return raw ? JSON.parse(raw) : null;
    } catch (e) { return null; }
  })() };

  async function loadImageSizes(force) {
    if (!force && imageSizeCache.map && Date.now() - imageSizeCache.at < 60000) {
      return imageSizeCache.map;
    }
    var map = {};
    try {
      var out = await execSafe(['docker', 'images', '--format', '{{.Repository}}:{{.Tag}}|{{.Size}}']);
      out.split('\n').forEach(function (line) {
        var i = line.lastIndexOf('|');
        if (i < 0) return;
        var k = line.slice(0, i).trim();
        var v = line.slice(i + 1).trim();
        if (!k || k.indexOf('<none>') >= 0) return;
        map[k] = toBytes(v);
      });
    } catch (e) { /* docker 未就绪 */ }
    imageSizeCache = { at: Date.now(), map: map };
    writeMetaCache();
    return map;
  }

  async function loadProjectMeta(p) {
    try {
      var out = await execSafe(composeBase(p).concat(['config', '--format', 'json']));
      var cfg = JSON.parse(out);
      var svcs = cfg && cfg.services ? Object.keys(cfg.services) : [];
      var images = [];
      svcs.forEach(function (k) {
        var im = cfg.services[k] && cfg.services[k].image;
        if (im) images.push(im);
      });
      return { services: svcs.length, images: images };
    } catch (e) { /* 老版本 compose 不支持 --format json */ }
    try {
      var out2 = await execSafe(composeBase(p).concat(['config', '--services']));
      var list = out2.split('\n').map(function (x) { return x.trim(); }).filter(Boolean);
      return { services: list.length, images: [] };
    } catch (e2) { return { services: 0, images: [] }; }
  }

  var META_CACHE_KEY = 'dockerman.meta.cache';

  function readMetaCache() {
    try {
      var raw = sessionStorage.getItem(META_CACHE_KEY);
      if (raw) metaCache = JSON.parse(raw) || {};
    } catch (e) { /* ignore */ }
  }

  function writeMetaCache() {
    try {
      sessionStorage.setItem(META_CACHE_KEY, JSON.stringify(metaCache));
      sessionStorage.setItem('dockerman.images.cache', JSON.stringify(imageSizeCache.map || {}));
    } catch (e) { /* ignore */ }
  }

  /* 用已缓存的元信息先把服务数 / 镜像体积填上，不等 docker */
  function applyMeta(p) {
    var c = metaCache[p.file] || { services: 0, images: [] };
    p.services = c.services || 0;
    var sizes = imageSizeCache.map || {};
    var seen = [], bytes = 0, missing = false;
    (c.images || []).forEach(function (im) {
      var k = normImage(im);
      if (!k || seen.indexOf(k) >= 0) return;
      seen.push(k);
      if (sizes[k] === undefined) missing = true;
      else bytes += sizes[k];
    });
    // 没有镜像信息时退化为容器镜像
    if (!seen.length && p.total) {
      p.imageBytes = 0;
      p.imageMissing = true;
    } else {
      p.imageBytes = bytes;
      p.imageMissing = missing && bytes === 0;
    }
  }

  function applyCachedMeta(list) {
    list.forEach(function (p) { if (metaCache[p.file]) applyMeta(p); });
  }

  async function enrichProjects(list) {
    if (!list.length) return list;

    var queue = list.filter(function (p) {
      var c = metaCache[p.file];
      return !c || (p.mtime > 0 && c.mtime !== p.mtime);
    });

    async function worker() {
      while (queue.length) {
        var p = queue.shift();
        if (!p) break;
        var m = await loadProjectMeta(p);
        metaCache[p.file] = { mtime: p.mtime || 0, services: m.services, images: m.images };
      }
    }
    // docker images 与逐个项目 compose config 同时跑
    await Promise.all([loadImageSizes(), worker(), worker(), worker(), worker()]);

    writeMetaCache();
    list.forEach(applyMeta);
    return list;
  }

  function parseLabels(labels) {
    var out = {};
    if (!labels) return out;
    if (typeof labels === 'object') return labels;
    String(labels).split(',').forEach(function (kv) {
      var i = kv.indexOf('=');
      if (i > 0) out[kv.slice(0, i).trim()] = kv.slice(i + 1).trim();
    });
    return out;
  }

  /* ------------------------------------------------------------------
   * 容器信息
   * ------------------------------------------------------------------ */
  function composeBase(p) {
    return ['docker', 'compose', '-p', p.name, '--project-directory', p.dir, '-f', p.file];
  }

  function normalizeComposePs(c) {
    return {
      name: c.Name || c.Names || '',
      service: c.Service || '',
      state: String(c.State || '').toLowerCase(),
      status: c.Status || '',
      health: c.Health || '',
      image: c.Image || '',
      ports: fmtPorts(c),
      id: c.ID || c.Id || ''
    };
  }

  function normalizeDockerPs(c) {
    var lab = parseLabels(c.Labels);
    return {
      name: c.Names || c.Name || '',
      service: lab['com.docker.compose.service'] || '',
      state: String(c.State || '').toLowerCase(),
      status: c.Status || '',
      health: '',
      image: c.Image || '',
      ports: fmtPorts(c),
      id: c.ID || ''
    };
  }

  function fmtPorts(c) {
    var list = [];
    if (Array.isArray(c.Publishers) && c.Publishers.length) {
      c.Publishers.forEach(function (p) {
        if (!p) return;
        list.push((p.PublishedPort || '') + '→' + (p.TargetPort || '') + '/' + (p.Protocol || 'tcp'));
      });
    } else if (c.Ports) {
      list = String(c.Ports).split(',').map(function (s) { return s.trim(); }).filter(Boolean).map(function (s) {
        return s.replace(/^0\.0\.0\.0:/, '').replace(/^\[::\]:/, '').replace(/^:::/, '').replace(/->/g, '→');
      });
    }
    list = list.filter(function (v, i) { return v && list.indexOf(v) === i; });
    return list.length ? list.join('  ') : '—';
  }

  async function loadContainers(p) {
    var arr = [];
    try {
      var out = await execSafe(composeBase(p).concat(['ps', '-a', '--format', 'json']));
      arr = parseJsonLoose(out).map(normalizeComposePs);
    } catch (e) {
      arr = [];
    }
    if (!arr.length) {
      try {
        var out2 = await execSafe(['docker', 'ps', '-a',
          '--filter', 'label=com.docker.compose.project=' + p.name,
          '--format', '{{json .}}']);
        arr = parseJsonLoose(out2).map(normalizeDockerPs);
      } catch (e2) { /* ignore */ }
    }
    arr = arr.filter(function (c) { return c.name; });

    var stats = {};
    try {
      var sOut = await execSafe(['docker', 'stats', '--no-stream', '--format', '{{json .}}']);
      parseJsonLoose(sOut).forEach(function (s) { if (s && s.Name) stats[s.Name] = s; });
    } catch (e) { stats = {}; }

    state.containers = arr;
    state.stats = stats;
  }

  /* ------------------------------------------------------------------
   * 渲染：项目列表
   * ------------------------------------------------------------------ */
  var STATE_TEXT = { running: '运行中', stopped: '已停止', none: '未创建', paused: '已暂停', unknown: '未知' };

  function renderProjects() {
    var grid = $('#projectGrid');
    var dir = (state.config.composeDir || '').trim();
    $('#topSub').textContent = dir ? dir : '尚未配置 Compose 目录';
    renderOverview();

    if (!state.projects.length) {
      grid.innerHTML = '';
      $('#emptyState').classList.remove('hidden');
      return;
    }
    $('#emptyState').classList.add('hidden');

    grid.innerHTML = state.projects.map(function (p) {
      var isRun = p.state === 'running';
      var tagCls = isRun ? 'ok' : (p.state === 'none' ? 'off' : 'warn');
      var cnt = isRun ? (p.running + ' 个容器运行中') : STATE_TEXT[p.state] || '未知';
      return '' +
        '<article class="dm-card" data-name="' + esc(p.name) + '" data-state="' + esc(p.state) + '">' +
        '  <div class="dm-card-head">' +
        '    <span class="dm-card-title" title="' + esc(p.name) + '">' + esc(p.name) + '</span>' +
        '    <span class="dm-tag ' + tagCls + '">' + esc(cnt) + '</span>' +
        '  </div>' +
        '  <div class="dm-card-meta" title="' + esc(p.dir) + '">' + icon('folder') + esc(p.dir) + '</div>' +
        '  <div class="dm-card-tags">' + cardTags(p) + '</div>' +
        '  <div class="dm-card-foot">' +
        '    <div class="dm-card-tags"><span class="dm-tag">' + esc(p.base) + '</span></div>' +
        '    <div class="dm-card-actions">' +
        actBtn('start', '启动', 'play', p.state === 'running') +
        actBtn('stop', '停止', 'stop', p.state !== 'running') +
        actBtn('restart', '重启', 'restart', false) +
        actBtn('upgrade', '升级', 'upgrade', false) +
        actBtn('logs', '日志', 'logs', false) +
        actBtn('edit', '编辑 Compose 文件', 'edit', false) +
        actBtn('delete', '删除', 'trash', false, true) +
        '    </div>' +
        '  </div>' +
        '</article>';
    }).join('');
  }

  function cardTags(p) {
    var out = '<span class="dm-tag">' + (p.services ? p.services + ' 个服务' : '服务 —') + '</span>';
    if (p.imageBytes) {
      out += '<span class="dm-tag">镜像 ' + fmtBytes(p.imageBytes) + '</span>';
    } else {
      out += '<span class="dm-tag' + (p.imageMissing ? ' warn' : '') + '">镜像未拉取</span>';
    }
    if (p.total) out += '<span class="dm-tag">' + p.total + ' 个容器</span>';
    return out;
  }

  function actBtn(act, title, ic, disabled, danger) {
    return '<button class="dm-icon-btn' + (danger ? ' danger' : '') + '" data-act="' + act + '" title="' + title +
      '"' + (disabled ? ' disabled style="opacity:.35;cursor:default"' : '') + '>' + icon(ic) + '</button>';
  }

  /* ------------------------------------------------------------------
   * Docker 运行概览（项目数 / 容器 / CPU / 内存 / 网络 / 磁盘）
   * ------------------------------------------------------------------ */
  function parseIO(str) {
    var parts = String(str || '').split('/');
    return [toBytes((parts[0] || '').trim()), toBytes((parts[1] || '').trim())];
  }

  var OV_CACHE_KEY = 'dockerman.overview.cache';

  function readOvCache() {
    try {
      var raw = sessionStorage.getItem(OV_CACHE_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (e) { return null; }
  }

  function writeOvCache(o) {
    try { sessionStorage.setItem(OV_CACHE_KEY, JSON.stringify(o)); } catch (e) { /* ignore */ }
  }

  /* opts.skipDisk=true 时先不跑最慢的 docker system df，用缓存值顶上，
     等首屏渲染完再后台补齐，避免磁盘统计拖住整个列表 */
  async function loadOverview(opts) {
    opts = opts || {};
    var prev = state.overview || readOvCache() || {};
    var o = {
      projects: state.projects.length, running: 0,
      containers: 0, containersRunning: 0, images: prev.images || 0,
      cpu: prev.cpu || 0, memUsed: prev.memUsed || 0, memTotal: prev.memTotal || 0,
      ncpu: prev.ncpu || 0, netRx: prev.netRx || 0, netTx: prev.netTx || 0,
      disk: prev.disk || 0,
      ok: false
    };

    // stats 与 info 同时发起，省掉串行等待
    var statsP = execSafe(['docker', 'stats', '--no-stream', '--format', '{{json .}}']).then(function (out) {
      var c = 0, m = 0, rx = 0, tx = 0;
      parseJsonLoose(out).forEach(function (st) {
        c += parseFloat(st.CPUPerc) || 0;
        m += parseMem(st.MemUsage).used;
        var net = parseIO(st.NetIO); rx += net[0]; tx += net[1];
      });
      o.cpu = c; o.memUsed = m; o.netRx = rx; o.netTx = tx;
      state.overview = o; writeOvCache(o);
      if (opts.onStage) opts.onStage();
    }).catch(function () { /* 无运行容器时可能报错 */ });

    // 阶段一：docker info 很快，先让容器数 / 核数 / 总内存出来
    var infoP = execSafe(['docker', 'info', '--format', '{{json .}}']).then(function (txt) {
      var info = JSON.parse(txt);
      o.ok = true;
      o.containers = info.Containers || 0;
      o.containersRunning = info.ContainersRunning || 0;
      o.images = info.Images || 0;
      o.ncpu = info.NCPU || 0;
      o.memTotal = info.MemTotal || 0;
    }).catch(function () { /* docker 未就绪 */ });

    await infoP;
    o.projects = state.projects.length;
    state.projects.forEach(function (p) { if (p.state === 'running') o.running++; });
    state.overview = o;
    writeOvCache(o);
    if (opts.onStage) opts.onStage();

    // 阶段二：stats（约 1 秒）与磁盘（可选）并行补齐
    var jobs = [statsP];

    if (!opts.skipDisk) {
      jobs.push(execSafe(['docker', 'system', 'df', '--format', '{{json .}}']).then(function (dfOut) {
        var disk = 0;
        parseJsonLoose(dfOut).forEach(function (r) { disk += toBytes(r.Size); });
        o.disk = disk;
      }).catch(function () { /* ignore */ }));
    }

    await Promise.all(jobs);

    state.overview = o;
    writeOvCache(o);
    if (window.__dmPerf && !window.__dmPerf.stats) {
      window.__dmPerf.stats = Math.round(performance.now());
      if (window.__dmPerf.sync) window.__dmPerf.sync();
    }
    return o;
  }

  function ovCell(k, valueHtml, sub, title) {
    return '<div class="dm-ov-cell"' + (title ? ' title="' + esc(title) + '"' : '') + '>' +
      '<div class="dm-ov-k">' + esc(k) + '</div>' +
      '<div class="dm-ov-v">' + valueHtml + '</div>' +
      '<div class="dm-ov-s">' + (sub || '&nbsp;') + '</div>' +
      '</div>';
  }

  function renderOverview() {
    var el = $('#overview');
    if (!el) return;
    var o = state.overview;
    if (o) {  // 项目数量永远以最新列表为准
      o.projects = state.projects.length;
      o.running = state.projects.filter(function (p) { return p.state === 'running'; }).length;
    }
    if (!o) {
      el.innerHTML = ovCell('项目', String(state.projects.length), '统计中…') +
        ovCell('容器', '—', '') + ovCell('CPU', '—', '') +
        ovCell('内存', '—', '') + ovCell('网络', '—', '') + ovCell('磁盘', '—', '');
      return;
    }

    el.innerHTML =
      ovCell('项目', String(o.projects), '运行 ' + o.running + ' 个', 'Compose 项目数量') +
      ovCell('容器', o.containersRunning + '<small>/ ' + o.containers + '</small>', '运行 / 总数', 'Docker 容器数量') +
      ovCell('CPU', o.cpu.toFixed(1) + '<small>%</small>', o.ncpu ? o.ncpu + ' 核 · 容器合计' : '容器合计', '所有运行中容器的 CPU 占用合计') +
      ovCell('内存', o.memTotal ? fmtBytes(o.memUsed) : '—',
        o.memTotal ? '/ ' + fmtBytes(o.memTotal) : '', '所有运行中容器的内存占用合计') +
      ovCell('网络', '↓ ' + fmtBytes(o.netRx), '↑ ' + fmtBytes(o.netTx), '所有容器的累计网络收发') +
      ovCell('磁盘', o.disk ? fmtBytes(o.disk) : '—', o.images + ' 个镜像', '镜像 + 容器 + 数据卷 + 构建缓存占用');

    var cells = el.querySelectorAll('.dm-ov-cell');
    if (cells[5]) {
      cells[5].classList.add('clickable');
      cells[5].setAttribute('title', '点击清理未使用资源');
      cells[5].addEventListener('click', openPrune);
    }
  }

  /* ------------------------------------------------------------------
   * 渲染：项目详情
   * ------------------------------------------------------------------ */
  function renderDetail() {
    var p = state.current;
    if (!p) return;

    $('#detailName').textContent = p.name;
    $('#detailPath').textContent = p.dir + ' / ' + p.base;

    $('#detailActions').innerHTML = '' +
      '<button class="dm-btn" data-dact="start">' + icon('play') + '<span>启动</span></button>' +
      '<button class="dm-btn" data-dact="stop">' + icon('stop') + '<span>停止</span></button>' +
      '<button class="dm-btn" data-dact="restart">' + icon('restart') + '<span>重启</span></button>' +
      '<button class="dm-btn dm-btn-primary" data-dact="upgrade">' + icon('upgrade') + '<span>升级</span></button>' +
      '<button class="dm-btn" data-dact="logs">' + icon('logs') + '<span>日志</span></button>' +
      '<button class="dm-btn" data-dact="edit">' + icon('edit') + '<span>编辑</span></button>' +
      '<button class="dm-btn dm-btn-danger" data-dact="delete">' + icon('trash') + '<span>删除</span></button>';

    var list = state.containers;
    var running = list.filter(function (c) { return c.state === 'running'; }).length;
    var unhealthy = list.filter(function (c) { return c.health && c.health !== 'healthy'; }).length;

    var cpuSum = 0, memSum = 0, memLimit = 0;
    list.forEach(function (c) {
      var s = state.stats[c.name];
      if (!s) return;
      cpuSum += parseFloat(s.CPUPerc) || 0;
      var mu = parseMem(s.MemUsage);
      if (mu.used) memSum += mu.used;
      if (mu.limit) memLimit += mu.limit;
    });

    $('#detailStats').innerHTML = '' +
      metric('服务数', p.services || '—', '') +
      metric('容器总数', list.length, '') +
      metric('运行中', running, '') +
      metric('异常', unhealthy, unhealthy ? 'warn' : '') +
      metric('镜像体积', p.imageBytes ? fmtBytes(p.imageBytes) : '未拉取', '') +
      metric('CPU 合计', cpuSum.toFixed(1) + '<small>%</small>', '') +
      metric('内存占用', memSum ? fmtBytes(memSum) + (memLimit ? '<small> / ' + fmtBytes(memLimit) + '</small>' : '') : '—', '');

    var body = $('#containerBody');
    if (!list.length) {
      body.innerHTML = '';
      $('#containerEmpty').classList.remove('hidden');
      return;
    }
    $('#containerEmpty').classList.add('hidden');

    body.innerHTML = list.map(function (c) {
      var s = state.stats[c.name] || {};
      var hp = c.health && c.health !== '' ?
        '<span class="dm-tag ' + (c.health === 'healthy' ? 'ok' : 'warn') + '">' + esc(c.health) + '</span>' : '';
      return '<tr>' +
        '<td><div class="dm-mono">' + esc(c.name) + '</div><div class="sub">' + esc(c.status || '') + '</div></td>' +
        '<td>' + esc(c.service || '—') + '</td>' +
        '<td><span class="dm-state"><i class="dm-dot ' + esc(c.state) + '"></i>' + esc(STATE_TEXT[c.state] || c.state || '—') + ' ' + hp + '</span></td>' +
        '<td><div class="dm-mono" title="' + esc(c.image) + '">' + esc(c.image || '—') + '</div></td>' +
        '<td><div class="dm-mono sub">' + esc(c.ports) + '</div></td>' +
        '<td class="num">' + esc(s.CPUPerc || '—') + '</td>' +
        '<td class="num">' + esc(s.MemUsage ? String(s.MemUsage).split(' / ')[0] : '—') + '</td>' +
        '<td class="act">' +
        '<button class="dm-icon-btn" data-cact="restart" data-cname="' + esc(c.name) + '" title="重启容器">' + icon('restart') + '</button>' +
        '<button class="dm-icon-btn" data-cact="stop" data-cname="' + esc(c.name) + '" title="停止容器"' +
        (c.state === 'running' ? '' : ' disabled style="opacity:.35;cursor:default"') + '>' + icon('stop') + '</button>' +
        '<button class="dm-icon-btn" data-cact="term" data-cname="' + esc(c.name) + '" title="进入容器终端">' + icon('cmd') + '</button>' +
        '<button class="dm-icon-btn" data-cact="logs" data-cname="' + esc(c.name) + '" title="容器日志">' + icon('logs') + '</button>' +
        '</td>' +
        '</tr>';
    }).join('');
  }

  function metric(k, v, cls) {
    return '<div class="dm-metric"><div class="k">' + esc(k) + '</div><div class="v ' + (cls || '') + '">' + v + '</div></div>';
  }

  function parseMem(str) {
    var out = { used: 0, limit: 0 };
    if (!str) return out;
    var parts = String(str).split('/').map(function (s) { return s.trim(); });
    if (parts[0]) out.used = toBytes(parts[0]);
    if (parts[1]) out.limit = toBytes(parts[1]);
    return out;
  }

  function toBytes(v) {
    var m = /([\d.]+)\s*([KMGT]?i?B)/i.exec(String(v));
    if (!m) return 0;
    var n = parseFloat(m[1]);
    var unit = m[2].toUpperCase();
    var mult = { B: 1, KB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12, KIB: 1024, MIB: 1048576, GIB: 1073741824, TIB: 1099511627776 };
    return n * (mult[unit] || 1);
  }

  function fmtBytes(b) {
    if (!b) return '0';
    if (b >= 1073741824) return (b / 1073741824).toFixed(2) + ' GiB';
    if (b >= 1048576) return (b / 1048576).toFixed(1) + ' MiB';
    if (b >= 1024) return (b / 1024).toFixed(0) + ' KiB';
    return b.toFixed(0) + ' B';
  }

  /* ------------------------------------------------------------------
   * 视图切换
   * ------------------------------------------------------------------ */
  function setView(v) {
    state.view = v;
    $('#viewProjects').classList.toggle('hidden', v !== 'projects');
    $('#viewDetail').classList.toggle('hidden', v !== 'detail');
    $('#viewSettings').classList.toggle('hidden', v !== 'settings');

    var active = v === 'settings' ? 'settings' : 'projects';
    document.querySelectorAll('#tabs .dm-tab').forEach(function (tab) {
      tab.classList.toggle('active', tab.getAttribute('data-view') === active);
    });

    if (v === 'settings') {
      renderSettings();
      checkEnv();
    }
    scheduleRefresh();
  }

  function scheduleRefresh() {
    clearInterval(state.timer);
    if (document.hidden) return;
    if (state.view === 'projects') state.timer = setInterval(function () { refreshProjects(true); }, 8000);
    else if (state.view === 'detail') state.timer = setInterval(function () { refreshDetail(true); }, 6000);
  }

  /* ------------------------------------------------------------------
   * 数据刷新
   * ------------------------------------------------------------------ */
  var PROJ_CACHE_KEY = 'dockerman.projects.cache';

  function readProjCache() {
    try {
      var raw = sessionStorage.getItem(PROJ_CACHE_KEY);
      var arr = raw ? JSON.parse(raw) : null;
      return Array.isArray(arr) ? arr : null;
    } catch (e) { return null; }
  }

  function writeProjCache(list) {
    try {
      sessionStorage.setItem(PROJ_CACHE_KEY, JSON.stringify(list.map(function (p) {
        return {
          name: p.name, dir: p.dir, file: p.file, base: p.base, mtime: p.mtime,
          state: p.state, running: p.running, total: p.total,
          services: p.services, imageBytes: p.imageBytes, imageMissing: p.imageMissing
        };
      })));
    } catch (e) { /* ignore */ }
  }

  async function refreshProjects(silent) {
    if (state.busy) return;
    state.busy = true;
    try {
      // 概览统计与项目列表并行；info 一到就先重绘一次，不等 stats
      var ovPromise = loadOverview({
        skipDisk: true,
        onStage: function () { if (state.view === 'projects') renderProjects(); }
      });
      state.projects = await listComposeProjects();
      applyCachedMeta(state.projects);
      if (state.view === 'projects') {
        renderProjects();   // 先出卡片，服务数/体积随后补
        if (perf && !perf.cards) { perf.cards = Math.round(performance.now()); perf.sync(); }
      }
      writeProjCache(state.projects);
      await Promise.all([enrichProjects(state.projects), ovPromise]);
      if (state.view === 'projects') renderProjects();
      if (perf) { perf.meta = Math.round(performance.now()); perf.sync(); }
      writeProjCache(state.projects);
      if (silent !== true) $('#topSub').textContent = (state.config.composeDir || '') + ' · 已刷新';
      // 后台补齐磁盘占用，不阻塞首屏；自动轮询最多每 60 秒跑一次 df
      var due = silent !== true || !state.lastDiskAt || Date.now() - state.lastDiskAt > 60000;
      if (!state.diskPending && due) {
        state.diskPending = true;
        state.lastDiskAt = Date.now();
        loadOverview().then(function () {
          state.diskPending = false;
          if (state.view === 'projects') renderOverview();
        }).catch(function () { state.diskPending = false; });
      }
    } catch (e) {
      if (!silent) toast('读取项目失败：' + (e.message || e), 'err');
    } finally {
      state.busy = false;
    }
  }

  async function refreshDetail(silent) {
    if (!state.current) return;
    try {
      await loadContainers(state.current);
      var all = await listComposeProjects();
      await enrichProjects(all);
      var fresh = all.filter(function (p) { return p.name === state.current.name; })[0];
      if (fresh) state.current = fresh;
      if (state.view === 'detail') renderDetail();
    } catch (e) {
      if (!silent) toast('读取容器失败：' + (e.message || e), 'err');
    }
  }

  async function reloadAll() {
    await loadConfig();
    await refreshProjects(true);
    if (state.view === 'detail' && state.current) await refreshDetail(true);
    renderProjects();
  }

  /* ------------------------------------------------------------------
   * 进度弹窗（流式输出）
   * ------------------------------------------------------------------ */
  function openProgressModal(title, opts) {
    opts = opts || {};
    var mask = document.createElement('div');
    mask.className = 'dm-mask';
    mask.innerHTML =
      '<div class="dm-modal">' +
      '  <div class="dm-modal-head"><h3>' + esc(title) + '</h3></div>' +
      '  <div class="dm-modal-body">' +
      '    <div class="dm-progress-holder hidden">' +
      '      <div class="dm-progress-meta"><span data-role="stage">准备中…</span><span data-role="pct"></span></div>' +
      '      <div class="dm-progress' + (opts.progress ? ' indet' : '') + '"><div class="dm-progress-fill"></div></div>' +
      '    </div>' +
      '    <pre class="dm-pre" style="max-height:42vh;min-height:110px"></pre>' +
      '  </div>' +
      '  <div class="dm-modal-foot"><button class="dm-btn dm-btn-primary" data-role="close" disabled>执行中…</button></div>' +
      '</div>';
    document.getElementById('modalRoot').appendChild(mask);

    var pre = $('.dm-pre', mask);
    var btn = $('[data-role="close"]', mask);
    var holder = $('.dm-progress-holder', mask);
    var bar = $('.dm-progress', mask);
    var fill = $('.dm-progress-fill', mask);
    var stageEl = $('[data-role="stage"]', mask);
    var pctEl = $('[data-role="pct"]', mask);

    var lines = [];
    var live = '';
    if (opts.progress) { holder.classList.remove('hidden'); stageEl.textContent = '准备中…'; }

    btn.addEventListener('click', function () { mask.remove(); });

    function render() {
      pre.textContent = lines.join('\n') + (live ? '\n' + live : '');
      pre.scrollTop = pre.scrollHeight;
    }

    // 接收子进程输出：\n 分行；\r 视为原地覆盖（进度条常用），取最后一段
    function append(text) {
      text = stripAnsi(text).replace(/\u0008/g, '');
      var parts = (live + text).split('\n');
      live = parts.pop();
      var added = false;
      parts.forEach(function (l) {
        var seg = l.split('\r');
        var line = seg[seg.length - 1].replace(/\s+$/, '');
        if (!line && !lines.length) return;
        lines.push(line);
        added = true;
        if (opts.onLine && line) { try { opts.onLine(line); } catch (e) { /* ignore */ } }
      });
      var cur = live.split('\r').pop();
      if (cur !== live) { live = cur; added = true; }
      if (lines.length > 2000) lines = lines.slice(-1500);
      if (added || text.indexOf('\r') >= 0) render();
    }

    function setProgress(pct, stage) {
      holder.classList.remove('hidden');
      if (pct == null) {
        bar.classList.add('indet');
        fill.style.width = '';
        pctEl.textContent = '';
      } else {
        bar.classList.remove('indet');
        var v = Math.max(0, Math.min(100, pct));
        fill.style.width = v.toFixed(1) + '%';
        pctEl.textContent = Math.round(v) + '%';
      }
      if (stage != null) stageEl.textContent = stage;
    }

    function done(ok) {
      if (live) { lines.push(live); live = ''; }
      append(ok ? '\n✓ 完成\n' : '\n✗ 失败\n');
      btn.disabled = false;
      btn.textContent = '关闭';
      btn.className = 'dm-btn ' + (ok ? 'dm-btn-primary' : 'dm-btn-danger');
    }
    return { append: append, done: done, setProgress: setProgress, close: function () { mask.remove(); } };
  }

  /* ------------------------------------------------------------------
   * 镜像拉取进度：解析分层下载/解压的字节数，换算百分比
   * ------------------------------------------------------------------ */
  var PULL_UNITS = { B: 1, KB: 1e3, KIB: 1024, MB: 1e6, MIB: 1048576, GB: 1e9, GIB: 1073741824 };
  var PULL_BYTES_RE = /([\d.]+)\s*(B|kB|KB|KiB|MB|MiB|GB|GiB)\s*\/\s*([\d.]+)\s*(B|kB|KB|KiB|MB|MiB|GB|GiB)/;
  var PULL_LINE_RE = /^\s*([0-9a-zA-Z]{6,})\s+(Downloading|Extracting|Verifying Checksum|Waiting|Pulling|Download complete|Pull complete|Already exists)/;

  function pullBytes(n, u) {
    return parseFloat(n) * (PULL_UNITS[String(u).toUpperCase()] || 1);
  }

  function makePullTracker() {
    var layers = {};
    var t = { phase: '' };
    t.feed = function (line) {
      var m = line.match(PULL_LINE_RE);
      if (!m) return;
      var id = m[1], phase = m[2];
      var L = layers[id] || (layers[id] = { done: 0, total: 0 });
      var bm = line.match(PULL_BYTES_RE);
      if (bm) {
        L.done = Math.max(L.done, pullBytes(bm[1], bm[2]));
        L.total = Math.max(L.total, pullBytes(bm[3], bm[4]));
      } else if (phase === 'Pull complete' || phase === 'Already exists') {
        L.done = L.total;
      }
      t.phase = phase === 'Pull complete' ? '镜像已就绪' : (phase === 'Extracting' ? '解压镜像层' : (phase === 'Downloading' ? '下载镜像层' : phase));
    };
    // 老版本 Compose 没有字节进度，退化为按「已拉取服务数」估算
    t.gotService = function (line) {
      var m = line.match(/^[\s\u2714\u2713]*(\S+)\s+(Pulled|Skipped|Already exists|Downloaded)\s*$/i);
      if (!m) return false;
      t.services = t.services || {};
      t.services[m[1]] = true;
      return true;
    };
    t.stats = function () {
      var done = 0, total = 0;
      Object.keys(layers).forEach(function (k) {
        var L = layers[k];
        done += L.done;
        total += L.total || L.done;
      });
      return { done: done, total: total, services: Object.keys(t.services || {}).length };
    };
    return t;
  }

  // --progress 是 docker compose 的全局选项，必须放在子命令之前
  function composePullArgv(p) {
    return ['docker', 'compose', '--progress', 'plain'].concat(composeBase(p).slice(2)).concat(['pull']);
  }

  // --progress 是较新的 Docker Compose 选项，老版本会直接报 unknown flag，先探测一次
  var pullProgressSupport = null;
  async function supportsPullProgress() {
    if (pullProgressSupport !== null) return pullProgressSupport;
    try {
      var help = await execSafe(['docker', 'compose', '--help']);
      pullProgressSupport = /--progress/.test(help);
    } catch (e) {
      pullProgressSupport = false;
    }
    return pullProgressSupport;
  }

  // 返回 { err: 失败原因（成功为空）, out: 本次命令的输出尾部 }
  function spawnTo(m, argv) {
    return new Promise(function (resolve) {
      var proc;
      var out = '';
      try { proc = cockpit.spawn(argv, { superuser: 'try', err: 'out' }); }
      catch (e) { resolve({ err: String(e), out: '' }); return; }
      proc.stream(function (d) {
        out = (out + stripAnsi(d)).slice(-8000);
        m.append(d);
      });
      proc.then(function () { resolve({ err: '', out: out }); })
        .catch(function (err) {
          if (isPermError(err)) showAdminBanner(true);
          var msg = (err && err.message) || '';
          resolve({ err: msg || '命令执行失败（exit ' + (err && err.exit_status) + '）', out: out });
        });
    });
  }

  // jobs: [{ p: 项目对象, up: 是否拉取后应用配置 }]
  function runPullJobs(title, jobs) {
    return new Promise(function (resolve) {
      if (!hasCockpit()) { toast('需要在 Cockpit 中执行', 'err'); resolve(false); return; }
      var total = jobs.length;
      var idx = 0;
      var tracker = null;
      var m = openProgressModal(title, {
        progress: true,
        onLine: function (line) {
          if (!tracker) return;
          tracker.feed(line);
          tracker.gotService(line);
          var s = tracker.stats();
          var span = 100 / total;
          var base = idx * span;
          var pct = null, extra = '';
          if (s.total) {
            pct = Math.min(99, s.done / s.total * 100);
            extra = ' · ' + fmtBytes(s.done) + ' / ' + fmtBytes(s.total);
          } else if (tracker.svcTotal) {
            pct = Math.min(99, s.services / tracker.svcTotal * 100);
            extra = ' · 已完成 ' + s.services + ' / ' + tracker.svcTotal + ' 个服务';
          }
          var tag = total > 1 ? '（' + (idx + 1) + '/' + total + ' · ' + jobs[idx].p.name + '）' : '';
          m.setProgress(pct == null ? null : base + span * pct / 100,
            (tracker.phase || '拉取镜像') + extra + tag);
        }
      });

      (async function loop() {
        for (idx = 0; idx < total; idx++) {
          var job = jobs[idx];
          var p = job.p;
          tracker = makePullTracker();
          m.append('\n▶ ' + p.name + '：拉取镜像\n');
          var useProgress = await supportsPullProgress();
          var argv = useProgress ? composePullArgv(p) : composeBase(p).concat(['pull']);
          tracker.svcTotal = useProgress ? 0 : (p.services || 0);
          if (!useProgress && idx === 0) {
            m.append('提示：当前 Compose 版本不支持 --progress，进度条按镜像层完成数估算\n');
          }
          m.append('$ ' + argv.join(' ') + '\n');
          var r = await spawnTo(m, argv);
          // 服务端输出里出现 unknown flag 时（err.message 往往只有 exit 1）也自动降级重试
          if (r.err && /unknown flag|flag provided but not defined|invalid argument/i.test(r.out + ' ' + r.err)) {
            var argv2 = composeBase(p).concat(['pull']);
            pullProgressSupport = false;
            m.append('当前 Compose 不支持 --progress，已自动改用普通拉取\n$ ' + argv2.join(' ') + '\n');
            r = await spawnTo(m, argv2);
          }
          if (r.err) {
            m.append('拉取失败：' + r.err + '\n');
            m.done(false);
            resolve(false);
            return;
          }
          m.setProgress(((idx + 1) / total) * 100, '镜像已就绪' + (total > 1 ? '（' + (idx + 1) + '/' + total + '）' : ''));
          if (job.up) {
            m.setProgress(((idx + 1) / total) * 100, '正在应用配置（up -d）…' + (total > 1 ? '（' + (idx + 1) + '/' + total + '）' : ''));
            m.append('▶ ' + p.name + '：应用配置（up -d）\n');
            var upArgv = composeBase(p).concat(['up', '-d', '--remove-orphans']);
            m.append('$ ' + upArgv.join(' ') + '\n');
            var r2 = await spawnTo(m, upArgv);
            if (r2.err) {
              m.append('应用配置失败：' + r2.err + '\n');
              m.done(false);
              resolve(false);
              return;
            }
          }
        }
        m.setProgress(100, '全部完成');
        m.done(true);
        resolve(true);
      })();
    });
  }

  function runSeq(title, cmds) {
    return new Promise(function (resolve) {
      if (!hasCockpit()) { toast('需要在 Cockpit 中执行', 'err'); resolve(false); return; }
      var m = openProgressModal(title);
      var i = 0;
      (function next() {
        if (i >= cmds.length) { m.done(true); resolve(true); return; }
        var argv = cmds[i++];
        m.append('$ ' + argv.join(' ') + '\n');
        var proc;
        try { proc = cockpit.spawn(argv, { superuser: 'try', err: 'out' }); }
        catch (e) { m.append('启动失败：' + e + '\n'); m.done(false); resolve(false); return; }
        proc.stream(function (d) { m.append(d); });
        proc.then(function () { next(); })
          .catch(function (err) {
            var msg = (err && err.message) || '';
            if (msg && !stripAnsi(msg).trim().match(/^$/)) m.append(msg + '\n');
            if (isPermError(err)) showAdminBanner(true);
            m.done(false);
            resolve(false);
          });
      })();
    });
  }

  /* ------------------------------------------------------------------
   * 项目操作
   * ------------------------------------------------------------------ */
  var ACT_LABEL = { start: '启动', stop: '停止', restart: '重启', upgrade: '升级', delete: '删除', logs: '日志' };

  async function projectAction(p, act) {
    if (act === 'logs') { openLogs('项目日志 · ' + p.name, p.dir, composeBase(p).concat(['logs', '--tail', '300', '--follow'])); return; }
    if (act === 'edit') { openEditor(p); return; }
    if (act === 'delete') { confirmDelete(p); return; }

    if (act === 'upgrade') {
      var okp = await runPullJobs('升级 · ' + p.name, [{ p: p, up: true }]);
      toast(okp ? '已升级：' + p.name : '升级失败，请查看输出', okp ? 'ok' : 'err');
      await refreshProjects(true);
      if (state.view === 'detail' && state.current && state.current.name === p.name) await refreshDetail(true);
      return;
    }

    var base = composeBase(p);
    var cmds = [];
    if (act === 'start') cmds = [base.concat(['up', '-d', '--remove-orphans'])];
    else if (act === 'stop') cmds = [base.concat(['stop'])];
    else if (act === 'restart') cmds = [base.concat(['restart'])];
    if (!cmds.length) return;

    var ok = await runSeq(ACT_LABEL[act] + ' · ' + p.name, cmds);
    if (ok) toast('已' + ACT_LABEL[act] + '：' + p.name, 'ok');
    await refreshProjects(true);
    if (state.view === 'detail' && state.current && state.current.name === p.name) await refreshDetail(true);
  }

  /* ------------------------------------------------------------------
   * 编辑 Compose 文件
   * ------------------------------------------------------------------ */
  function openEditor(p) {
    var mask = document.createElement('div');
    mask.className = 'dm-mask';
    mask.innerHTML =
      '<div class="dm-modal dm-modal-wide">' +
      '  <div class="dm-modal-head"><h3>编辑 Compose 文件 · ' + esc(p.name) + '</h3>' +
      '    <button class="dm-icon-btn" data-role="x" title="关闭">' + icon('x') + '</button></div>' +
      '  <div class="dm-modal-body">' +
      '    <div class="dm-hint dm-editor-path">' + icon('folder') + '<code>' + esc(p.file) + '</code></div>' +
      '    <textarea class="dm-editor" data-role="ta" spellcheck="false" placeholder="加载中…"></textarea>' +
      '    <p class="dm-hint dm-editor-msg" data-role="msg"></p>' +
      '  </div>' +
      '  <div class="dm-modal-foot">' +
      '    <button class="dm-btn" data-role="cancel">取消</button>' +
      '    <button class="dm-btn" data-role="save" disabled>仅保存</button>' +
      '    <button class="dm-btn dm-btn-primary" data-role="apply" disabled>保存并应用</button>' +
      '  </div>' +
      '</div>';
    document.getElementById('modalRoot').appendChild(mask);

    var ta = $('[data-role="ta"]', mask);
    var msg = $('[data-role="msg"]', mask);
    var btnSave = $('[data-role="save"]', mask);
    var btnApply = $('[data-role="apply"]', mask);
    var origin = '';
    var busy = false;

    function close() { mask.remove(); }
    function say(t, cls) { msg.textContent = t; msg.className = 'dm-hint dm-editor-msg ' + (cls || ''); }

    $('[data-role="x"]', mask).addEventListener('click', close);
    $('[data-role="cancel"]', mask).addEventListener('click', close);

    readFile(p.file).then(function (txt) {
      origin = txt;
      ta.value = txt;
      ta.placeholder = '';
      btnSave.disabled = false;
      btnApply.disabled = false;
      if (!txt.trim()) say('文件内容为空，写入后将覆盖为空文件。', 'warn');
    }).catch(function (err) {
      say('读取失败：' + ((err && err.message) || err), 'err');
    });

    async function save(apply) {
      if (busy) return;
      var text = ta.value;
      if (!text.trim()) { say('内容为空，已阻止保存。', 'err'); return; }
      if (apply && text === origin) { close(); toast('内容未修改', 'err'); return; }
      busy = true;
      btnSave.disabled = btnApply.disabled = true;
      say('正在写入…');
      try {
        await writeFile(p.file, text);
      } catch (err) {
        say('保存失败：' + ((err && err.message) || err), 'err');
        busy = false; btnSave.disabled = btnApply.disabled = false;
        return;
      }
      origin = text;
      if (!apply) {
        close();
        toast('已保存：' + p.file, 'ok');
        return;
      }
      close();
      var ok = await runSeq('应用配置 · ' + p.name, [composeBase(p).concat(['up', '-d', '--remove-orphans'])]);
      toast(ok ? '配置已保存并应用' : '配置已保存，但应用时出错，请查看输出', ok ? 'ok' : 'err');
      await refreshProjects(true);
      if (state.view === 'detail' && state.current && state.current.name === p.name) await refreshDetail(true);
    }

    btnSave.addEventListener('click', function () { save(false); });
    btnApply.addEventListener('click', function () { save(true); });
    ta.addEventListener('keydown', function (ev) {
      if (ev.key === 'Tab') {
        ev.preventDefault();
        var st = ta.selectionStart, en = ta.selectionEnd;
        ta.value = ta.value.slice(0, st) + '  ' + ta.value.slice(en);
        ta.selectionStart = ta.selectionEnd = st + 2;
      }
    });
  }

  function upgradeAll() {
    if (!state.projects.length) { toast('没有可更新的项目', 'err'); return; }
    var list = state.projects.slice();
    var mask = document.createElement('div');
    mask.className = 'dm-mask';
    mask.innerHTML =
      '<div class="dm-modal">' +
      '  <div class="dm-modal-head"><h3>更新全部项目</h3>' +
      '    <button class="dm-icon-btn" data-role="x" title="关闭">' + icon('x') + '</button></div>' +
      '  <div class="dm-modal-body">' +
      '    <p class="dm-hint">将依次对以下 ' + list.length + ' 个项目执行 ' +
      '      <code>docker compose pull</code> 与 <code>up -d --remove-orphans</code>，' +
      '      期间容器可能会短暂重启。</p>' +
      '    <div class="dm-plist">' + list.map(function (p) {
        return '<span class="dm-tag">' + esc(p.name) + '</span>';
      }).join('') + '</div>' +
      '  </div>' +
      '  <div class="dm-modal-foot">' +
      '    <button class="dm-btn" data-role="cancel">取消</button>' +
      '    <button class="dm-btn dm-btn-primary" data-role="ok">开始更新</button>' +
      '  </div>' +
      '</div>';
    document.getElementById('modalRoot').appendChild(mask);
    function close() { mask.remove(); }
    $('[data-role="x"]', mask).addEventListener('click', close);
    $('[data-role="cancel"]', mask).addEventListener('click', close);
    $('[data-role="ok"]', mask).addEventListener('click', async function () {
      close();
      var ok = await runPullJobs('更新全部项目（' + list.length + ' 个）',
        list.map(function (p) { return { p: p, up: true }; }));
      toast(ok ? '全部项目已更新' : '更新过程中出现错误，请查看输出', ok ? 'ok' : 'err');
      await refreshProjects(true);
      renderProjects();
      if (state.view === 'detail') await refreshDetail(true);
    });
  }

  /* ------------------------------------------------------------------
   * 清理未使用资源（逐项列出、按项勾选）
   * ------------------------------------------------------------------ */
  var PRUNE_TYPES = [
    { key: 'images', name: '未使用的镜像', empty: '没有被任何容器使用的镜像',
      cmd: ['docker', 'rmi', '-f'] },
    { key: 'containers', name: '已停止的容器', empty: '已退出 / 已创建的容器',
      cmd: ['docker', 'rm', '-f'] },
    { key: 'volumes', name: '未使用的数据卷', empty: '没有容器挂载的数据卷',
      cmd: ['docker', 'volume', 'rm'] },
    { key: 'networks', name: '未使用的网络', empty: '没有被任何容器使用的自定义网络',
      cmd: ['docker', 'network', 'rm'] }
  ];

  function splitList(v) {
    return String(v || '').split(',').map(function (x) { return x.trim(); }).filter(Boolean);
  }

  async function loadPruneItems() {
    var out = { images: [], containers: [], volumes: [], networks: [] };
    var ps = [];
    try {
      ps = parseJsonLoose(await execSafe(['docker', 'ps', '-a', '--format', '{{json .}}']));
    } catch (e) { ps = []; }

    var usedImg = {}, usedVol = {}, usedNet = {};
    ps.forEach(function (c) {
      splitList(c.Image).concat(splitList(c.ImageID)).forEach(function (n) { usedImg[n] = 1; });
      splitList(c.Mounts).forEach(function (n) { usedVol[n] = 1; });
      splitList(c.Networks).forEach(function (n) { usedNet[n] = 1; });
      if (c.State && c.State !== 'running' && c.State !== 'restarting' && c.State !== 'paused') {
        out.containers.push({
          id: c.Names || c.ID, name: c.Names || c.ID,
          meta: (c.Status || '') + (c.Image ? ' · ' + c.Image : ''), size: ''
        });
      }
    });

    try {
      parseJsonLoose(await execSafe(['docker', 'images', '--format', '{{json .}}'])).forEach(function (i) {
        var repo = i.Repository || '', tag = i.Tag || 'none';
        var full = repo + ':' + tag;
        if (usedImg[full] || usedImg[repo] || usedImg[i.ID] || usedImg[String(i.ID || '').slice(0, 12)]) return;
        out.images.push({
          id: i.ID, name: repo === '<none>' ? '<none>:' + tag : full,
          meta: [i.CreatedSince, i.Size].filter(Boolean).join(' · '),
          size: i.Size || ''
        });
      });
    } catch (e) { /* ignore */ }

    try {
      parseJsonLoose(await execSafe(['docker', 'volume', 'ls', '--format', '{{json .}}'])).forEach(function (v) {
        if (!v.Name || usedVol[v.Name]) return;
        out.volumes.push({ id: v.Name, name: v.Name, meta: v.Driver || 'local', size: '' });
      });
    } catch (e) { /* ignore */ }

    try {
      parseJsonLoose(await execSafe(['docker', 'network', 'ls', '--format', '{{json .}}'])).forEach(function (n) {
        var nm = n.Name || '';
        if (!nm || nm === 'bridge' || nm === 'host' || nm === 'none' || usedNet[nm]) return;
        out.networks.push({ id: nm, name: nm, meta: n.Driver || 'bridge', size: '' });
      });
    } catch (e) { /* ignore */ }

    return out;
  }

  async function openPrune() {
    if (!hasCockpit()) { toast('需要在 Cockpit 中执行', 'err'); return; }

    var mask = document.createElement('div');
    mask.className = 'dm-mask';
    mask.innerHTML =
      '<div class="dm-modal dm-modal-wide">' +
      '  <div class="dm-modal-head"><h3>清理未使用资源</h3>' +
      '    <button class="dm-icon-btn" data-role="x" title="关闭">' + icon('x') + '</button></div>' +
      '  <div class="dm-modal-body">' +
      '    <div class="dm-warn-box">' + icon('alert') +
      '      <span>下列资源当前没有被任何容器使用，勾选后执行删除，操作不可撤销。</span></div>' +
      '    <div class="dm-prune-bar">' +
      '      <label class="dm-check dm-check-inline"><input type="checkbox" data-role="all" checked><span>全选</span></label>' +
      '      <span class="dm-prune-cnt" data-role="sum">统计中…</span>' +
      '    </div>' +
      '    <div class="dm-prune-list" data-role="list"><div class="dm-prune-loading">正在统计…</div></div>' +
      '  </div>' +
      '  <div class="dm-modal-foot">' +
      '    <button class="dm-btn" data-role="cancel">取消</button>' +
      '    <button class="dm-btn dm-btn-danger" data-role="ok" disabled>清理选中项</button>' +
      '  </div>' +
      '</div>';
    document.getElementById('modalRoot').appendChild(mask);

    function close() { mask.remove(); }
    $('[data-role="x"]', mask).addEventListener('click', close);
    $('[data-role="cancel"]', mask).addEventListener('click', close);

    var data = await loadPruneItems();
    if (!document.body.contains(mask)) return;

    var listEl = $('[data-role="list"]', mask);
    var totalCount = 0;
    var html = PRUNE_TYPES.map(function (t) {
      var items = data[t.key] || [];
      totalCount += items.length;
      var head = '<label class="dm-prune-head">' +
        '<input type="checkbox" data-group="' + t.key + '"' + (items.length ? ' checked' : ' disabled') + '>' +
        '<strong>' + esc(t.name) + '</strong>' +
        '<span class="dm-prune-cnt">' + (items.length ? items.length + ' 项' : '无') + '</span>' +
        '</label>';
      var body;
      if (!items.length) {
        body = '<div class="dm-prune-empty">' + esc(t.empty) + ' —— 暂无</div>';
      } else {
        body = '<div class="dm-prune-items">' + items.map(function (it) {
          return '<label class="dm-prune-item">' +
            '<input type="checkbox" data-type="' + t.key + '" value="' + esc(it.id) + '" checked>' +
            '<span class="dm-prune-nm">' + esc(it.name) + '</span>' +
            '<span class="dm-prune-mt">' + esc(it.meta || '') + '</span>' +
            '</label>';
        }).join('') + '</div>';
      }
      return '<div class="dm-prune-group">' + head + body + '</div>';
    }).join('');
    listEl.innerHTML = html;

    var okBtn = $('[data-role="ok"]', mask);
    var sumEl = $('[data-role="sum"]', mask);
    var allCb = $('[data-role="all"]', mask);

    function selected() {
      return Array.prototype.slice.call(mask.querySelectorAll('[data-type]:checked'));
    }
    function syncUI() {
      var sel = selected();
      okBtn.disabled = !sel.length;
      var size = 0;
      sel.forEach(function (cb) {
        if (cb.getAttribute('data-type') !== 'images') return;
        var row = data.images.filter(function (x) { return x.id === cb.value; })[0];
        if (row) size += toBytes(row.size);
      });
      sumEl.textContent = sel.length
        ? '已选 ' + sel.length + ' 项' + (size ? '，镜像约 ' + fmtBytes(size) : '')
        : '未选择任何项';
      PRUNE_TYPES.forEach(function (t) {
        var g = mask.querySelector('[data-group="' + t.key + '"]');
        if (!g || g.disabled) return;
        var all = mask.querySelectorAll('[data-type="' + t.key + '"]');
        var on = mask.querySelectorAll('[data-type="' + t.key + '"]:checked');
        g.checked = all.length && all.length === on.length;
        g.indeterminate = on.length > 0 && on.length < all.length;
      });
      var every = mask.querySelectorAll('[data-type]');
      var everyOn = mask.querySelectorAll('[data-type]:checked');
      allCb.checked = every.length && every.length === everyOn.length;
      allCb.indeterminate = everyOn.length > 0 && everyOn.length < every.length;
    }

    mask.addEventListener('change', function (e) {
      var el = e.target;
      if (el.getAttribute('data-group')) {
        var k = el.getAttribute('data-group');
        mask.querySelectorAll('[data-type="' + k + '"]').forEach(function (cb) { cb.checked = el.checked; });
      } else if (el === allCb) {
        mask.querySelectorAll('[data-type]').forEach(function (cb) { cb.checked = allCb.checked; });
      }
      syncUI();
    });
    syncUI();

    okBtn.addEventListener('click', async function () {
      var byType = {};
      selected().forEach(function (cb) {
        var t = cb.getAttribute('data-type');
        (byType[t] = byType[t] || []).push(cb.value);
      });
      var cmds = [];
      PRUNE_TYPES.forEach(function (t) {
        if (byType[t.key] && byType[t.key].length) cmds.push(t.cmd.concat(byType[t.key]));
      });
      if (!cmds.length) return;
      close();
      var ok = await runSeq('清理未使用资源', cmds);
      if (ok) toast('清理完成', 'ok');
      await Promise.all([refreshProjects(true), loadOverview()]);
      if (state.view === 'projects') renderProjects();
      if (state.view === 'detail' && state.current) await refreshDetail(true);
    });
  }

  function confirmDelete(p) {
    var mask = document.createElement('div');
    mask.className = 'dm-mask';
    mask.innerHTML =
      '<div class="dm-modal">' +
      '  <div class="dm-modal-head"><h3>删除项目 · ' + esc(p.name) + '</h3>' +
      '    <button class="dm-icon-btn" data-role="x" title="关闭">' + icon('x') + '</button></div>' +
      '  <div class="dm-modal-body">' +
      '    <div class="dm-warn-box">' + icon('alert') +
      '      <span>将执行 <code>docker compose down</code> 停止并移除该项目的所有容器与网络，此操作不可撤销。</span></div>' +
      '    <label class="dm-check"><input type="checkbox" data-opt="volumes"><span>同时删除数据卷（<code>--volumes</code>），容器内数据会一并丢失</span></label>' +
      '    <label class="dm-check"><input type="checkbox" data-opt="images"><span>同时删除项目使用的镜像（<code>--rmi all</code>）</span></label>' +
      '    <label class="dm-check"><input type="checkbox" data-opt="dir" checked><span>删除项目目录 <code>' + esc(p.dir) + '</code></span></label>' +
      '  </div>' +
      '  <div class="dm-modal-foot">' +
      '    <button class="dm-btn" data-role="cancel">取消</button>' +
      '    <button class="dm-btn dm-btn-danger" data-role="ok">确认删除</button>' +
      '  </div>' +
      '</div>';
    document.getElementById('modalRoot').appendChild(mask);
    function close() { mask.remove(); }
    $('[data-role="x"]', mask).addEventListener('click', close);
    $('[data-role="cancel"]', mask).addEventListener('click', close);
    $('[data-role="ok"]', mask).addEventListener('click', async function () {
      var opt = {};
      mask.querySelectorAll('[data-opt]').forEach(function (cb) { opt[cb.getAttribute('data-opt')] = cb.checked; });
      close();
      var down = composeBase(p).concat(['down', '--remove-orphans']);
      if (opt.volumes) down.push('--volumes');
      if (opt.images) down.push('--rmi', 'all');
      var cmds = [down];
      if (opt.dir) cmds.push(['rm', '-rf', p.dir]);
      var ok = await runSeq('删除 · ' + p.name, cmds);
      if (ok) {
        toast('已删除：' + p.name, 'ok');
        state.current = null;
        setView('projects');
        await refreshProjects(true);
        renderProjects();
      }
    });
  }

  /* ------------------------------------------------------------------
   * 日志抽屉
   * ------------------------------------------------------------------ */
  function openLogs(title, sub, argv) {
    if (!hasCockpit()) { toast('需要在 Cockpit 中执行', 'err'); return; }
    if (!window.Terminal) {
      toast('终端组件未加载，请按 Ctrl+Shift+R 强制刷新页面后重试', 'err');
      return;
    }
    closeLogs();
    var drawer = $('#logDrawer');
    $('#logTitle').textContent = title;
    $('#logSub').textContent = sub || '';
    $('#logBody').textContent = '';
    drawer.classList.remove('hidden');
    drawer.setAttribute('aria-hidden', 'false');

    var proc;
    try { proc = cockpit.spawn(argv, { superuser: 'try', err: 'out' }); }
    catch (e) { $('#logBody').textContent = '无法启动日志：' + e; return; }

    state.logs.proc = proc;
    var body = $('#logBody');
    proc.stream(function (d) {
      var txt = stripAnsi(d);
      var stick = body.scrollTop + body.clientHeight >= body.scrollHeight - 30;
      body.textContent += txt;
      if (state.logs.follow && (stick || $('#logFollow').checked)) body.scrollTop = body.scrollHeight;
    });
    proc.then(function () { body.textContent += '\n[日志流已结束]\n'; })
      .catch(function (err) {
        var m = (err && err.message) || '日志流异常';
        body.textContent += '\n[' + m + ']\n';
        if (isPermError(err)) showAdminBanner(true);
      });
  }

  function closeLogs() {
    if (state.logs.proc) {
      try { state.logs.proc.close('terminate'); } catch (e) { /* ignore */ }
      state.logs.proc = null;
    }
    var drawer = $('#logDrawer');
    drawer.classList.add('hidden');
    drawer.setAttribute('aria-hidden', 'true');
  }

  /* ------------------------------------------------------------------
   * 容器终端（xterm.js + pty 直连 docker exec）
   * ------------------------------------------------------------------ */
  var termState = { proc: null, term: null };

  /* xterm.js 约 290 KB，只在第一次打开终端时才加载，避免拖慢首屏 */
  var xtermLoading = null;
  function loadXterm() {
    if (window.Terminal && window.FitAddon) return Promise.resolve();
    if (xtermLoading) return xtermLoading;
    xtermLoading = new Promise(function (resolve, reject) {
      if (!document.querySelector('link[data-xterm]')) {
        var css = document.createElement('link');
        css.rel = 'stylesheet';
        css.href = 'vendor/xterm.css?v=195';
        css.setAttribute('data-xterm', '1');
        document.head.appendChild(css);
      }
      function js(src, ok, fail) {
        var el = document.createElement('script');
        el.src = src;
        el.onload = ok;
        el.onerror = function () { fail(new Error(src.split('/').pop() + ' 加载失败')); };
        document.head.appendChild(el);
      }
      js('vendor/xterm.js?v=195', function () {
        js('vendor/addon-fit.js?v=195', resolve, reject);
      }, reject);
    });
    xtermLoading.catch(function () { xtermLoading = null; });
    return xtermLoading;
  }

  function isTermOpen() {
    return !$('#termMask').classList.contains('hidden');
  }

  function termResize() {
    if (!termState.term || !termState.fit) return;
    try { termState.fit.fit(); } catch (e) { /* ignore */ }
    var proc = termState.proc;
    if (!proc || typeof proc.control !== 'function') return;
    try {
      proc.control({ command: 'resize', rows: termState.term.rows, cols: termState.term.cols });
    } catch (e) { /* 老版本 Cockpit 不支持 pty 尺寸，忽略 */ }
  }

  function ensureTerm() {
    if (termState.term) return termState.term;
    var FitCls = (window.FitAddon && (window.FitAddon.FitAddon || window.FitAddon)) || null;
    var t = new window.Terminal({
      fontFamily: '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
      fontSize: 12.5,
      lineHeight: 1.25,
      cursorBlink: true,
      scrollback: 2000,
      theme: {
        background: '#0d1117',
        foreground: '#c9d1d9',
        cursor: '#58a6ff',
        selectionBackground: 'rgba(88, 166, 255, .3)',
        black: '#484f58', red: '#ff7b72', green: '#3fb950', yellow: '#d29922',
        blue: '#58a6ff', magenta: '#bc8cff', cyan: '#39c5cf', white: '#b1bac4',
        brightBlack: '#6e7681', brightRed: '#ffa198', brightGreen: '#56d364',
        brightYellow: '#e3b341', brightBlue: '#79c0ff', brightMagenta: '#d2a8ff',
        brightCyan: '#56d4dd', brightWhite: '#f0f6fc'
      }
    });
    if (FitCls) {
      termState.fit = new FitCls();
      t.loadAddon(termState.fit);
    }
    t.open($('#termBody'));
    t.onData(function (d) {
      if (!termState.proc) return;
      try { termState.proc.input(d, true); } catch (e) { /* ignore */ }
    });
    termState.term = t;
    return t;
  }

  function termWrite(text) {
    if (termState.term) termState.term.write(text);
  }

  function closeTerminal() {
    if (termState.proc) {
      try { termState.proc.close('terminate'); } catch (e) { /* ignore */ }
      termState.proc = null;
    }
    var mask = $('#termMask');
    mask.classList.add('hidden');
    mask.style.display = '';
    mask.setAttribute('aria-hidden', 'true');
  }

  function containerShellArgv(name, dim) {
    var stty = (dim && dim.rows > 1 && dim.cols > 1)
      ? 'stty rows ' + dim.rows + ' cols ' + dim.cols + ' 2>/dev/null; '
      : '';
    return ['docker', 'exec', '-i', '-t', '-e', 'TERM=xterm-256color', name, 'sh', '-c',
      stty + 'if [ -x /bin/bash ]; then exec bash -l; elif [ -x /bin/ash ]; then exec ash; else exec sh; fi'];
  }

  function openTerminal(title, sub) {
    if (!hasCockpit()) { toast('需要在 Cockpit 中执行', 'err'); return; }
    closeLogs();
    closeTerminal();
    var mask = $('#termMask');
    $('#termTitle').textContent = title;
    $('#termSub').textContent = sub || '';
    if (termState.term) {
      try { termState.term.dispose(); } catch (e) { /* ignore */ }
      termState.term = null;
    }
    termState.fit = null;
    $('#termBody').innerHTML = '<div class="dm-term-loading">正在加载终端组件…</div>';

    mask.style.display = 'flex';
    mask.classList.remove('hidden');
    mask.setAttribute('aria-hidden', 'false');

    loadXterm().then(function () {
      if (!isTermOpen()) return;   // 加载期间用户已关闭
      mountTerminal(sub);
    }).catch(function (e) {
      if (!isTermOpen()) return;
      $('#termBody').innerHTML = '<div class="dm-term-loading err">终端组件加载失败：' +
        esc(e && e.message ? e.message : e) + '，请按 Ctrl+Shift+R 强制刷新页面后重试</div>';
    });
  }

  function mountTerminal(sub) {
    $('#termBody').innerHTML = '';
    var term = ensureTerm();
    term.reset();
    var dim = { rows: 24, cols: 80 };

    var retriedTty = false;
    var retriedSu = false;

    function start(useArgv, useSuperuser) {
      var opts = { pty: true, err: 'out', window: { rows: dim.rows, cols: dim.cols } };
      if (useSuperuser) opts.superuser = useSuperuser;
      var proc;
      try {
        proc = cockpit.spawn(useArgv, opts);
      } catch (e) {
        termWrite('\r\n无法启动终端：' + e + '\r\n');
        return;
      }
      termState.proc = proc;
      termResize();
      proc.stream(function (d) {
        var chunk = String(d);
        // 环境没有分配到 pty 时 docker 会提示 stdin 不是终端，去掉 -t 重试一次
        if (!retriedTty && /(not a tty|not a terminal)/i.test(chunk)) {
          retriedTty = true;
          try { proc.close('terminate'); } catch (e) { /* ignore */ }
          termState.proc = null;
          term.reset();
          start(useArgv.filter(function (x) { return x !== '-t'; }), useSuperuser);
          return;
        }
        termWrite(chunk);
      });
      proc.then(function () {
        termWrite('\r\n\x1b[90m[终端会话已结束]\x1b[0m\r\n');
        termState.proc = null;
      })
        .catch(function (err) {
          // 权限不足时用超级用户通道再试一次
          if (!retriedSu && isPermError(err)) {
            retriedSu = true;
            termState.proc = null;
            term.reset();
            start(useArgv, 'try');
            return;
          }
          var msg = (err && err.message) ? String(err.message) : '终端异常';
          if (msg) termWrite('\r\n\x1b[31m[' + msg.replace(/\[/g, '(').replace(/\]/g, ')') + ']\x1b[0m\r\n');
          termState.proc = null;
        });
      setTimeout(function () { term.focus(); }, 60);
    }

    // 等对话框排版稳定后再量尺寸，避免 pty 行列数与实际显示不一致
    var started = false;
    function boot() {
      if (started) return;
      started = true;
      termResize();
      dim = { rows: term.rows, cols: term.cols };
      start(containerShellArgv(sub, dim));
      term.focus();
    }
    requestAnimationFrame(boot);
    setTimeout(boot, 120);
  }

  /* ------------------------------------------------------------------
   * 新建项目
   * ------------------------------------------------------------------ */
  var TEMPLATE = [
    'services:',
    '  app:',
    '    image: nginx:alpine',
    '    container_name: ${COMPOSE_PROJECT_NAME}-app',
    '    restart: unless-stopped',
    '    ports:',
    '      - "8080:80"',
    ''
  ].join('\n');

  function openNewProject() {
    var dir = (state.config.composeDir || '').trim();
    if (!dir) { toast('请先在设置中配置 Compose 目录', 'err'); setView('settings'); return; }

    var mask = document.createElement('div');
    mask.className = 'dm-mask';
    mask.innerHTML =
      '<div class="dm-modal" style="max-width:620px">' +
      '  <div class="dm-modal-head"><h3>新建 Compose 项目</h3>' +
      '    <button class="dm-icon-btn" data-role="x" title="关闭">' + icon('x') + '</button></div>' +
      '  <div class="dm-modal-body">' +
      '    <div class="dm-field"><label>项目名称（将创建子目录 <code>' + esc(dir) + '/&lt;名称&gt;</code>）</label>' +
      '      <input class="dm-input" data-role="name" placeholder="my-app" spellcheck="false"></div>' +
      '    <div class="dm-field"><label>compose 内容（保存为 compose.yaml）</label>' +
      '      <textarea class="dm-input dm-textarea" data-role="yaml" rows="14" spellcheck="false">' + esc(TEMPLATE) + '</textarea></div>' +
      '    <label class="dm-check"><input type="checkbox" data-role="start" checked><span>创建后立即启动（docker compose up -d）</span></label>' +
      '  </div>' +
      '  <div class="dm-modal-foot">' +
      '    <button class="dm-btn" data-role="cancel">取消</button>' +
      '    <button class="dm-btn dm-btn-primary" data-role="ok">创建项目</button>' +
      '  </div>' +
      '</div>';
    document.getElementById('modalRoot').appendChild(mask);
    function close() { mask.remove(); }
    $('[data-role="x"]', mask).addEventListener('click', close);
    $('[data-role="cancel"]', mask).addEventListener('click', close);
    var nameInput = $('[data-role="name"]', mask);
    nameInput.focus();

    $('[data-role="ok"]', mask).addEventListener('click', async function () {
      var name = nameInput.value.trim();
      var yaml = $('[data-role="yaml"]', mask).value;
      var doStart = $('[data-role="start"]', mask).checked;

      if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(name)) { toast('名称只能包含字母、数字、- _ . 且以字母数字开头', 'err'); return; }
      if (!yaml.trim()) { toast('请填写 compose 内容', 'err'); return; }

      var projDir = dir.replace(/\/+$/, '') + '/' + name;
      var file = projDir + '/compose.yaml';
      close();

      var cmds = [
        ['mkdir', '-p', projDir],
        ['tee', file],
        doStart ? ['docker', 'compose', '-p', name.toLowerCase(), '--project-directory', projDir, '-f', file, 'up', '-d', '--remove-orphans'] : null
      ].filter(Boolean);

      // 第一步需要写入内容
      var m = openProgressModal('创建项目 · ' + name);
      var okAll = true;
      try {
        m.append('$ mkdir -p ' + projDir + '\n');
        await execSafe(['mkdir', '-p', projDir]);
        m.append('$ write ' + file + '\n');
        await writeFile(file, yaml);
        m.append('已写入 ' + file + '\n');
        if (doStart) {
          var argv = ['docker', 'compose', '-p', name.toLowerCase(), '--project-directory', projDir, '-f', file, 'up', '-d', '--remove-orphans'];
          m.append('$ ' + argv.join(' ') + '\n');
          await exec([
            'docker', 'compose', '-p', name.toLowerCase(), '--project-directory', projDir, '-f', file, 'up', '-d', '--remove-orphans'
          ]).then(function (out) {
            m.append(String(out));
          });
        }
      } catch (err) {
        okAll = false;
        m.append('\n' + ((err && err.message) || err) + '\n');
        if (isPermError(err)) showAdminBanner(true);
      }
      m.done(okAll);
      if (okAll) toast('项目已创建：' + name, 'ok');
      await refreshProjects(true);
      renderProjects();
    });
  }

  /* ------------------------------------------------------------------
   * 设置页
   * ------------------------------------------------------------------ */
  function renderSettings() {
    $('#setDir').value = state.config.composeDir || '';
    $('#setMirrors').value = (state.config.registryMirrors || []).join('\n');
  }

  async function saveComposeDir() {
    var dir = $('#setDir').value.trim().replace(/\/+$/, '');
    if (!dir || dir.charAt(0) !== '/') { toast('请填写绝对路径，例如 /docker', 'err'); return; }
    try {
      await execSafe(['mkdir', '-p', dir]);
      await saveConfig({ composeDir: dir, registryMirrors: state.config.registryMirrors || [] });
      toast('Compose 目录已保存', 'ok');
      await refreshProjects(true);
      renderProjects();
      renderSettings();
      setView('projects');
    } catch (e) {
      toast('保存失败：' + (e.message || e), 'err');
    }
  }

  async function saveMirrors() {
    var lines = $('#setMirrors').value.split('\n')
      .map(function (s) { return s.trim(); })
      .filter(function (s) { return s && /^https?:\/\//.test(s); });

    try {
      // 保留 daemon.json 中的其它配置
      var current = {};
      try {
        var txt = await execSafe(['cat', DAEMON_JSON]);
        current = JSON.parse(txt || '{}') || {};
      } catch (e) { current = {}; }

      if (!current || typeof current !== 'object' || Array.isArray(current)) current = {};
      if (lines.length) current['registry-mirrors'] = lines;
      else delete current['registry-mirrors'];

      await execSafe(['mkdir', '-p', '/etc/docker']);
      await writeFile(DAEMON_JSON, JSON.stringify(current, null, 2) + '\n');

      await saveConfig({ composeDir: state.config.composeDir, registryMirrors: lines });

      if ($('#setRestartDocker').checked) {
        var ok = await runSeq('重启 Docker 服务', [['systemctl', 'restart', 'docker']]);
        if (!ok) { toast('加速地址已保存，但重启 Docker 失败', 'err'); return; }
      }
      toast('镜像加速地址已保存', 'ok');
      renderSettings();
    } catch (e) {
      toast('保存失败：' + (e.message || e), 'err');
    }
  }

  async function viewDaemon() {
    var text = '';
    try { text = await execSafe(['cat', DAEMON_JSON]); } catch (e) { text = '（文件不存在或无法读取）'; }
    var mask = document.createElement('div');
    mask.className = 'dm-mask';
    mask.innerHTML =
      '<div class="dm-modal">' +
      '  <div class="dm-modal-head"><h3>' + esc(DAEMON_JSON) + '</h3>' +
      '    <button class="dm-icon-btn" data-role="x" title="关闭">' + icon('x') + '</button></div>' +
      '  <div class="dm-modal-body"><pre class="dm-pre">' + esc(text) + '</pre></div>' +
      '  <div class="dm-modal-foot"><button class="dm-btn" data-role="x2">关闭</button></div>' +
      '</div>';
    document.getElementById('modalRoot').appendChild(mask);
    mask.querySelectorAll('[data-role^="x"]').forEach(function (b) {
      b.addEventListener('click', function () { mask.remove(); });
    });
  }

  async function checkEnv() {
    var box = $('#envInfo');
    box.textContent = '检测中…';
    var out = [];
    out.push('插件版本：v' + APP_VERSION);
    try {
      var dv = await execSafe(['docker', 'version', '--format', '{{.Server.Version}}']);
      out.push('Docker Engine：' + dv.trim());
    } catch (e) { out.push('Docker Engine：未安装或未运行'); }
    try {
      var cv = await execSafe(['docker', 'compose', 'version', '--short']);
      out.push('Compose 插件：v' + cv.trim());
    } catch (e) { out.push('Compose 插件：未安装（docker-compose-plugin）'); }
    try {
      var st = await execSafe(['systemctl', 'is-active', 'docker']);
      out.push('docker.service：' + st.trim());
    } catch (e) { out.push('docker.service：unknown'); }
    out.push('Compose 目录：' + (state.config.composeDir || '—'));
    box.textContent = out.join('\n');
  }

  /* ------------------------------------------------------------------
   * 事件绑定
   * ------------------------------------------------------------------ */
  function bindEvents() {
    $('#btnRefresh').addEventListener('click', function () {
      reloadAll().then(function () { toast('已刷新', 'ok'); });
    });
    $('#btnNew').addEventListener('click', openNewProject);
    $('#btnUpgradeAll').addEventListener('click', upgradeAll);
    $('#btnPrune').addEventListener('click', openPrune);
    $('#btnNewEmpty').addEventListener('click', openNewProject);
    $('#tabs').addEventListener('click', function (ev) {
      var btn = ev.target.closest('[data-view]');
      if (!btn) return;
      var v = btn.getAttribute('data-view');
      if (v === 'projects' && state.current) {
        state.current = null;
        renderProjects();
      }
      setView(v);
    });
    $('#btnGrant').addEventListener('click', grantAdmin);

    $('#projectGrid').addEventListener('click', function (ev) {
      var btn = ev.target.closest('[data-act]');
      var card = ev.target.closest('.dm-card');
      if (!card) return;
      var name = card.getAttribute('data-name');
      var p = state.projects.filter(function (x) { return x.name === name; })[0];
      if (!p) return;
      if (btn) {
        ev.stopPropagation();
        if (btn.disabled) return;
        projectAction(p, btn.getAttribute('data-act'));
        return;
      }
      state.current = p;
      state.containers = [];
      state.stats = {};
      renderDetail();
      $('#containerBody').innerHTML = '<tr><td colspan="8" class="sub" style="padding:24px;text-align:center">加载中…</td></tr>';
      setView('detail');
      refreshDetail(true);
    });

    $('#btnBack').addEventListener('click', function () { state.current = null; setView('projects'); renderProjects(); });

    $('#detailActions').addEventListener('click', function (ev) {
      var btn = ev.target.closest('[data-dact]');
      if (!btn || !state.current) return;
      projectAction(state.current, btn.getAttribute('data-dact'));
    });

    $('#containerBody').addEventListener('click', function (ev) {
      var btn = ev.target.closest('[data-cact]');
      if (!btn) return;
      var cname = btn.getAttribute('data-cname');
      var act = btn.getAttribute('data-cact');
      if (act === 'logs') { openLogs('容器日志 · ' + cname, cname, ['docker', 'logs', '--tail', '300', '--follow', cname]); return; }
      if (act === 'term') { openTerminal('终端 · ' + cname, cname); return; }
      if (act === 'stop') {
        runSeq('停止容器 · ' + cname, [['docker', 'stop', cname]]).then(function (ok) {
          if (ok) toast('已停止 ' + cname, 'ok');
          refreshDetail(true);
        });
        return;
      }
      if (act === 'restart') {
        runSeq('重启容器 · ' + cname, [['docker', 'restart', cname]]).then(function (ok) {
          if (ok) toast('已重启 ' + cname, 'ok');
          refreshDetail(true);
        });
      }
    });

    $('#btnSaveDir').addEventListener('click', saveComposeDir);
    $('#btnSaveMirrors').addEventListener('click', saveMirrors);
    $('#btnViewDaemon').addEventListener('click', viewDaemon);
    $('#btnCheckEnv').addEventListener('click', checkEnv);

    $('#logClose').addEventListener('click', closeLogs);
    $('#logClear').addEventListener('click', function () { $('#logBody').textContent = ''; });
    $('#logFollow').addEventListener('change', function () { state.logs.follow = this.checked; });

    $('#termClose').addEventListener('click', closeTerminal);
    $('#termClear').addEventListener('click', function () {
      if (termState.term) { termState.term.clear(); termState.term.focus(); }
    });
    window.addEventListener('resize', function () { if (isTermOpen()) termResize(); });

    document.addEventListener('keydown', function (ev) {
      if (ev.key !== 'Escape') return;
      if (isTermOpen()) { closeTerminal(); return; }
      var masks = document.querySelectorAll('.dm-mask');
      if (masks.length) { masks[masks.length - 1].remove(); return; }
      if (!$('#logDrawer').classList.contains('hidden')) closeLogs();
    });

    document.addEventListener('visibilitychange', scheduleRefresh);
  }

  /* ------------------------------------------------------------------
   * 启动
   * ------------------------------------------------------------------ */
  function applyVersion() {
    var el = $('#appVersion');
    if (el) el.textContent = 'v' + APP_VERSION;
    var line = $('#versionLine');
    if (line) {
      line.textContent = 'Docker 项目管理 v' + APP_VERSION + ' · Cockpit 插件 · 配置 ' + CONFIG_PATH;
    }
    document.title = 'Docker 项目管理 v' + APP_VERSION;
  }

  async function init() {
    perf = window.__dmPerf = { boot: Math.round(performance.now()) };
    perf.sync = function () {   // 同时写到 DOM 属性，便于外部读取
      try { document.documentElement.setAttribute('data-dm-perf', JSON.stringify(perf)); } catch (e) { /* ignore */ }
      return perf;
    };
    perf.sync();
    applyVersion();
    bindEvents();
    readMetaCache();
    state.overview = readOvCache();   // 上次的统计数据先顶上，界面不空等
    renderOverview();
    var cachedProjects = readProjCache();  // 上次的项目列表先铺出来，再后台刷新
    if (cachedProjects && cachedProjects.length) {
      state.projects = cachedProjects;
      applyCachedMeta(state.projects);
      renderProjects();
    }
    await loadConfig();
    renderSettings();
    await refreshProjects(true);
    renderProjects();
    setView('projects');
    // 权限检查放到首屏之后，不阻塞渲染
    setTimeout(function () {
      exec(['/bin/true']).catch(function (e) {
        if (isPermError(e)) showAdminBanner(true);
      });
    }, 0);
  }

  function fatal(msg) {
    document.body.innerHTML = '<div style="padding:48px;font-family:sans-serif;color:#c9190b">' +
      '<h2>页面无法加载</h2><p>' + esc(msg) + '</p></div>';
  }

  /* 内嵌在 Cockpit 的 iframe 里时把整页背景设为透明，
     留白处直接透出 Cockpit 自己的页面底色（深浅色主题都自动跟随） */
  function syncCockpitBackground() {
    var inFrame = false;
    try { inFrame = !!(window.parent && window.parent !== window && window.parent.document); } catch (e) { inFrame = false; }
    document.documentElement.classList.toggle('dm-bg-transparent', inFrame);
  }

  function boot() {
    syncCockpitBackground();
    if (hasCockpit()) { init(); return; }
    var inCockpit = /^\/cockpit\//.test(location.pathname);
    if (inCockpit) { fatal('Cockpit 运行库 cockpit.js 加载失败，请确认访问地址与 Cockpit 服务是否正常。'); return; }
    // 本地预览：加载模拟数据
    var s = document.createElement('script');
    s.src = 'cockpit-mock.js';
    s.onload = function () { init(); };
    s.onerror = function () { fatal('缺少 cockpit-mock.js，无法本地预览。'); };
    document.head.appendChild(s);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();

})();