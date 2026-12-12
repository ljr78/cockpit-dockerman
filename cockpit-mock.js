/* ==========================================================
 * cockpit-mock.js — 仅用于本地预览（file:// 打开 index.html 时自动加载）
 * 在真实的 Cockpit 环境中不会加载本文件。
 * ========================================================== */
(function () {
  'use strict';

  var CONFIG = {
    composeDir: '/docker',
    registryMirrors: ['https://docker.m.daocloud.io', 'https://dockerproxy.com']
  };

  var DAEMON = {
    'registry-mirrors': CONFIG.registryMirrors,
    'log-driver': 'json-file',
    'log-opts': { 'max-size': '20m', 'max-file': '3' }
  };

  var PROJECTS = {
    blog: {
      running: true,
      file: '/docker/blog/compose.yaml',
      containers: [
        { Name: 'blog-web-1', Service: 'web', State: 'running', Status: 'Up 3 hours', Image: 'ghost:5-alpine', Ports: '0.0.0.0:2368->2368/tcp', Health: '' },
        { Name: 'blog-db-1', Service: 'db', State: 'running', Status: 'Up 3 hours (healthy)', Image: 'mysql:8.0', Ports: '3306/tcp', Health: 'healthy' }
      ]
    },
    'gitlab-ce': {
      running: false,
      file: '/docker/gitlab-ce/compose.yaml',
      containers: [
        { Name: 'gitlab-ce', Service: 'gitlab', State: 'exited', Status: 'Exited (0) 2 days ago', Image: 'gitlab/gitlab-ce:17.4.0-ce.0', Ports: '0.0.0.0:8080->80/tcp', Health: '' }
      ]
    },
    monitoring: {
      running: true,
      file: '/docker/monitoring/docker-compose.yml',
      containers: [
        { Name: 'monitoring-prometheus-1', Service: 'prometheus', State: 'running', Status: 'Up 12 days', Image: 'prom/prometheus:v2.54.1', Ports: '0.0.0.0:9090->9090/tcp', Health: '' },
        { Name: 'monitoring-grafana-1', Service: 'grafana', State: 'running', Status: 'Up 12 days (healthy)', Image: 'grafana/grafana:11.2.0', Ports: '0.0.0.0:3000->3000/tcp', Health: 'healthy' },
        { Name: 'monitoring-node-exporter-1', Service: 'node-exporter', State: 'running', Status: 'Up 12 days', Image: 'prom/node-exporter:v1.8.2', Ports: '9100/tcp', Health: '' }
      ]
    },
    minio: {
      running: false,
      file: '/docker/minio/compose.yaml',
      containers: [],
      def: [
        { Service: 'minio', Image: 'minio/minio:RELEASE.2024-09-13' },
        { Service: 'mc-init', Image: 'minio/mc:RELEASE.2024-09-16' }
      ]
    }
  };

  var IMAGE_SIZES = {
    'ghost:5-alpine': '148MB',
    'mysql:8.0': '612MB',
    'gitlab/gitlab-ce:17.4.0-ce.0': '1.24GB',
    'prom/prometheus:v2.54.1': '289MB',
    'grafana/grafana:11.2.0': '412MB',
    'prom/node-exporter:v1.8.2': '22.4MB',
    'minio/minio:RELEASE.2024-09-13': '158MB',
    'minio/mc:RELEASE.2024-09-16': '48.1MB',
    'nginx:alpine': '48.2MB'
  };

  var STATS = {
    'blog-web-1': '0.42%|182.4MiB / 1.5GiB|11.9%|1.2kB / 0B|0B / 0B|18',
    'blog-db-1': '1.18%|421.7MiB / 1.5GiB|27.5%|8.4kB / 21kB|12MB / 4MB|31',
    'monitoring-prometheus-1': '2.06%|612.9MiB / 1.5GiB|39.9%|92kB / 8.1kB|48MB / 2MB|22',
    'monitoring-grafana-1': '0.31%|148.2MiB / 1.5GiB|9.7%|6.2kB / 1.4kB|0B / 0B|15',
    'monitoring-node-exporter-1': '0.02%|18.6MiB / 1.5GiB|1.2%|0B / 0B|0B / 0B|6'
  };

  function MockProc(argv, opts) {
    opts = opts || {};
    this.argv = argv || [];
    this._streamCb = null;
    this._input = '';
    this._closed = false;
    var self = this;
    this._p = new Promise(function (resolve, reject) {
      var delay = 60 + Math.random() * 120;
      self._timer = setTimeout(function () {
        if (self._closed) return;
        Promise.resolve(handle(self.argv, self._input, self))
          .then(function (out) { resolve(out); })
          .catch(function (err) { reject(err instanceof Error ? err : new Error(String(err))); });
      }, delay);
    });
  }

  MockProc.prototype.then = function (ok, bad) { return this._p.then(ok, bad); };
  MockProc.prototype.catch = function (bad) { return this._p.catch(bad); };
  MockProc.prototype.finally = function (fn) { return this._p.finally(fn); };
  MockProc.prototype.stream = function (cb) {
    this._streamCb = cb;
    if (this._pending) {
      var q = this._pending; this._pending = null;
      q.forEach(function (t) { try { cb(t); } catch (e) {} });
    }
    return this;
  };
  MockProc.prototype.input = function (data, len) {
    var d = typeof data === 'string' ? data : '';
    this._input += d;
    if (this._inputCb) { try { this._inputCb(d); } catch (e) { } }
    return this;
  };
  MockProc.prototype.close = function () {
    this._closed = true;
    clearTimeout(this._timer);
    if (this._interval) clearInterval(this._interval);
    return this;
  };
  MockProc.prototype.emit = function (text) {
    if (this._closed) return;
    if (this._streamCb) { this._streamCb(text); }
    else { (this._pending = this._pending || []).push(text); }
  };

  function handle(argv, input, proc) {
    var a = argv.slice();

    // cat / tee
    if (a[0] === 'cat' && a[1] === '/etc/dockerman/config.json') return JSON.stringify(CONFIG, null, 2);
    if (a[0] === 'cat' && a[1] === '/etc/docker/daemon.json') return JSON.stringify(DAEMON, null, 2);
    if (a[0] === 'cat') return '';

    if (a[0] === 'tee') {
      var path = a[1];
      if (path === '/etc/dockerman/config.json') {
        try { var c = JSON.parse(input); CONFIG.composeDir = c.composeDir || CONFIG.composeDir; CONFIG.registryMirrors = c.registryMirrors || []; } catch (e) {}
        if (CONFIG.composeDir !== '/docker') {
          Object.keys(PROJECTS).forEach(function (k) {
            PROJECTS[k].file = PROJECTS[k].file.replace('/docker', CONFIG.composeDir);
          });
        }
      }
      if (path === '/etc/docker/daemon.json') {
        try { DAEMON = JSON.parse(input) || DAEMON; } catch (e) {}
      }
      return input;
    }

    if (a[0] === 'docker' && a[1] === 'exec') {
      var cname = 'container';
      for (var qi = a.indexOf('exec') + 1; qi < a.length; qi++) {
        if (a[qi].charAt(0) !== '-' && a[qi].indexOf('=') < 0 && a[qi] !== 'sh' && a[qi] !== '-c') { cname = a[qi]; break; }
      }
      var prompt = 'root@' + String(cname).slice(0, 12) + ':/# ';
      proc.emit('\r\n' + prompt);
      proc._inputCb = function (d) {
        d.split('\n').forEach(function (line) {
          if (line === '') return;
          proc.emit(line + '\r\n');
          var cmd = line.trim().split(/\s+/)[0];
          if (cmd === 'ls') proc.emit('bin  boot  dev  etc  home  proc  root  tmp  usr  var\r\n');
          else if (cmd === 'exit') proc.emit('[终端会话已结束]\r\n');
          else if (cmd === 'pwd') proc.emit('/\r\n');
          else if (cmd === 'whoami') proc.emit('root\r\n');
          else proc.emit('sh: ' + cmd + ': not found\r\n');
          proc.emit(prompt);
        });
      };
      return new Promise(function (resolve) { setTimeout(function () { resolve(''); }, 60000); });
    }

    if (a[0] === 'mkdir' || a[0] === 'rm' || a[0] === '/bin/true' || a[0] === 'true') {
      if (a[0] === 'rm') return '';
      if (a[0] === 'mkdir') return '';
      return '';
    }

    if (a[0] === 'find') {
      var dir = a[1];
      return Object.keys(PROJECTS).map(function (k) {
        return PROJECTS[k].file.replace('/docker', dir);
      }).join('\n') + '\n';
    }

    if (a[0] === 'systemctl') { proc.emit(''); return ''; }

    if (a[0] === 'docker') {
      // docker compose ls
      if (a[1] === 'compose' && a[2] === 'ls') {
        var out = Object.keys(PROJECTS).map(function (k) {
          var p = PROJECTS[k];
          var running = p.containers.filter(function (c) { return c.State === 'running'; }).length;
          var status = p.containers.length === 0 ? '' :
            (running > 0 ? 'running(' + running + ')' : 'exited(' + p.containers.length + ')');
          return { Name: k, Status: status, ConfigFiles: p.file };
        });
        return JSON.stringify(out);
      }
      // docker compose version
      if (a[1] === 'compose' && a[2] === 'version') return '2.29.7';
      if (a[1] === 'compose' && a.indexOf('--help') >= 0) return 'Options:\n      --progress string   Set type of progress output\n';

      // docker compose -p X ... ps / logs / up / down / stop / restart / pull
      if (a[1] === 'compose') {
        var name = a[3];
        var cmdIdx = a.indexOf('ps') >= 0 ? a.indexOf('ps') : -1;
        var sub = null;
        for (var i = 2; i < a.length; i++) {
          if (['ps', 'logs', 'up', 'down', 'stop', 'restart', 'pull', 'config'].indexOf(a[i]) >= 0) { sub = a[i]; cmdIdx = i; break; }
        }
        var proj = PROJECTS[name];
        if (sub === 'ps') return JSON.stringify(proj ? proj.containers : []);
        if (sub === 'config') {
          var defs = proj ? (proj.def || proj.containers.map(function (c) { return { Service: c.Service, Image: c.Image }; })) : [];
          var uniq = [];
          defs.forEach(function (d) { if (d.Service && !uniq.some(function (u) { return u.Service === d.Service; })) uniq.push(d); });
          if (a.indexOf('--services') >= 0) return uniq.map(function (d) { return d.Service; }).join('\n');
          var cfgOut = { services: {} };
          uniq.forEach(function (d) { cfgOut.services[d.Service] = { image: d.Image }; });
          return JSON.stringify(cfgOut);
        }
        if (sub === 'logs') {
          var lines = mockLogs(name);
          var i2 = 0;
          proc._interval = setInterval(function () {
            if (i2 >= lines.length) return;
            proc.emit(lines[i2++] + '\n');
          }, 350);
          return new Promise(function () { /* 保持流 */ });
        }
        if (sub === 'pull') {
          if (a.indexOf('--progress') < 0) {
            var svcs = ((proj && (proj.def || proj.containers)) || []).map(function (d) { return d.Service || 'web'; });
            if (!svcs.length) svcs = ['web'];
            var j = 0;
            proc._interval = setInterval(function () {
              if (j >= svcs.length) { clearInterval(proc._interval); return; }
              proc.emit(' ' + svcs[j++] + ' Pulled \n');
            }, 300);
            return new Promise(function (resolve) { setTimeout(function () { resolve(''); }, svcs.length * 300 + 120); });
          }
          var ids = ['8e012198eea1', '6ec2a3c5d3c9', 'a1b2c3d4e5f6'];
          var tot = 23.6;
          var seq = [' web Pulling '];
          ids.forEach(function (id) {
            [12, 28, 46, 67, 85].forEach(function (pct) {
              var w = Math.round(pct / 5);
              seq.push(' ' + id + ' Downloading [' + '#'.repeat(w) + '>' + ' '.repeat(20 - w) + ']  ' +
                (tot * pct / 100).toFixed(1) + 'MB/' + tot.toFixed(1) + 'MB');
            });
            seq.push(' ' + id + ' Extracting  4.1MB/23.6MB');
            seq.push(' ' + id + ' Pull complete ');
          });
          seq.push(' web Pulled ');
          var k = 0;
          proc._interval = setInterval(function () {
            if (k >= seq.length) { clearInterval(proc._interval); return; }
            proc.emit(seq[k++] + '\n');
          }, 200);
          return new Promise(function (resolve) { setTimeout(function () { resolve(''); }, seq.length * 200 + 120); });
        }
        if (sub === 'down') { if (proj) { proj.containers = []; proj.running = false; } proc.emit('Container removed\n'); return ''; }
        if (sub === 'up') {
          if (proj && proj.containers.length === 0) {
            proj.containers = [{ Name: name + '-app-1', Service: 'app', State: 'running', Status: 'Up 3 seconds', Image: 'nginx:alpine', Ports: '0.0.0.0:8080->80/tcp', Health: '' }];
          }
          if (proj) { proj.running = true; proj.containers.forEach(function (c) { c.State = 'running'; c.Status = 'Up 2 seconds'; }); }
          proc.emit('Container ' + name + '-app-1  Started\n');
          return '';
        }
        if (sub === 'stop') {
          if (proj) proj.containers.forEach(function (c) { c.State = 'exited'; c.Status = 'Exited (0) 1 second ago'; });
          proc.emit('Container stopped\n');
          return '';
        }
        if (sub === 'restart') {
          if (proj) proj.containers.forEach(function (c) { c.State = 'running'; c.Status = 'Up 1 second'; });
          proc.emit('Container restarted\n');
          return '';
        }
        return '';
      }
      if (a[1] === 'info') {
        return JSON.stringify({
          Containers: 6, ContainersRunning: 5, ContainersStopped: 1,
          Images: 7, NCPU: 8, MemTotal: 8589934592,
          Driver: 'overlay2', DockerRootDir: '/var/lib/docker'
        });
      }
      if (a[1] === 'system' && a[2] === 'df') {
        return [
          { Type: 'Images', TotalCount: 7, Active: 6, Size: '3.42GB', Reclaimable: '1.2GB (35%)' },
          { Type: 'Containers', TotalCount: 6, Active: 5, Size: '128MB', Reclaimable: '21MB (16%)' },
          { Type: 'Local Volumes', TotalCount: 4, Active: 3, Size: '486MB', Reclaimable: '0B' },
          { Type: 'Build Cache', TotalCount: 12, Active: 0, Size: '210MB', Reclaimable: '210MB' }
        ].map(function (r) { return JSON.stringify(r); }).join('\n');
      }
      if (a[1] === 'network' && a[2] === 'ls') {
        return ['bridge', 'host', 'none', 'blog_default', 'monitoring_default', 'gitlab-ce_default']
          .map(function (n) { return JSON.stringify({ Name: n, Driver: 'bridge', Scope: 'local' }); }).join('\n');
      }
      if (a.indexOf('prune') >= 0) {
        proc.emit('Deleted: 模拟清理 ' + a[1] + '\n');
        return '';
      }
      if (a[1] === 'images' && a.indexOf('--format') >= 0 && a[a.length - 1].indexOf('json') >= 0) {
        return Object.keys(IMAGE_SIZES).map(function (k, idx) {
          var i = k.lastIndexOf(':');
          return JSON.stringify({
            ID: 'sha256:' + (idx + 1).toString().repeat(6) + 'a1b2c3',
            Repository: k.slice(0, i), Tag: k.slice(i + 1),
            Size: IMAGE_SIZES[k], CreatedSince: (idx + 2) + ' days ago', Digest: '<none>'
          });
        }).join('\n');
      }
      if (a[1] === 'images') {
        return Object.keys(IMAGE_SIZES).map(function (k) { return k + '|' + IMAGE_SIZES[k]; }).join('\n');
      }
      if (a[1] === 'volume' && a[2] === 'ls') {
        return ['blog_db-data', 'mysql_data', 'minio_data', 'obsolete_tmp']
          .map(function (n) { return JSON.stringify({ Name: n, Driver: 'local', Scope: 'local' }); }).join('\n');
      }
      if (a[1] === 'stats') {
        return Object.keys(STATS).map(function (k) {
          var v = STATS[k].split('|');
          return JSON.stringify({ Name: k, CPUPerc: v[0], MemUsage: v[1], MemPerc: v[2], NetIO: v[3], BlockIO: v[4], PIDs: v[5] });
        }).join('\n');
      }
      if (a[1] === 'ps') {
        var rows = [];
        Object.keys(PROJECTS).forEach(function (k) {
          PROJECTS[k].containers.forEach(function (c) {
            rows.push(JSON.stringify({
              ID: 'c' + c.Name.length + 'f' + rows.length + '9a2b',
              Names: c.Name, State: c.State, Status: c.Status, Image: c.Image, Ports: c.Ports,
              ImageID: 'sha256:' + c.Image,
              Mounts: c.Name === 'blog-db-1' ? 'blog_db-data' : '',
              Networks: k + '_default',
              Labels: 'com.docker.compose.project=' + k + ',com.docker.compose.service=' + c.Service
            }));
          });
        });
        return rows.join('\n');
      }
      if (a[1] === 'logs') {
        var lines2 = mockLogs(a[a.length - 1]);
        var j = 0;
        proc._interval = setInterval(function () {
          if (j >= lines2.length) return;
          proc.emit(lines2[j++] + '\n');
        }, 400);
        return new Promise(function () { });
      }
      if (a[1] === 'restart') {
        proc.emit(a[2] + '\n');
        return '';
      }
      if (a[1] === 'version') return a.indexOf('--format') >= 0 ? '27.3.1' : 'Docker version 27.3.1';
      return '';
    }

    return '';
  }

  function mockLogs(name) {
    var now = function () { return new Date().toISOString().replace('T', ' ').slice(0, 23); };
    return [
      '[' + now() + '] ' + name + '  container started',
      '[' + now() + '] 2026-12-12 09:12:41 INFO  loading configuration from /app/config.yaml',
      '[' + now() + '] 2026-12-12 09:12:41 INFO  database connection established (pool=10)',
      '[' + now() + '] 2026-12-12 09:12:42 INFO  http server listening on 0.0.0.0:8080',
      '[' + now() + '] 2026-12-12 09:15:03 INFO  GET /api/health 200 2ms',
      '[' + now() + '] 2026-12-12 09:15:18 INFO  GET /api/projects 200 14ms',
      '[' + now() + '] 2026-12-12 09:16:02 WARN  cache miss for key "stats:daily"',
      '[' + now() + '] 2026-12-12 09:16:02 INFO  cache rebuilt in 38ms'
    ];
  }

  function MOCK_YAML(name, path) {
    return '# ' + path + '\n' +
      'services:\n' +
      '  web:\n' +
      '    image: nginx:alpine\n' +
      '    container_name: ' + name + '-web\n' +
      '    restart: unless-stopped\n' +
      '    ports:\n' +
      '      - "8080:80"\n' +
      '    volumes:\n' +
      '      - ./html:/usr/share/nginx/html:ro\n' +
      '  api:\n' +
      '    image: ' + name + '/api:latest\n' +
      '    container_name: ' + name + '-api\n' +
      '    restart: unless-stopped\n' +
      '    environment:\n' +
      '      TZ: Asia/Shanghai\n';
  }

  window.cockpit = {
    spawn: function (argv, opts) { return new MockProc(argv, opts); },
    file: function (path) {
      return {
        read: function () {
          if (/\.(ya?ml)$/.test(path)) {
            var pj = null;
            Object.keys(PROJECTS).forEach(function (k) { if (PROJECTS[k].file === path) pj = k; });
            if (pj) return Promise.resolve(MOCK_YAML(pj, path));
          }
          if (path.indexOf('config.json') >= 0) return Promise.resolve(JSON.stringify(CONFIG, null, 2));
          if (path.indexOf('daemon.json') >= 0) return Promise.resolve(JSON.stringify(DAEMON, null, 2));
          return Promise.resolve('');
        },
        replace: function (text) {
          if (path.indexOf('config.json') >= 0) {
            try {
              var c = JSON.parse(text);
              if (c && c.composeDir) CONFIG.composeDir = c.composeDir;
              if (c && Array.isArray(c.registryMirrors)) CONFIG.registryMirrors = c.registryMirrors;
            } catch (e) { }
            Object.keys(PROJECTS).forEach(function (k) {
              var base = PROJECTS[k].file.split('/').pop();
              PROJECTS[k].file = CONFIG.composeDir + '/' + k + '/' + base;
            });
          }
          if (path.indexOf('daemon.json') >= 0) {
            try { DAEMON = JSON.parse(text) || DAEMON; } catch (e) { }
          }
          return Promise.resolve(path);
        },
        close: function () { }
      };
    },
    permission: function () {
      return { allowed: true, addEventListener: function () { } };
    },
    transport: { wait: function (cb) { cb && cb(); } },
    location: { go: function () { } },
    format: { string: function (x) { return x; } }
  };
  window.__DM_MOCK__ = true;

})();