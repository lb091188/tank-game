#!/usr/bin/env node
// map-shot.js — 地图预览截图(零 npm 依赖): headless Chrome + CDP 真渲染截图, 三机位 preset
//   top    高空垂直俯视 + 掩体类型叠加点(绿=软植被/棕灰=硬掩体/橙=建筑) —— 看路线/布点/地形轮廓
//   air    东南高空 3/4 斜视(带叠加点) —— 看地形起伏/台地立面/断崖裙摆的正经视角
//   ground 玩家身后地面 3/4 视角 —— 看观感/材质/光照/阴影
//   spawn  出生点低机位 3/4 视角 —— 看车与地形关系/实际进游戏画面
// 可选锚点: --at x,z[,yaw] 把 ground/spawn 机位锚到指定世界坐标(评残骸/灌木等具体点位),
//   top 机位中心也随锚点(默认 0,0)
// 用法: 先起服 (cd server && node server.js 8352), 再
//       node tools/map-shot.js [地图id=l01] [视角=top|ground|spawn|all] [输出.png] [--at x,z,yaw]
//   环境变量 SF_PORT 可改对战服端口(默认 8352)。
'use strict';
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');
const WebSocket = require('../server/node_modules/ws');

const argv = process.argv.slice(2);
const tankIdx = argv.indexOf('--tank');
const TANK = tankIdx >= 0 ? argv[tankIdx + 1] : '';
if (tankIdx >= 0) argv.splice(tankIdx, 2);
const atIdx = argv.indexOf('--at');
const AT = atIdx >= 0 ? argv[atIdx + 1].split(',').map(Number) : null;   // [x, z, yaw?]
if (atIdx >= 0) argv.splice(atIdx, 2);
const MAP = argv[0] || 'l01';
const VIEW = argv[1] || 'top';
// all 模式自动给每个视角加后缀(用户显式给了单图输出则尊重之)
const OUT_ARG = argv[2];
const outPath = (v) => OUT_ARG && VIEW !== 'all' ? OUT_ARG
  : OUT_ARG ? OUT_ARG.replace(/(\.\w+)?$/, `-${v}$1`) : path.join(__dirname, '..', `shot-${MAP}-${v}.png`);
const URL_ = `http://127.0.0.1:${process.env.SF_PORT || '8352'}/`;
const CDP_PORT = 9334;

const consoleErrors = [];
let ws, msgId = 0;
const pending = new Map();
function send(method, params = {}) {
  return new Promise((res, rej) => {
    const id = ++msgId; pending.set(id, { res, rej });
    ws.send(JSON.stringify({ id, method, params }));
  });
}
function evalJs(expression, awaitPromise = true) {
  return send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true })
    .then(r => { if (r.exceptionDetails) throw new Error('eval: ' + JSON.stringify(r.exceptionDetails).slice(0, 400)); return r.result.value; });
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
function getJson(p) {
  return new Promise((res, rej) => {
    http.get({ host: '127.0.0.1', port: CDP_PORT, path: p }, r => {
      let s = ''; r.on('data', d => s += d); r.on('end', () => { try { res(JSON.parse(s)); } catch (e) { rej(e); } });
    }).on('error', rej);
  });
}

(async () => {
  console.log(`[map-shot] ${URL_} 地图=${MAP} 视角=${VIEW}`);
  const chrome = spawn('google-chrome', [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--enable-unsafe-swiftshader',
    `--remote-debugging-port=${CDP_PORT}`, '--window-size=1280,720', '--mute-audio',
    '--autoplay-policy=no-user-gesture-required', '--user-data-dir=/tmp/sf-shot-profile', 'about:blank',
  ], { stdio: 'ignore' });
  const cleanup = (code, msg) => { try { chrome.kill('SIGKILL'); } catch (e) { } if (msg) console.log(msg); process.exit(code); };

  try {
    let targets = null;
    for (let i = 0; i < 40; i++) { try { targets = await getJson('/json'); break; } catch (e) { await sleep(250); } }
    if (!targets) throw new Error('CDP 未就绪');
    const page = targets.find(t => t.type === 'page');
    ws = new WebSocket(page.webSocketDebuggerUrl, { perMessageDeflate: false, maxPayload: 64 * 1024 * 1024 });
    await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });
    ws.on('message', (buf) => {
      const m = JSON.parse(buf);
      if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.rej(new Error(m.error.message)) : p.res(m.result); }
      if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error')
        consoleErrors.push(m.params.args.map(a => a.value || a.description || '').join(' ').slice(0, 200));
      if (m.method === 'Runtime.exceptionThrown')
        consoleErrors.push(((m.params.exceptionDetails.exception && m.params.exceptionDetails.exception.description) || m.params.exceptionDetails.text || '').slice(0, 200));
    });
    // 选图(车库 init 时读 localStorage 'sf_map'); 可选选车('sf_mp_tank') —— garage 机位看各车型
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `try {
      localStorage.setItem('sf_map', ${JSON.stringify(MAP)});
      ${TANK ? `localStorage.setItem('sf_mp_tank', ${JSON.stringify(TANK)});` : ''}
    } catch (e) {}` });
    await send('Runtime.enable');
    await send('Page.enable');
    await send('Page.navigate', { url: URL_ });

    let ready = false;
    for (let i = 0; i < 120 && !ready; i++) {
      await sleep(500);
      ready = await evalJs(`!!(document.getElementById('btnStart') && window.SF && SF.Garage && SF.Garage.selTank && SF.Garage.selMap === ${JSON.stringify(MAP)})`).catch(() => false);
    }
    if (!ready) throw new Error(`车库 60s 未就绪(selMap=${MAP}?)`);
    if (VIEW !== 'garage') {
      console.log('[map-shot] 车库就绪, 点开战');
      await evalJs(`document.getElementById('btnStart').click(); 'ok'`);

      let inGame = false;
      for (let i = 0; i < 60 && !inGame; i++) {
        await sleep(500);
        inGame = await evalJs(`!!(window.SF && SF.Game && SF.Game.world && SF.Game.world.player && SF.Game.world.time > 0.5)`).catch(() => false);
      }
      if (!inGame) throw new Error('战斗 30s 未就绪');
    }

    // garage 机位: 不点开战, 直接拍车库画面(验收车库色彩管线/布景)
    if (VIEW === 'garage') {
      await sleep(1500);
      const r = await send('Page.captureScreenshot', { format: 'png' });
      const out = outPath('garage');
      fs.writeFileSync(out, Buffer.from(r.data, 'base64'));
      console.log(`[map-shot] ✓ ${out} (garage)`);
      if (consoleErrors.length) console.log('[map-shot] 页面报错(供参考):', consoleErrors.slice(0, 5));
      cleanup(0);
    }

    // 接管渲染: 每帧 render 前按 __photo 摆相机; overlay=top 机位叠 2D 掩体点(相机投影对齐)
    await evalJs(`(() => {
      const R = SF.Game.renderer, orig = R.render.bind(R);
      window.__frames = 0; window.__photo = null;
      const OV = document.createElement('canvas');
      Object.assign(OV.style, { position: 'fixed', left: '0', top: '0', pointerEvents: 'none', zIndex: 99999 });
      document.body.appendChild(OV);
      const COLS = { bush: '#6a8f3c', hedge: '#4a6f2c', tree: '#2e4f1e', rock: '#8a8578', wall: '#9a958a',
        house: '#d07a30', barn: '#b03a20', ruin: '#7a5a3a', haystack: '#c9a84c', trap: '#555555', wreck: '#333333' };
      const drawOv = () => {
        const w = SF.Game.world, cam = SF.Game.camera;
        OV.width = innerWidth; OV.height = innerHeight;
        const g = OV.getContext('2d');
        g.clearRect(0, 0, OV.width, OV.height);
        for (const c of w.covers.list) {
          const v = new THREE.Vector3(c.x, w.terrain.heightAt(c.x, c.z) + 0.6, c.z).project(cam);
          if (v.z > 1) continue;
          const sx = (v.x + 1) / 2 * innerWidth, sy = (-v.y + 1) / 2 * innerHeight;
          g.fillStyle = COLS[c.type] || '#fff';
          g.beginPath(); g.arc(sx, sy, (c.type === 'bush' || c.type === 'tree') ? 1.7 : 2.8, 0, 6.2832); g.fill();
        }
      };
      R.render = (scene, cam) => {
        const ph = window.__photo;
        if (ph) {
          cam.position.set(ph.pos[0], ph.pos[1], ph.pos[2]);
          cam.lookAt(ph.look[0], ph.look[1], ph.look[2]);
          if (ph.fov && Math.abs(cam.fov - ph.fov) > 0.01) { cam.fov = ph.fov; cam.updateProjectionMatrix(); }
          if (ph.fogOff && scene.fog) scene.fog = null;
        }
        orig(scene, cam);
        window.__frames++;
        if (ph && ph.overlay) { OV.__on = true; drawOv(); }
        else if (OV.__on) { OV.__on = false; OV.getContext('2d').clearRect(0, 0, OV.width, OV.height); }
      };
      return 'ok';
    })()`);

    // 等 N 帧(SwiftShader 慢, top 机位一帧可能要数秒)
    const waitFrames = async (n) => {
      const f0 = await evalJs('window.__frames');
      for (let i = 0; i < 300; i++) {
        await sleep(100);
        const f = await evalJs('window.__frames').catch(() => f0);
        if (f - f0 >= n) return true;
      }
      return false;
    };
    const shot = async (kind) => {
      const atJson = AT ? JSON.stringify(AT) : 'null';
      await evalJs(`(() => { const w = SF.Game.world, p = w.player;
        const at = ${atJson};
        const ax = at ? at[0] : 0, az = at ? at[1] : 0;
        const px = at ? at[0] : p.x, pz = at ? at[1] : p.z;
        const py = w.terrain.heightAt(px, pz);
        const yaw = at && at.length > 2 ? at[2] : p.yaw;
        const fx = Math.sin(yaw), fz = Math.cos(yaw);
        const P = {
          top:    { pos: [ax, 1120, az + 0.01], look: [ax, 0, az], fov: 55, fogOff: true, overlay: true },
          air:    { pos: [ax + 330, 430, az + 380], look: [ax, 0, az], fov: 50, fogOff: true, overlay: true },
          ground: { pos: [px - fx * 11, py + 5.5, pz - fz * 11], look: [px, py + 1.2, pz], fov: 55 },
          spawn:  { pos: [px - fx * 6, py + 2.2, pz - fz * 6], look: [px + fx * 4, py + 1.6, pz + fz * 4], fov: 55 },
        }[${JSON.stringify(kind)}];
        window.__photo = P; return 'ok'; })()`);
      if (!await waitFrames(2)) console.log(`[map-shot] 警告: ${kind} 机位 30s 未凑满 2 帧, 截图可能未更新`);
      await sleep(300);
      const r = await send('Page.captureScreenshot', { format: 'png' });
      const out = outPath(kind);
      fs.writeFileSync(out, Buffer.from(r.data, 'base64'));
      console.log(`[map-shot] ✓ ${out} (${kind})`);
      await evalJs('window.__photo = null; "ok"');
    };

    const views = VIEW === 'all' ? ['top', 'air', 'ground', 'spawn'] : [VIEW];
    for (const v of views) await shot(v);
    if (consoleErrors.length) console.log('[map-shot] 页面报错(供参考):', consoleErrors.slice(0, 5));
    cleanup(0);
  } catch (e) {
    console.error('[map-shot] 失败:', e.message);
    cleanup(1);
  }
})();
