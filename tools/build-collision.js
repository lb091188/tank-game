#!/usr/bin/env node
// build-collision.js — 掩体碰撞几何烘焙(像素级碰撞数据链的一环)
//
// 干什么: 对每张地图的每个掩体实例, 用与浏览器【同源同变换】的程序化几何(models.js buildCover,
// 几何由 hash(c.x,c.z) 种子确定性生成)重建网格 → XZ 投影凸包 → 写 client/assets/maps/<map>/collision.json。
// 运行时浏览器(models.js CoverField)与服务器(srv-sim coverCol)同读这一份文件, 消除两侧
// 掩体碰撞形状手工双份定义(常量漂移风险), 并把"圆/盒近似"升级为贴模型轮廓的多边形。
//
// 输出条目(与 map.json covers 按下标配对):
//   {x, z, yaw, h, r, blocksMove, blocksShells, blocksSpot, fp:[lx,lz,...]}
//   fp = 局部坐标 XZ 凸包(1mm 量化, 绕掩体自身 yaw; 与运行时 Util.rayObb/rayPoly 的
//   world→local 同约定), r = 包围半径(宽相位粗剔除沿用), h/flags 取自 buildCover 的 col
//
// 用法: node tools/build-collision.js [l01-encounter ...]   (无参 = 全部图)
'use strict';
const fs = require('fs'), path = require('path');
const ROOT = path.join(__dirname, '..');

// window 垫片 + vendor THREE(models.js 按 window.SF 挂载; 几何运算与浏览器同源)
globalThis.window = globalThis;
(() => {
  new Function('window', 'module', 'exports', 'define',
    fs.readFileSync(path.join(ROOT, 'client/js/vendor/three.min.js'), 'utf8'))(globalThis, undefined, undefined, undefined);
})();
new Function('window', fs.readFileSync(path.join(ROOT, 'client/js/models.js'), 'utf8'))(globalThis);
const SF = globalThis.SF;
// 资产桩: buildCover 的贴图/残骸真车分支都按 SF.Assets 有无守卫降级 —— 几何上残骸退回
// 盒子拼装(与浏览器模型未就绪时同形), 凸包仍由实建网格产出(比手调 OBB 更贴轮廓)
SF.Assets = { models: {}, textures: {} };

/* ---------- 平地质测(贴地倾斜只属于渲染) ----------
   掩体贴地倾斜(models.js groundCover)由浏览器运行时地形梯度推导 —— 纯视觉变换。
   碰撞凸包取【未倾斜】的 XZ 投影: ①坦克碰的是基底 footprint(基面角点倾斜时 XZ 一阶不变,
   顶部扫动对车体碰撞无意义); ②与高度场完全解耦 —— 浏览器 canvas 高度(16bit PNG 被量化
   成 8bit)与 Node 全精度高度场固有 ~0.1m 差, 若凸包跟着倾斜就会把这套量化差搬进碰撞,
   而未倾斜凸包对浏览器/服务器天然逐点一致。 */
const flatTerrain = { heightAt: () => 0 };

// XZ 投影凸包(单调链, 逆时针; ≤2 点原样返回——零面积掩体由运行时兜底)
function convexHullXZ(pts) {
  if (pts.length < 3) return pts.slice();
  const P = pts.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const half = (rev) => {
    const h = [];
    for (let i = rev ? P.length - 1 : 0; rev ? i >= 0 : i < P.length; rev ? i-- : i++) {
      const p = P[i];
      while (h.length >= 2 && cross(h[h.length - 2], h[h.length - 1], p) <= 0) h.pop();
      h.push(p);
    }
    h.pop();
    return h;
  };
  return half(false).concat(half(true));
}

// 掩体组 → 世界坐标 XZ 顶点(矩阵全链路下推, 与渲染所见逐顶点一致)
function coverXZVerts(group) {
  group.updateMatrixWorld(true);
  const pts = [];
  const v = new THREE.Vector3();
  group.traverse(o => {
    if (!o.isMesh || !o.geometry || !o.geometry.attributes || !o.geometry.attributes.position) return;
    const P = o.geometry.attributes.position.array;
    const m = o.matrixWorld.elements;
    for (let i = 0; i < P.length; i += 3) {
      const x = P[i], y = P[i + 1], z = P[i + 2];
      const w = m[3] * x + m[7] * y + m[11] * z + m[15];
      if (w === 0) continue;
      pts.push([(m[0] * x + m[4] * y + m[8] * z + m[12]) / w, (m[2] * x + m[6] * y + m[10] * z + m[14]) / w]);
    }
  });
  return pts;
}

function bakeMap(dir) {
  const mapJson = JSON.parse(fs.readFileSync(path.join(dir, 'map.json'), 'utf8'));
  const covers = mapJson.covers || [];
  const out = [];
  for (const c of covers) {
    let entry = null;
    try {
      const { group, col } = SF.Models.buildCover({ ...c }, flatTerrain);
      const pts = coverXZVerts(group);
      const hull = convexHullXZ(pts);
      if (hull.length >= 3) {
        let r = 0;
        for (const p of hull) r = Math.max(r, Math.hypot(p[0] - col.x, p[1] - col.z));
        // 世界坐标 → 局部(绕掩体自身 yaw; world→local 与运行时 Util.rayObb/rayPoly 同约定:
        // lx = cs·px − sn·pz, lz = sn·px + cs·pz), 运行时 poly = {x, z, yaw, pts: fp}
        const cs = Math.cos(col.yaw || 0), sn = Math.sin(col.yaw || 0);
        const fp = [];
        for (const p of hull) {
          const px = p[0] - col.x, pz = p[1] - col.z;
          fp.push(Math.round((cs * px - sn * pz) * 1000) / 1000, Math.round((sn * px + cs * pz) * 1000) / 1000);
        }
        entry = {
          x: col.x, z: col.z, yaw: +(col.yaw || 0).toFixed(4), h: +col.h.toFixed(3), r: +r.toFixed(3),
          blocksMove: !!col.blocksMove, blocksShells: !!col.blocksShells, blocksSpot: !!col.blocksSpot,
          fp,
        };
      }
    } catch (e) {
      console.warn(`  [warn] ${c.type} @(${c.x},${c.z}) 重建失败, 退回盒/圆近似: ${e.message}`);
    }
    out.push(entry);   // null = 无凸包(零面积/重建失败), 运行时回退 buildCover 的 col 形状
  }
  const nPoly = out.filter(Boolean).length;
  fs.writeFileSync(path.join(dir, 'collision.json'), JSON.stringify({ covers: out }));
  return { total: covers.length, poly: nPoly };
}

const args = process.argv.slice(2);
const allDirs = fs.readdirSync(path.join(ROOT, 'client/assets/maps'))
  .filter(d => fs.existsSync(path.join(ROOT, 'client/assets/maps', d, 'map.json')))
  .map(d => path.join(ROOT, 'client/assets/maps', d));
const dirs = args.length
  ? args.map(a => path.join(ROOT, 'client/assets/maps', a.replace(/^client\/assets\/maps\//, '')))
  : allDirs;

let grand = 0;
for (const dir of dirs) {
  if (!fs.existsSync(path.join(dir, 'map.json'))) { console.error('无 map.json:', dir); process.exit(1); }
  const { total, poly } = bakeMap(dir);
  grand += poly;
  console.log(`✓ ${path.basename(dir)}: ${poly}/${total} 掩体有轮廓多边形 → collision.json`);
}
console.log(`\n掩体碰撞几何完成 (${grand} 个多边形)`);
