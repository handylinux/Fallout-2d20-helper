#!/usr/bin/env node
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs/promises';
import { spawn } from 'node:child_process';

const HOST = process.env.INSTALLER_HOST || '0.0.0.0';
const PORT = Number(process.env.INSTALLER_PORT || 8787);
const SOURCE_ROOT = path.resolve(process.cwd());

let job = { running: false, done: false, ok: false, logs: [], error: null };

const pushLog = (msg) => {
  const line = `[${new Date().toISOString()}] ${msg}`;
  job.logs.push(line);
  if (job.logs.length > 1500) job.logs.shift();
};

const htmlPage = () => `<!doctype html>
<html lang="ru"><head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width, initial-scale=1.0"/>
<title>Fallout 2d20 Helper — Installer</title>
<style>
body{font-family:Inter,Arial,sans-serif;background:#0b1020;color:#eaf1ff;margin:0;padding:20px}
.card{max-width:980px;margin:0 auto;background:#141d33;border:1px solid #2d3d66;border-radius:16px;padding:20px}
h1{margin:0 0 8px;color:#ffcc00}.muted{color:#a8b7d6}
.grid{display:grid;grid-template-columns:repeat(2,1fr);gap:12px}.full{grid-column:1/-1}
label{font-size:13px;color:#a8b7d6;display:block;margin-bottom:4px}
input{width:100%;padding:10px;border-radius:10px;border:1px solid #385081;background:#0b1324;color:#fff}
button{margin-top:12px;padding:12px 16px;border:none;background:#ffcc00;color:#222;border-radius:10px;font-weight:700;cursor:pointer}
pre{background:#08101d;border:1px solid #2b3f67;border-radius:10px;padding:12px;max-height:380px;overflow:auto;white-space:pre-wrap}
.badge{display:inline-block;padding:4px 8px;border-radius:999px;font-size:12px;margin-left:8px}
.ok{background:#214d2e}.err{background:#6b1f2a}.run{background:#3b4968}
</style></head><body>
<div class="card">
<h1>Web Installer (Node.js)</h1>
<p class="muted">Устанавливает приложение в один runtime-каталог <code>back/</code>: фронт складывается в <code>back/public</code>, backend раздаёт его сам.</p>
<div class="grid">
<div><label>Каталог установки</label><input id="install_root" value="${SOURCE_ROOT}"/></div>
<div><label>Порт приложения (Node)</label><input id="web_port" value="3000"/></div>
<div><label>DB Host</label><input id="db_host" value="localhost"/></div>
<div><label>DB Port</label><input id="db_port" value="5432"/></div>
<div><label>DB Name</label><input id="db_name" value="fallout2d20"/></div>
<div><label>DB User</label><input id="db_user" value="fallout"/></div>
<div><label>DB Password</label><input id="db_pass" type="password"/></div>
<div class="full"><label><input id="copy" type="checkbox"/> Копировать проект в каталог установки</label></div>
<div class="full"><label><input id="auto_start" type="checkbox" checked/> Автозапуск backend после установки</label></div>
</div>
<button id="start">Запустить установку</button><span id="state" class="badge run">idle</span>
<pre id="log"></pre></div>
<script>
const logEl=document.getElementById('log');const stateEl=document.getElementById('state');
async function refresh(){const r=await fetch('/status');const s=await r.json();logEl.textContent=s.logs.join('\n');stateEl.textContent=s.running?'running':s.done?(s.ok?'done':'error'):'idle';stateEl.className='badge '+(s.running?'run':s.done?(s.ok?'ok':'err'):'run');}
setInterval(refresh,1000);refresh();
document.getElementById('start').onclick=async()=>{const body={install_root:install_root.value,web_port:web_port.value,db_host:db_host.value,db_port:db_port.value,db_name:db_name.value,db_user:db_user.value,db_pass:db_pass.value,copy:copy.checked,auto_start:auto_start.checked};await fetch('/start',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});refresh();};
</script></body></html>`;

const readBody = (req) => new Promise((resolve, reject) => {
  let data = '';
  req.on('data', (chunk) => (data += chunk));
  req.on('end', () => resolve(data));
  req.on('error', reject);
});

async function copyProject(source, dest) {
  await fs.mkdir(dest, { recursive: true });
  await fs.cp(source, dest, {
    recursive: true,
    force: true,
    filter: (src) => {
      const rel = path.relative(source, src).replace(/\\/g, '/');
      if (!rel) return true;
      const deny = ['.git', 'node_modules', 'front/node_modules', 'back/node_modules'];
      return !deny.some((d) => rel === d || rel.startsWith(`${d}/`));
    },
  });
}

async function run(cmd, args, cwd, env = {}) {
  pushLog(`$ ${cmd} ${args.join(' ')}`);
  await new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (d) => pushLog(String(d).trimEnd()));
    child.stderr.on('data', (d) => pushLog(String(d).trimEnd()));
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} exited ${code}`))));
    child.on('error', reject);
  });
}

async function runInstall(config) {
  const installRoot = path.resolve(config.install_root || SOURCE_ROOT);
  const webPort = String(config.web_port || '3000');

  if (!/^\d+$/.test(webPort)) throw new Error('Порт приложения должен быть числом.');
  if (!/^\d+$/.test(String(config.db_port || ''))) throw new Error('Порт БД должен быть числом.');

  if (config.copy) {
    pushLog(`Копирование проекта в ${installRoot}`);
    await copyProject(SOURCE_ROOT, installRoot);
  } else if (installRoot !== SOURCE_ROOT) {
    throw new Error('Без копирования установка возможна только в текущий каталог проекта.');
  }

  const target = installRoot;
  const dbUrl = `postgresql://${config.db_user}:${config.db_pass}@${config.db_host}:${config.db_port}/${config.db_name}`;

  await fs.writeFile(
    path.join(target, 'back/.env'),
    `DATABASE_URL=${dbUrl}\nPORT=${webPort}\nNODE_ENV=production\nFRONT_DIST_DIR=../public\n`
  );
  pushLog('Создан back/.env');

  await run('npm', ['install'], path.join(target, 'front'));
  await run('npm', ['run', 'build'], path.join(target, 'front'), { VITE_API_URL: '/api' });
  await fs.mkdir(path.join(target, 'back/public'), { recursive: true });
  await fs.cp(path.join(target, 'front/dist'), path.join(target, 'back/public'), { recursive: true, force: true });
  pushLog('Собранный frontend скопирован в back/public (единый runtime-каталог).');

  await run('npm', ['install'], path.join(target, 'back'));
  await run('npm', ['run', 'db:migrate'], path.join(target, 'back'));
  await run('npm', ['run', 'db:seed'], path.join(target, 'back'));
  await run('npm', ['run', 'build'], path.join(target, 'back'));

  if (config.auto_start) {
    const child = spawn('npm', ['start'], {
      cwd: path.join(target, 'back'),
      env: process.env,
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
    pushLog(`Backend запущен в фоне (pid ${child.pid}).`);
  }

  pushLog('Установка завершена.');
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host}`);

  if (req.method === 'GET' && url.pathname === '/') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(htmlPage());
    return;
  }

  if (req.method === 'GET' && url.pathname === '/status') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(job));
    return;
  }

  if (req.method === 'POST' && url.pathname === '/start') {
    if (job.running) {
      res.writeHead(409, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Установка уже выполняется' }));
      return;
    }

    const config = JSON.parse((await readBody(req)) || '{}');
    job = { running: true, done: false, ok: false, logs: [], error: null };

    runInstall(config)
      .then(() => {
        job.running = false;
        job.done = true;
        job.ok = true;
      })
      .catch((err) => {
        job.running = false;
        job.done = true;
        job.ok = false;
        job.error = err.message;
        pushLog(`ERROR: ${err.message}`);
      });

    res.writeHead(202, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  res.writeHead(404);
  res.end('Not found');
});

server.listen(PORT, HOST, () => {
  console.log(`Installer UI: http://${HOST}:${PORT}`);
  console.log('Run: node installer/server.mjs');
});
