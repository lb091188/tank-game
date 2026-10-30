#!/usr/bin/env node
// build-models.js — V2 程序化坦克建模(精修版), 零 npm 依赖
// 用法: node tools/build-models.js  → client/assets/models/*.glb
//       node tools/build-models.js --part-boxes
//         → 部位 OBB 表(阶段2 命中判定数据化): 每车型每部位在父空间的 AABB(center/half)+枢轴,
//           以生成段写回 client/js/config.js 的 SF.CFG.partBoxes(标记对 [part-boxes:begin/end],
//           重跑幂等); 供 sim-engine 的 3D 线段-OBB 求交使用(服务器可判伤, worker/Node 零 THREE)。
//       node tools/build-models.js --emit-hit-geo out.json
//         → 阶段2 基线用: 每部位三角面汤(父空间 positions)+枢轴, 供 hit-rate-bench 重建与
//           GLB 一致的命中网格(THREE.Raycaster 打真形状)。
//
// V2 相比 V1: 完整行走机构(负重轮/托带轮/诱导轮/主动轮/挡泥板)、变速器罩、
// 发动机舱格栅与排气、车灯/工具等细节、炮塔圆弧化+尾部储物舱+指挥塔、
// 双气室炮口制退器、顶点色(下部泥土渐变 + 迷彩斑块 + 微噪声)。
// 装甲数值与部位节点契约与 V1 完全一致(引擎零改动):
//   分区: glacis lowerPlate hullSide hullRear hullTop tracks
//         turretFront turretSide turretRear turretRoof mantlet gun
//   枢轴: turret(炮塔) → gun(火炮) → muzzle(炮口空节点)
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const THREE = require('../client/js/vendor/three.min.js');

const OUT_DIR = path.join(__dirname, '..', 'client', 'assets', 'models');

/* ============ 最小 GLB (glTF 2.0) 编码器(带 COLOR_0) ============ */

function writeGLB(filePath, rootNode, trackPng) {
  const gltfNodes = [], meshes = [], materials = [], accessors = [], bufferViews = [];
  const binChunks = [];
  let binLength = 0;

  function addBufferView(typedArray) {
    const bytes = new Uint8Array(typedArray.buffer, typedArray.byteOffset, typedArray.byteLength);
    const pad = (4 - (binLength % 4)) % 4;
    if (pad) { binChunks.push(new Uint8Array(pad)); binLength += pad; }
    const view = { buffer: 0, byteOffset: binLength, byteLength: bytes.length };
    binChunks.push(bytes); binLength += bytes.length;
    bufferViews.push(view);
    return bufferViews.length - 1;
  }

  function addAccessor(typedArray, componentType, type, count, withMinMax) {
    const view = addBufferView(typedArray);
    const acc = { bufferView: view, componentType, type, count };
    if (withMinMax) {
      const n = typedArray.length / count, mn = [], mx = [];
      for (let c = 0; c < n; c++) { mn[c] = Infinity; mx[c] = -Infinity; }
      for (let i = 0; i < count; i++)
        for (let c = 0; c < n; c++) {
          const v = typedArray[i * n + c];
          if (v < mn[c]) mn[c] = v;
          if (v > mx[c]) mx[c] = v;
        }
      acc.min = mn; acc.max = mx;
    }
    accessors.push(acc);
    return accessors.length - 1;
  }

  let useTexture = false;
  function emitNode(node) {
    const glNode = { name: node.name };
    if (node.extras) glNode.extras = node.extras;
    if (node.translation) glNode.translation = node.translation;
    if (node.parts && node.parts.length) {
      const pos = [], nor = [], col = [], uvs = [], idx = [];
      const hasUV = !!node.trackTex;
      for (const p of node.parts) {
        const base = pos.length / 3;
        const pu = p.uvs || new Array((p.positions.length / 3) * 2).fill(0);  // 缺 UV 部件补零
        for (let i = 0; i < p.positions.length; i++) {
          pos.push(p.positions[i]); nor.push(p.normals[i]); col.push(p.colors[i]);
          if (hasUV) uvs.push(pu[i * 2], pu[i * 2 + 1]);
        }
        for (let i = 0; i < p.positions.length / 3; i++) idx.push(base + i);
      }
      const posArr = new Float32Array(pos), norArr = new Float32Array(nor), colArr = new Float32Array(col);
      const idxArr = idx.length > 65535 ? new Uint32Array(idx) : new Uint16Array(idx);
      const posAcc = addAccessor(posArr, 5126, 'VEC3', posArr.length / 3, true);
      const norAcc = addAccessor(norArr, 5126, 'VEC3', norArr.length / 3, false);
      const colAcc = addAccessor(colArr, 5126, 'VEC3', colArr.length / 3, false);
      const idxAcc = addAccessor(idxArr, idxArr instanceof Uint32Array ? 5125 : 5123, 'SCALAR', idxArr.length, false);
      const attributes = { POSITION: posAcc, NORMAL: norAcc, COLOR_0: colAcc };
      if (hasUV) attributes.TEXCOORD_0 = addAccessor(new Float32Array(uvs), 5126, 'VEC2', uvs.length / 2, false);
      const mat = {
        name: node.name + '_mat',
        pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1], metallicFactor: 0.15, roughnessFactor: 0.8 },
        doubleSided: true
      };
      if (hasUV) { mat.pbrMetallicRoughness.baseColorTexture = { index: 0 }; useTexture = true; }
      materials.push(mat);
      meshes.push({ primitives: [{ attributes, indices: idxAcc, material: materials.length - 1 }] });
      glNode.mesh = meshes.length - 1;
    }
    gltfNodes.push(glNode);
    const self = gltfNodes.length - 1;
    if (node.children) {
      glNode.children = [];
      for (const c of node.children) glNode.children.push(emitNode(c));
    }
    return self;
  }

  emitNode(rootNode);

  const tailPad = (4 - (binLength % 4)) % 4;
  if (tailPad) { binChunks.push(new Uint8Array(tailPad)); binLength += tailPad; }

  const json = {
    asset: { version: '2.0', generator: 'steel-front tools/build-models.js V2' },
    scene: 0, scenes: [{ nodes: [0] }],
    nodes: gltfNodes, meshes, materials, accessors, bufferViews,
    buffers: [{ byteLength: binLength }]
  };
  if (useTexture && trackPng) {   // 履带滚动纹理(数据内嵌, REPEAT 平铺)
    json.samplers = [{ magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 }];
    json.images = [{ mimeType: 'image/png', uri: 'data:image/png;base64,' + trackPng.toString('base64') }];
    json.textures = [{ sampler: 0, source: 0 }];
  }

  let jsonBuf = Buffer.from(JSON.stringify(json), 'utf8');
  const jsonPad = (4 - (jsonBuf.length % 4)) % 4;
  if (jsonPad) jsonBuf = Buffer.concat([jsonBuf, Buffer.alloc(jsonPad, 0x20)]);

  const binBuf = Buffer.concat(binChunks.map(c => Buffer.from(c)));
  const total = 12 + 8 + jsonBuf.length + 8 + binBuf.length;
  const out = Buffer.alloc(total);
  let o = 0;
  out.writeUInt32LE(0x46546c67, o); o += 4;
  out.writeUInt32LE(2, o); o += 4;
  out.writeUInt32LE(total, o); o += 4;
  out.writeUInt32LE(jsonBuf.length, o); o += 4;
  out.writeUInt32LE(0x4e4f534a, o); o += 4;
  jsonBuf.copy(out, o); o += jsonBuf.length;
  out.writeUInt32LE(binBuf.length, o); o += 4;
  out.writeUInt32LE(0x004e4942, o); o += 4;
  binBuf.copy(out, o);
  fs.writeFileSync(filePath, out);
}

/* ============ 几何工具(含顶点色: 迷彩斑块+泥土渐变+噪声) ============ */

const clamp01 = v => Math.max(0, Math.min(1, v));
// 确定性散列(供迷彩斑块)
function hash3(x, y, z) {
  let h = Math.sin(x * 127.1 + y * 311.7 + z * 74.7) * 43758.5453;
  return h - Math.floor(h);
}

/* ---------- 履带链节贴图(64×64 RGB PNG, 沿车长 REPEAT 平铺, 运行时滚动 offset) ---------- */
function crc32(buf) {
  let c, table = crc32.table;
  if (!table) {
    table = crc32.table = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      table[n] = c;
    }
  }
  c = -1;
  for (let i = 0; i < buf.length; i++) c = (c >>> 8) ^ table[(c ^ buf[i]) & 0xff];
  return (c ^ -1) >>> 0;
}
function pngChunk(type, data) {
  const b = Buffer.alloc(8 + data.length + 4);
  b.writeUInt32BE(data.length, 0);
  b.write(type, 4, 'ascii');
  data.copy(b, 8);
  b.writeUInt32BE(crc32(b.subarray(4, 8 + data.length)), 8 + data.length);
  return b;
}
function makeTrackTexture() {
  const W = 64, H = 64;
  const raw = Buffer.alloc(H * (1 + W * 3));
  for (let y = 0; y < H; y++) {
    const row = y * (1 + W * 3);
    raw[row] = 0;
    for (let x = 0; x < W; x++) {
      const link = (x % 8) < 6;                       // 8px = 一节链节, 6px 链板 + 2px 缝
      let r = 20, g = 20, b = 22;                     // 缝隙暗色(高对比)
      if (link) {
        r = g = b = 96 + Math.round(hash3(x, y, 7) * 18);   // 链板亮(滚动参照)
        if (y >= 26 && y <= 38) r = g = b = 130;      // 中部导向齿(最亮)
        if (y < 4 || y > 59) r = g = b = 60;          // 上下边缘
        if ((x % 8) < 1 || (x % 8) > 4) r = g = b += 14;    // 链节边缘(销轴)
        if ((y === 8 || y === 55) && (x % 8) >= 2 && (x % 8) <= 4) r = g = b = 150;  // 铆钉亮点
      }
      raw[row + 1 + x * 3] = r; raw[row + 1 + x * 3 + 1] = g; raw[row + 1 + x * 3 + 2] = b;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
}
const TRACK_PNG = makeTrackTexture();

/* 环绕式履带侧影: 顶面→前诱导轮上翘→锯齿接地边→后主动轮→顶面厚度闭合 */
function trackLoopShape(len, r, th) {
  const s = new THREE.Shape();
  const half = len / 2;
  s.moveTo(half - 0.25, th);
  s.lineTo(half + 0.30, r * 0.9);        // 前诱导轮上翘
  s.lineTo(half + 0.06, 0.10);
  const n = Math.max(8, Math.round((len + 0.1) / 0.42));
  for (let i = 1; i <= n; i++) {          // 接地锯齿(链节感)
    const x = half + 0.06 - (len + 0.16) * (i / n);
    s.lineTo(x, i % 2 === 0 ? 0.10 : 0.19);
  }
  s.lineTo(-half - 0.30, r * 0.9);       // 后主动轮上翘
  s.lineTo(-half + 0.25, th);
  s.lineTo(-half + 0.25, th - 0.20);     // 顶面厚度
  s.lineTo(half - 0.25, th - 0.20);
  s.closePath();
  return s;
}
function trackLoopGeo(len, r, th) {
  const g = new THREE.ExtrudeGeometry(trackLoopShape(len, r, th), { depth: 0.55, bevelEnabled: false });
  g.translate(0, 0, -0.275);
  g.rotateY(-Math.PI / 2);               // 挤出厚度→车宽, 轮廓前进向→+Z
  return g;
}

function N(name, opts = {}) {
  return { name, translation: opts.translation, extras: opts.extras, parts: [], children: opts.children || [] };
}
function Z(name, armor) {
  return { name, extras: { zone: name, armor }, parts: [], children: [] };
}

// 部件: 应用矩阵后计算每顶点颜色; tileZ>0 时生成沿车长平铺的 UV(履带滚动纹理用)
function part(geo, m, color, camoScale = 0.85, tileZ = 0) {
  let g = geo.index ? geo.toNonIndexed() : geo;
  if (m) g = g.clone().applyMatrix4(m);
  // 部位 OBB 导出(阶段2): 本地 AABB + m 的位姿分解(供有向盒; 数值与烘焙顶点同源)
  if (!geo.boundingBox) geo.computeBoundingBox();
  let lp = null, lq = null, lh = null, voxOut = null;
  if (!m) {   // 无变换部件: 单位位姿(本地 AABB 即父空间 AABB)
    if (!geo.boundingBox) geo.computeBoundingBox();
    const b = geo.boundingBox;
    lp = [(b.min.x + b.max.x) / 2, (b.min.y + b.max.y) / 2, (b.min.z + b.max.z) / 2];
    lq = [0, 0, 0, 1];
    lh = [(b.max.x - b.min.x) / 2, (b.max.y - b.min.y) / 2, (b.max.z - b.min.z) / 2];
  }
  if (m) {
    const P = new THREE.Vector3(), Q = new THREE.Quaternion(), S = new THREE.Vector3();
    m.decompose(P, Q, S);
    lp = [P.x, P.y, P.z]; lq = [Q.x, Q.y, Q.z, Q.w];
    const b = geo.boundingBox, cnt = new THREE.Vector3().addVectors(b.max, b.min).multiplyScalar(0.5);
    lh = [(b.max.x - b.min.x) / 2 * S.x, (b.max.y - b.min.y) / 2 * S.y, (b.max.z - b.min.z) / 2 * S.z];
    // 本地中心经 q 旋转 + 平移 = 盒中心(父空间; 四元数旋转向量展开式)
    lp = [P.x + (cnt.x * (1 - 2 * (Q.y * Q.y + Q.z * Q.z)) + cnt.y * 2 * (Q.x * Q.y - Q.z * Q.w) + cnt.z * 2 * (Q.x * Q.z + Q.y * Q.w)),
          P.y + (cnt.x * 2 * (Q.x * Q.y + Q.z * Q.w) + cnt.y * (1 - 2 * (Q.x * Q.x + Q.z * Q.z)) + cnt.z * 2 * (Q.y * Q.z - Q.x * Q.w)),
          P.z + (cnt.x * 2 * (Q.x * Q.z - Q.y * Q.w) + cnt.y * 2 * (Q.x * Q.w + Q.y * Q.z) + cnt.z * (1 - 2 * (Q.x * Q.x + Q.y * Q.y)))];
    if (lp.some(v => Number.isNaN(v)) && !part._nanWarned) {
      part._nanWarned = 1;
      console.warn('[part-boxes] NaN 盒中心, 来源:\n' + new Error().stack.split('\n').slice(1, 4).join('\n'));
    }
    // 中空大件的体素覆盖: 非 Box 且最大边 >1.5m → 三角面 0.4m 采样标记 0.55m 体素格 → 贪行合并
    const ext = [lh[0], lh[1], lh[2]];
    if (geo.type !== 'BoxGeometry' && Math.max(...ext) > 1.5 && g.attributes.position) {
      const VP = g.attributes.position.array, IDX = g.index ? g.index.array : null;
      const CELL = 0.55, mnV = [b.min.x * S.x + P.x, b.min.y * S.y + P.y, b.min.z * S.z + P.z];
      const nC = ext.map(e => Math.max(1, Math.ceil(e * 2 / CELL)));
      // 每格记录采样点的 min/max(盒紧贴实际表面, 消除格量化把轨面抬高 ~0.2m 的吞弹)
      const grid = new Map();
      const mark = (x, y, z) => {
        const k = ((x - mnV[0]) / CELL | 0) + ',' + ((y - mnV[1]) / CELL | 0) + ',' + ((z - mnV[2]) / CELL | 0);
        let e = grid.get(k);
        if (!e) grid.set(k, e = [[x, x], [y, y], [z, z]]);
        const vs = [x, y, z];
        for (let a = 0; a < 3; a++) { if (vs[a] < e[a][0]) e[a][0] = vs[a]; if (vs[a] > e[a][1]) e[a][1] = vs[a]; }
      };
      const tri = IDX ? IDX.length / 3 : VP.length / 9;
      for (let t = 0; t < tri; t++) {
        const vi = IDX ? [IDX[t * 3], IDX[t * 3 + 1], IDX[t * 3 + 2]] : [t * 3, t * 3 + 1, t * 3 + 2];
        const A = [VP[vi[0] * 3], VP[vi[0] * 3 + 1], VP[vi[0] * 3 + 2]];
        const B = [VP[vi[1] * 3], VP[vi[1] * 3 + 1], VP[vi[1] * 3 + 2]];
        const C2 = [VP[vi[2] * 3], VP[vi[2] * 3 + 1], VP[vi[2] * 3 + 2]];
        const steps = 6;
        for (let i = 0; i <= steps; i++) for (let j = 0; j + i <= steps; j++) {
          const w0 = i / steps, w1 = j / steps, w2 = 1 - w0 - w1;
          mark(A[0] * w0 + B[0] * w1 + C2[0] * w2, A[1] * w0 + B[1] * w1 + C2[1] * w2, A[2] * w0 + B[2] * w1 + C2[2] * w2);
        }
      }
      // 贪行合并: 沿 x 连续段 → y 整行扩展 → z 层扩展
      const used = new Set(), boxes = [];
      const has = (k) => grid.has(k) && !used.has(k);
      const key = (i, j, k) => i + ',' + j + ',' + k;
      // 合并盒的实际范围 = 覆盖格内采样点的 min/max(非格边界)
      const boundOf = (i0, i1, j0, j1, k0, k1) => {
        const lo = [1e9, 1e9, 1e9], hi = [-1e9, -1e9, -1e9];
        for (const [k, e] of grid) {
          const idx = k.split(',').map(Number);
          if (idx[0] < i0 || idx[0] > i1 || idx[1] < j0 || idx[1] > j1 || idx[2] < k0 || idx[2] > k1) continue;
          for (let a = 0; a < 3; a++) { if (e[a][0] < lo[a]) lo[a] = e[a][0]; if (e[a][1] > hi[a]) hi[a] = e[a][1]; }
        }
        return { lo, hi };
      };
      for (let k = 0; k < nC[2]; k++) for (let j = 0; j < nC[1]; j++) for (let i = 0; i < nC[0]; i++) {
        if (!has(key(i, j, k))) continue;
        let i1 = i; while (i1 + 1 < nC[0] && has(key(i1 + 1, j, k))) i1++;
        let j1 = j;
        outer: while (j1 + 1 < nC[1]) { for (let ii = i; ii <= i1; ii++) if (!has(key(ii, j1 + 1, k))) break outer; j1++; }
        let k1 = k;
        outer2: while (k1 + 1 < nC[2]) { for (let jj = j; jj <= j1; jj++) for (let ii = i; ii <= i1; ii++) if (!has(key(ii, jj, k1 + 1))) break outer2; k1++; }
        for (let kk = k; kk <= k1; kk++) for (let jj = j; jj <= j1; jj++) for (let ii = i; ii <= i1; ii++) used.add(key(ii, jj, kk));
        const bd = boundOf(i, i1, j, j1, k, k1);
        boxes.push({ c: [(bd.lo[0] + bd.hi[0]) / 2, (bd.lo[1] + bd.hi[1]) / 2, (bd.lo[2] + bd.hi[2]) / 2],
                     h: [Math.max(0.05, (bd.hi[0] - bd.lo[0]) / 2), Math.max(0.05, (bd.hi[1] - bd.lo[1]) / 2), Math.max(0.05, (bd.hi[2] - bd.lo[2]) / 2)] });
      }
      if (boxes.length && boxes.length <= 40) voxOut = boxes;
      // 体素超上限/空 → 退回有向单盒
    }
  }
  const P = g.attributes.position.array, Nr = g.attributes.normal.array;
  const colors = new Array(P.length);
  const base = color;
  for (let i = 0; i < P.length / 3; i++) {
    const x = P[i * 3], y = P[i * 3 + 1], z = P[i * 3 + 2];
    const patch = hash3(Math.round(x * 1.2), Math.round(y * 1.2), Math.round(z * 1.2)) < 0.30;  // 迷彩斑块
    const dirt = 0.70 + 0.30 * clamp01(y / 3.2);                                               // 下部泥土渐变
    const noise = 0.96 + 0.08 * hash3(Math.round(x * 8), Math.round(y * 8), Math.round(z * 8));
    const k = (patch ? camoScale : 1) * dirt * noise;
    const kk = tileZ > 0 ? 1 : k;                     // 履带板保持纹理原始对比度
    colors[i * 3] = base[0] * kk; colors[i * 3 + 1] = base[1] * kk; colors[i * 3 + 2] = base[2] * kk;
  }
  let uvs = null;
  if (tileZ > 0) {
    uvs = new Array((P.length / 3) * 2);
    const UV = g.attributes.uv ? g.attributes.uv.array : null;
    for (let i = 0; i < P.length / 3; i++) {
      uvs[i * 2] = P[i * 3 + 2] / tileZ;                        // u 沿车长平铺(tileZ 米一循环)
      uvs[i * 2 + 1] = UV ? UV[i * 2 + 1] : (P[i * 3 + 1] > 0 ? 1 : 0);
    }
  }
  return { positions: Array.from(P), normals: Array.from(Nr), colors, uvs, localPos: lp, localQuat: lq, localHalf: lh, voxels: voxOut };
}

const M4x = (x, y, z, rx = 0, ry = 0, rz = 0, s = 1) =>
  new THREE.Matrix4().compose(
    new THREE.Vector3(x, y, z),
    new THREE.Quaternion().setFromEuler(new THREE.Euler(rx, ry, rz)),
    new THREE.Vector3(s, s, s)
  );
const box = (w, h, d) => new THREE.BoxGeometry(w, h, d);
const cyl = (rt, rb, h, seg = 12) => new THREE.CylinderGeometry(rt, rb, h, seg);
const sphere = (r, seg = 8) => new THREE.SphereGeometry(r, seg, Math.max(4, seg >> 1));
const sphereSeg = (r, wSeg, hSeg, phiStart, phiLen) => new THREE.SphereGeometry(r, wSeg, hSeg, phiStart, phiLen, 0, Math.PI / 2);  // 竖直上半球扇区

const TRACK_C = [0.12, 0.12, 0.12], GUN_C = [0.16, 0.16, 0.15], RUBBER = [0.08, 0.08, 0.08];
const DARK = [0.13, 0.13, 0.12], STEEL = [0.45, 0.47, 0.5], CANVAS = [0.4, 0.38, 0.3];
const OLIVE = [0.33, 0.35, 0.22], GRAY = [0.30, 0.31, 0.34], DGRAY = [0.23, 0.24, 0.26], YGRAY = [0.43, 0.39, 0.27];

/* ============ 通用行走机构(负重轮为独立可旋转节点, 履带板带滚动纹理) ============ */
// 轮子节点 extras.wheelR = 半径, 引擎按 speed/r 旋转; 履带板 UV 沿车长平铺, 引擎滚动纹理 offset
let wheelSeq = 0;
function addWheel(root, x, y, z, r, thick, interleave = false) {
  const w = N(`wheel${wheelSeq++}`, { translation: [x, y, z], extras: { wheelR: r } });
  w.parts.push(part(cyl(r * 0.97, r * 0.97, thick + 0.03, 12), M4x(0, 0, 0, 0, 0, Math.PI / 2), RUBBER));   // 橡胶轮缘
  w.parts.push(part(cyl(r * 0.87, r * 0.87, thick, 12), M4x(0, 0, 0, 0, 0, Math.PI / 2), [0.2, 0.21, 0.22])); // 钢盘
  w.parts.push(part(cyl(r * 0.34, r * 0.34, thick + 0.08, 8), M4x(0, 0, 0, 0, 0, Math.PI / 2), [0.3, 0.31, 0.32]));   // 轮毂盖
  for (let b = 0; b < 5; b++) {                                                                                          // 5 颗外露螺栓(旋转参照)
    const a = b / 5 * Math.PI * 2;
    w.parts.push(part(cyl(0.048, 0.048, thick + 0.14, 6), M4x(0, Math.sin(a) * r * 0.58, Math.cos(a) * r * 0.58, 0, 0, Math.PI / 2), [0.5, 0.52, 0.55]));
  }
  root.children.push(w);
  return w;
}

function runningGear(root, tracksZone, sideX, n, r, len, trackH, interleave = 0, fenderC) {
  const yWheel = r + 0.06;
  for (const sx of [-1, 1]) {
    // 环绕履带(真实剪影: 锯齿接地边+前后上翘导轮位), 保留链节纹理滚动
    tracksZone.parts.push(part(trackLoopGeo(len, r, trackH), M4x(sx * sideX, 0, 0), TRACK_C, 1, 4.0));
    // 负重轮(独立节点)
    const z0 = -len / 2 + 1.15, zSpan = len - 2.3;
    for (let i = 0; i < n; i++) {
      const zz = z0 + (zSpan * i) / Math.max(1, n - 1);
      addWheel(root, sx * sideX, yWheel, zz, r, 0.34);
      if (interleave) addWheel(root, sx * sideX + sx * 0.42, yWheel, zz + interleave * 1.6, r * 0.8, 0.3, true);
    }
    // 诱导轮(前) / 主动轮(后): 独立节点
    addWheel(root, sx * sideX, yWheel + 0.12, len / 2 - 0.45, r * 1.05, 0.4);
    addWheel(root, sx * sideX, yWheel + 0.12, -len / 2 + 0.45, r * 1.05, 0.4);
    // 托带轮(并入履带板网格, 不旋转)
    tracksZone.parts.push(part(cyl(0.11, 0.11, 0.3, 8), M4x(sx * sideX, trackH + 0.16, -len * 0.25, 0, 0, Math.PI / 2), [0.18, 0.19, 0.2]));
    tracksZone.parts.push(part(cyl(0.11, 0.11, 0.3, 8), M4x(sx * sideX, trackH + 0.16, len * 0.25, 0, 0, Math.PI / 2), [0.18, 0.19, 0.2]));
    // 前后挡泥板: 盖住诱导轮/主动轮上翘段(履带比车体长, 尖端原本裸奔)
    tracksZone.parts.push(part(box(0.64, 0.05, 0.9), M4x(sx * sideX, trackH + 0.22, len / 2 - 0.1, 0.25, 0, 0), fenderC || DARK));
    tracksZone.parts.push(part(box(0.64, 0.05, 0.8), M4x(sx * sideX, trackH + 0.2, -len / 2 + 0.1, -0.22, 0, 0), fenderC || DARK));
  }
}

// 挡泥板(并入 hullSide 分区)
function fenders(zone, halfW, y, len, col) {
  for (const sx of [-1, 1]) {
    zone.parts.push(part(box(0.6, 0.06, len * 0.9), M4x(sx * (halfW + 0.34), y, 0.1), col));
    zone.parts.push(part(box(0.6, 0.3, 0.06), M4x(sx * (halfW + 0.34), y - 0.12, len / 2 - 0.25), col)); // 前挡泥板
    zone.parts.push(part(box(0.6, 0.3, 0.06), M4x(sx * (halfW + 0.34), y - 0.12, -len / 2 + 0.25), col));
  }
}

// 发动机舱格栅与排气(并入 hullTop / hullRear)
function engineDeck(zoneTop, zoneRear, w, y, zC, col) {
  for (let i = 0; i < 4; i++)
    zoneTop.parts.push(part(box(w * 0.72, 0.05, 0.16), M4x(0, y + 0.02, zC + 0.55 - i * 0.38), [0.1, 0.1, 0.1]));
  for (const sx of [-1, 1])
    zoneRear.parts.push(part(cyl(0.09, 0.09, 0.5, 8), M4x(sx * w * 0.3, y - 0.32, zC - 0.9, 0.25, 0, 0), [0.14, 0.13, 0.12]));
  for (const sx of [-1, 1])                                                        // 加油口盖×2
    zoneTop.parts.push(part(cyl(0.09, 0.1, 0.06, 8), M4x(sx * w * 0.33, y + 0.05, zC - 0.25), [0.24, 0.25, 0.27]));
}

// 车灯/工具等小件(并入 hullSide)
function hullKit(zone, w, y, z, col) {
  for (const sx of [-1, 1]) {
    zone.parts.push(part(cyl(0.10, 0.10, 0.14, 8), M4x(sx * (w / 2 - 0.55), y - 0.12, z + 0.10, Math.PI / 2, 0, 0), [0.55, 0.52, 0.4]));   // 车灯(首上顶前角, 朝前安装——勿悬在侧板上缘)
    zone.parts.push(part(box(0.34, 0.2, 0.5), M4x(sx * (w / 2 + 0.05), y - 0.45, -z * 0.5), col));
    zone.parts.push(part(cyl(0.03, 0.03, 0.8, 6), M4x(sx * (w / 2 + 0.09), y - 0.75, z * 0.2, Math.PI / 2, 0, 0), [0.3, 0.28, 0.22]));   // 撬棍
  }
}

/* ============ V3 细节包: 观察件/工具/储物/炮塔舱盖等通用小件 ============ */
// 车长指挥塔: 塔体 + 观察缝带 + 舱盖 + 塔顶潜望镜(s=放大倍率)
function cupola(tRoof, x, y, z, col, s = 1) {
  tRoof.parts.push(part(cyl(0.33 * s, 0.36 * s, 0.22 * s, 10), M4x(x, y + 0.11 * s, z), col));
  tRoof.parts.push(part(cyl(0.375 * s, 0.375 * s, 0.07 * s, 10), M4x(x, y + 0.13 * s, z), DARK));                      // 观察缝带
  tRoof.parts.push(part(cyl(0.31 * s, 0.31 * s, 0.05 * s, 10), M4x(x + 0.07 * s, y + 0.235 * s, z + 0.03 * s, 0, 0.35, 0), col)); // 舱盖
  tRoof.parts.push(part(box(0.12 * s, 0.08 * s, 0.18 * s), M4x(x - 0.28 * s, y + 0.26 * s, z + 0.1 * s), DARK));        // 潜望镜
}

// 首上细节: 驾驶员潜望镜/观察缝 + 航向机枪球座 + 备用履带(并入 glacis)
// yTop/zTop=首上顶边(与顶板交点), t=沿坡面向下距离, dy=沿板面法线外移
function glacisKit(zone, w, yTop, zTop, ga, col, mg) {
  const cg = Math.cos(ga), sg = Math.sin(ga);
  const surf = (t, x, dy) => [x, yTop - cg * t + sg * dy, zTop + sg * t + cg * dy];
  let p;
  zone.parts.push(part(box(0.3, 0.13, 0.3), M4x(-w * 0.2, yTop + 0.1, zTop - 0.5), col));            // 驾驶员潜望镜
  p = surf(0.3, -w * 0.2, 0.05);
  zone.parts.push(part(box(0.24, 0.1, 0.05), M4x(p[0], p[1], p[2], -ga, 0, 0), DARK));               // 观察缝
  p = surf(0.55, w * 0.26, 0.05);
  zone.parts.push(part(sphere(0.12, 8), M4x(p[0], p[1], p[2]), DARK));                               // 航向机枪球座
  if (mg) zone.parts.push(part(cyl(0.04, 0.04, 0.45, 6),
    M4x(w * 0.26, yTop - cg * 0.55 + sg * 0.16, zTop + sg * 0.55 + cg * 0.16 + 0.14, Math.PI / 2 - 0.25, 0, 0), GUN_C));
  p = surf(0.75, 0.02, 0.1);
  zone.parts.push(part(box(0.42, 0.07, 0.8), M4x(p[0], p[1], p[2], -ga, 0.05, 0), TRACK_C));         // 备用履带×2
  p = surf(0.95, w * 0.3, 0.1);
  zone.parts.push(part(box(0.42, 0.07, 0.8), M4x(p[0], p[1], p[2], -ga, -0.04, 0), TRACK_C));
}

// 尾部细节: 消音排气筒×2+尾管 + 储物箱 + 拖钩×2 + 天线(并入 hullRear)
function rearKit(zone, w, y, h, zR, col) {
  for (const sx of [-1, 1]) {
    zone.parts.push(part(cyl(0.11, 0.11, 0.72, 8), M4x(sx * w * 0.27, y + h * 0.12, zR - 0.22, 0, 0, Math.PI / 2), [0.17, 0.16, 0.14]));
    zone.parts.push(part(cyl(0.055, 0.055, 0.34, 6), M4x(sx * w * 0.44, y + h * 0.28, zR - 0.2), [0.15, 0.14, 0.13]));
  }
  zone.parts.push(part(box(0.92, 0.38, 0.26), M4x(-w * 0.18, y - h * 0.18, zR - 0.14), col));        // 储物箱
  for (const sx of [-1, 1])
    zone.parts.push(part(cyl(0.045, 0.045, 0.24, 6), M4x(sx * w * 0.3, y - h * 0.3, zR + 0.08, Math.PI / 2, 0, 0), STEEL));  // 拖钩
  zone.parts.push(part(cyl(0.014, 0.02, 1.35, 5), M4x(w * 0.38, y + h / 2 + 0.62, zR + 0.35, 0.1, 0, 0.06), DARK));          // 天线
}

// 炮塔顶细节: 通风罩 + 装填手舱盖 + 前部潜望镜对 + 起吊环(方塔加手枪口)
function turretKit(tRoof, tSide, A, col) {
  tRoof.parts.push(part(sphereSeg(0.16, 8, 5, 0, Math.PI * 2), M4x(A.boxK ? -A.hw * 0.3 : 0, A.roofY + 0.04, -A.hl * 0.45), col));
  tRoof.parts.push(part(cyl(0.2, 0.21, 0.05, 10), M4x(A.hw * 0.5, A.roofY + 0.02, A.hl * 0.15), col));               // 装填手舱盖
  for (const sx of [-1, 1])
    tRoof.parts.push(part(box(0.15, 0.09, 0.2), M4x(sx * A.hw * 0.35, A.roofY + 0.08, A.hl * 0.52, -0.15, 0, 0), col));  // 潜望镜对
  for (const sx of [-1, 1])
    tRoof.parts.push(part(cyl(0.032, 0.032, 0.16, 6), M4x(sx * A.hw * 0.68, A.roofY + 0.08, A.hl * 0.2, 0, 0, sx * 0.9), STEEL));  // 起吊环
  if (A.boxK) for (const sx of [-1, 1])
    tSide.parts.push(part(cyl(0.055, 0.055, 0.04, 8), M4x(sx * (A.hw + 0.1), A.th * 0.55, -A.hl * 0.25, 0, 0, Math.PI / 2), DARK));  // 手枪口
}

/* ============ 火炮(套管+制退器) ============ */
function buildGun(pivot, r, len, col, brake, evac) {
  const gun = N('gun', { translation: pivot });
  const barrel = N('barrel', { extras: { zone: 'gun', armor: 0 } });
  barrel.parts.push(part(cyl(r * 1.45, r * 1.6, 0.55, 10), M4x(0, 0, 0.24, Math.PI / 2, 0, 0), col));          // 防危板/套管
  barrel.parts.push(part(cyl(r * 1.7, r * 1.8, 0.26, 10), M4x(0, 0, 0.62, Math.PI / 2, 0, 0), CANVAS));        // 炮根蒙布
  barrel.parts.push(part(cyl(r, r, len - 0.5, 10), M4x(0, 0, len / 2 + 0.2, Math.PI / 2, 0, 0), col));
  if (evac) barrel.parts.push(part(cyl(r * 1.4, r * 1.4, len * 0.18, 10), M4x(0, 0, len * 0.58, Math.PI / 2, 0, 0), col));   // 抽烟装置
  if (brake) {
    barrel.parts.push(part(cyl(r * 1.55, r * 1.95, 0.20, 10), M4x(0, 0, len - 0.34, Math.PI / 2, 0, 0), col)); // 制退器前段(外挑)
    barrel.parts.push(part(cyl(r * 1.30, r * 1.55, 0.14, 10), M4x(0, 0, len - 0.16, Math.PI / 2, 0, 0), col)); // 锥形过渡
    barrel.parts.push(part(cyl(r, r, 0.10, 8), M4x(0, 0, len + 0.02, Math.PI / 2, 0, 0), col));               // 炮口
  }
  const muzzle = N('muzzle', { translation: [0, 0, len + 0.1] });
  gun.children.push(barrel, muzzle);
  return gun;
}


function buildHellcat() {
  const C = OLIVE;
  const root = N('hellcat', { extras: { type: 'hellcat' } });
  const tracks = Z('tracks', 10);
  runningGear(root, tracks, 1.02, 5, 0.44, 5.6, 0.72, 0, C);
  root.children.push(tracks);

  // M18 史实小车体: 全长 5.2m(旧 6.2 偏大), 车体顶面 ~1.2m——低矮是地狱猫的立身之本
  const hw = 1.16, hy = 0.84, hl = 5.2, sh = 0.62;
  const hullSide = Z('hullSide', 13);   // 薄甲: 侧面 13mm
  hullSide.parts.push(part(box(0.14, sh, hl), M4x(-hw, hy, 0), C));
  hullSide.parts.push(part(box(0.14, sh, hl), M4x(hw, hy, 0), C));
  hullSide.parts.push(part(box(0.14, 0.36, 1.4), M4x(-hw + 0.08, hy + sh / 2 + 0.14, 1.4, 0, 0.5, 0), C));  // 前侧斜
  hullSide.parts.push(part(box(0.14, 0.36, 1.4), M4x(hw - 0.08, hy + sh / 2 + 0.14, 1.4, 0, -0.5, 0), C));
  fenders(hullSide, hw, hy + sh / 2 + 0.04, 5.0, C);
  root.children.push(hullSide);

  const glacis = Z('glacis', 25);       // 25mm@47°
  glacis.parts.push(part(box(2.26, 0.65 / Math.cos(0.82), 0.16), M4x(0, hy + sh / 2 - 0.325, hl / 2 - 0.26 - Math.tan(0.82) * 0.325, -0.82, 0, 0), C));
  root.children.push(glacis);
  const lower = Z('lowerPlate', 19);
  lower.parts.push(part(box(2.26, sh * 0.72, 0.16), M4x(0, hy - sh * 0.12, hl / 2 - 0.02, -0.3, 0, 0), C));
  root.children.push(lower);
  const rear = Z('hullRear', 13);
  rear.parts.push(part(box(2.36, sh, 0.14), M4x(0, hy, -hl / 2 + 0.02, 0.3, 0, 0), C));
  engineDeck(rear, rear, 2.36, hy + sh / 2, -hl / 2 + 0.9, C);   // 排气并入尾部
  root.children.push(rear);
  const top = Z('hullTop', 10);
  top.parts.push(part(box(2.36, 0.1, hl - 1.15), M4x(0, hy + sh / 2 + 0.05, -0.575), C));
  root.children.push(top);

  // 后置敞篷炮塔(M18 史实开顶): 矮篮墙 + 大炮盾 + 尾部配重箱, 无顶盖——俯射会掉进战斗室打车体顶
  const deckY = hy + sh / 2 + 0.12;
  const turret = N('turret', { translation: [0, deckY, -0.5] });
  const tb = 0.09, th = 0.62, tw = 1.62, tl = 1.9;   // 篮墙: 板厚/墙高/篮宽/篮长
  const tFront = Z('turretFront', 25);
  tFront.parts.push(part(box(tw, th * 0.7, tb), M4x(0, th * 0.35, tl / 2 - 0.05), C));   // 前矮墙(藏在大炮盾后)
  turret.children.push(tFront);
  const tSide = Z('turretSide', 12);
  for (const sx of [-1, 1]) tSide.parts.push(part(box(tb, th, tl), M4x(sx * (tw / 2 - 0.04), th / 2, 0), C));
  tSide.parts.push(part(cyl(0.05, 0.05, 0.4, 8), M4x(tw / 2 - 0.1, th + 0.03, 0.2, 0, 0, Math.PI / 2), DARK));  // 篮沿工具筒
  turret.children.push(tSide);
  const tRear = Z('turretRear', 12);   // 尾部配重箱(M18 显著特征)
  tRear.parts.push(part(box(tw * 0.94, th * 0.8, 0.55), M4x(0, th * 0.4, -tl / 2 - 0.26), C));
  tRear.parts.push(part(box(tb, th, 0.55), M4x(0, th / 2, -tl / 2 + 0.25), C));
  turret.children.push(tRear);
  const tRoof = Z('turretRoof', 10);   // 敞篷无顶: 只留尾部储物筐小平台(小面积俯射命中区)
  tRoof.parts.push(part(box(tw * 0.7, 0.14, 0.5), M4x(0, th * 0.82, -tl / 2 - 0.28), DARK));
  turret.children.push(tRoof);
  const mantlet = Z('mantlet', 90);    // 大炮盾(M18 标志)
  mantlet.parts.push(part(box(1.04, 0.82, 0.16), M4x(0, th * 0.6, tl / 2 + 0.06), C));
  mantlet.parts.push(part(cyl(0.3, 0.3, 0.32, 12), M4x(0, th * 0.6, tl / 2 + 0.16, Math.PI / 2, 0, 0), C));
  turret.children.push(mantlet);
  turret.children.push(buildGun([0, th * 0.6, tl / 2 + 0.22], 0.068, 3.3, GUN_C, true));
  root.children.push(turret);
  return root;
}


/* ============ 二战坦克库: 通用参数化生成器 ============ */
const NATION_COLOR = {
  GER: [0.33, 0.34, 0.36], USSR: [0.30, 0.33, 0.22], USA: [0.34, 0.35, 0.23],
  UK: [0.35, 0.33, 0.24], FRA: [0.36, 0.35, 0.30], JPN: [0.45, 0.42, 0.30], CHN: [0.29, 0.32, 0.25],
  RUS: [0.33, 0.35, 0.30], ISR: [0.36, 0.33, 0.26], SWE: [0.38, 0.40, 0.36], KOR: [0.34, 0.36, 0.32]
};

/* 车体/炮塔/装甲/行走机构 全参数化; 数值为史实量级(公开史实, 非任何游戏数据) */
function buildRosterTank(T) {
  const C = NATION_COLOR[T.nation];
  const root = N(T.type, { extras: { type: T.type } });

  // 履带行走机构
  const tracks = Z('tracks', 20);
  runningGear(root, tracks, T.hw + 0.16, T.wheels, T.wr, T.tl, T.th || 0.84, T.interleave || 0, C);
  root.children.push(tracks);

  const H = T.hull;
  const hullSide = Z('hullSide', T.armor.side);
  for (const sx of [-1, 1]) hullSide.parts.push(part(box(0.18, H.h, H.l), M4x(sx * H.w / 2, H.y, 0), C));
  // 首上侧斜甲(车头两侧切角): 补侧板与首上板(0.94w 窄板)间的楔形 —— 消"车头收缩"台阶(Sherman builder 同款)
  for (const sx of [-1, 1])
    hullSide.parts.push(part(box(0.16, H.h * 0.92, 1.15), M4x(sx * (H.w / 2 - 0.10), H.y + H.h * 0.04, H.l / 2 - 0.38, 0, 0, sx * 0.5), C));
  if (T.skirts) for (const sx of [-1, 1]) hullSide.parts.push(part(box(0.05, 0.6, H.l * 0.7), M4x(sx * (H.w / 2 + 0.38), H.y - 0.2, 0.1), C));
  fenders(hullSide, H.w / 2, H.y + H.h / 2 + 0.05, H.l * 0.92, C);
  hullKit(hullSide, H.w, H.y + H.h / 2 + 0.2, H.l / 2 - 0.15, C);
  if (T.sponson) {   // M3 李式: 右前侧向 75 炮廓
    hullSide.parts.push(part(box(1.2, 0.8, H.w * 0.9), M4x(H.w * 0.42, H.y + H.h * 0.55, H.l * 0.22), C));
    hullSide.parts.push(part(cyl(0.075, 0.075, 1.5, 8), M4x(H.w * 0.95, H.y + H.h * 0.55, H.l * 0.22, 0, 0, Math.PI / 2), GUN_C));
  }
  root.children.push(hullSide);

  const glacis = Z('glacis', T.armor.glacis);
  // 首上: 下缘锚在车头线(不再向前捅出车外), 上缘向后收; 垂高封顶不触地(大倾角车的老毛病)
  const glEff = Math.min(T.gl, H.y + H.h / 2 - 0.55);
  const glRun = Math.tan(T.ga) * glEff;
  if (T.pike) {
    // 楔形首上(尖鼻子): 左右两块半宽板向内收角, 棱线在车头前端(IS-3 特征)
    for (const sx of [-1, 1])
      glacis.parts.push(part(box(H.w * 0.55, glEff / Math.cos(T.ga), 0.2),
        M4x(sx * H.w * 0.24, H.y + H.h / 2 - glEff / 2, H.l / 2 - 0.3 - glRun / 2, T.ga, sx * 0.38, 0), C));
  } else {
    glacis.parts.push(part(box(H.w * 0.94, glEff / Math.cos(T.ga), 0.2),
      M4x(0, H.y + H.h / 2 - glEff / 2, H.l / 2 - 0.3 - glRun / 2, -T.ga, 0, 0), C));
  }
  glacisKit(glacis, H.w, H.y + H.h / 2, H.l / 2 - 0.3 - glRun, T.ga, C, T.turret !== 'casemate');   // V3 首上细节(锚到顶边)
  if (T.hullGun) {                                                                          // 车体炮(B1 Bis 75mm)
    const gy = H.y + H.h / 2 - Math.cos(T.ga) * T.gl * 0.45, gz = H.l / 2 + Math.sin(T.ga) * T.gl * 0.45;
    glacis.parts.push(part(box(0.52, 0.62, 0.5), M4x(H.w * 0.22, gy, gz + 0.12, -T.ga, 0, 0), C));
    glacis.parts.push(part(cyl(0.075, 0.08, 0.9, 10), M4x(H.w * 0.22, gy, gz + 0.55, Math.PI / 2 - T.ga, 0, 0), GUN_C));
  }
  root.children.push(glacis);
  const lower = Z('lowerPlate', T.armor.lower);
  lower.parts.push(part(box(H.w * 0.94, H.h * 0.75, 0.18), M4x(0, H.y - H.h * 0.12, H.l / 2 - 0.03, -0.22, 0, 0), C));
  root.children.push(lower);
  const rear = Z('hullRear', T.armor.rear);
  rear.parts.push(part(box(H.w, H.h, 0.18), M4x(0, H.y, -H.l / 2 + 0.02, 0.15, 0, 0), C));
  rearKit(rear, H.w, H.y, H.h, -H.l / 2, C);                                                  // V3 尾部细节
  root.children.push(rear);
  const top = Z('hullTop', T.armor.top);
  const deckCut = T.pike ? 0.35 : glRun + 0.45;   // 顶板前缘收到首上顶边(不再悬空探出)
  top.parts.push(part(box(H.w, 0.12, H.l - deckCut), M4x(0, H.y + H.h / 2 + 0.05, -deckCut / 2), C));
  if (!T.pike && !T.openCab)   // 驾驶员舱盖(首上顶左前, T-54/潘兴系标志件)
    top.parts.push(part(cyl(0.30, 0.33, 0.09, 10), M4x(-H.w * 0.27, H.y + H.h / 2 + 0.11, -0.25), C));
  engineDeck(top, rear, H.w, H.y + H.h / 2 + 0.07, -H.l / 2 + 1.2, C);
  root.children.push(top);

  const gun = { r: T.gr || 0.075, len: T.gl2, brake: T.brake !== false, evac: !!T.evac };
  if (T.turret === 'casemate') {
    // 固定战斗室(V2拟物: 三突同款六棱截面 — 内倾侧壁 + 后仰梯形正/后壁), openCab 敞篷不封顶
    const cy = H.y + H.h / 2, cz = T.casZ || 0;
    const casH = T.casH, splay = T.casSplay || 0.16, tilt = T.casA || 0.35;
    const fZ = H.l / 2 - 0.45 + cz, casL = T.casL || 2.4, rZ = fZ - casL;
    const wBot = H.w * 0.5, wTop = wBot - Math.tan(splay) * casH;
    const fpShape = new THREE.Shape();   // 梯形截面(正/后壁共用, 顶边收窄对齐内倾侧壁)
    fpShape.moveTo(-wBot, 0); fpShape.lineTo(wBot, 0); fpShape.lineTo(wTop, casH); fpShape.lineTo(-wTop, casH); fpShape.closePath();
    const fpGeo = new THREE.ExtrudeGeometry(fpShape, { depth: 0.14, bevelEnabled: false });
    fpGeo.translate(0, 0, -0.07);
    const mantlet = Z('mantlet', T.armor.mantlet);
    mantlet.parts.push(part(fpGeo, M4x(0, cy, fZ, -tilt, 0, 0), C));   // 后仰梯形正面板
    const gunY = cy + casH * 0.6;
    const faceZ = fZ + 0.07 - Math.tan(tilt) * casH * 0.6;             // 枪膛高处正面板前表面
    if (T.mantletBlob) {
      mantlet.parts.push(part(sphere(0.55, 10), M4x(0, cy + casH * 0.55, faceZ + 0.08, 0, Math.PI / 2, 0).multiply(new THREE.Matrix4().makeScale(1, 0.95, 0.78)), C));   // 铸造炮盾(ISU-152/SU-100)
    } else {
      mantlet.parts.push(part(box(0.58, 0.46, 0.38), M4x(0, gunY, faceZ + 0.16, -tilt, 0, 0), C));   // 防盾箱(猎豹/SU-85)
    }
    root.children.push(mantlet);
    const casS = Z('turretSide', T.armor.turretSide);
    for (const sx of [-1, 1])
      casS.parts.push(part(box(0.16, casH / Math.cos(splay), casL),
        M4x(sx * (wBot - Math.tan(splay) * casH / 2 - 0.01), cy + casH / 2, fZ - casL / 2, 0, 0, sx * splay), C));
    casS.parts.push(part(fpGeo, M4x(0, cy, rZ, 0, Math.PI, 0), C));   // 后壁
    root.children.push(casS);
    const casT = Z('turretRoof', T.armor.top);
    if (T.openCab) {
      // 敞篷战斗室(黄蜂/野蜂/牧师史实开顶): 无顶板——俯射掉进战斗室打车体顶; 只留防水布卷+通风罩+天线
      casT.parts.push(part(cyl(0.055, 0.055, casL * 0.9, 8), M4x(0, cy + casH + 0.05, fZ - casL * 0.55, 0, 0, Math.PI / 2), CANVAS));  // 后防水布卷
      casT.parts.push(part(sphereSeg(0.13, 8, 5, 0, Math.PI * 2), M4x(-H.w * 0.18, cy + casH + 0.12, fZ - casL * 0.8), C));            // 通风罩
      casT.parts.push(part(cyl(0.014, 0.02, 1.3, 5), M4x(H.w * 0.32, cy + casH + 0.6, fZ - casL * 0.7, 0.08, 0, 0.05), DARK));         // 天线
    } else {
      casT.parts.push(part(box(wTop * 2 - 0.06, 0.12, casL + 0.18), M4x(0, cy + casH + 0.05, fZ - casL / 2 - 0.03), C));
      if (T.nation === 'GER') cupola(casT, -H.w * 0.18, cy + casH + 0.11, rZ + 0.4, C, 0.95);                     // 德系: 鼓形车长塔
      else casT.parts.push(part(cyl(0.26, 0.28, 0.06, 10), M4x(-H.w * 0.18, cy + casH + 0.12, rZ + 0.45), C));    // 苏系: 平舱盖
      casT.parts.push(part(cyl(0.2, 0.22, 0.05, 10), M4x(H.w * 0.2, cy + casH + 0.1, fZ - casL * 0.35), C));      // 装填手舱盖
      casT.parts.push(part(sphereSeg(0.13, 8, 5, 0, Math.PI * 2), M4x(0, cy + casH + 0.14, fZ - casL * 0.75), C));  // 通风罩
      casT.parts.push(part(cyl(0.014, 0.02, 1.3, 5), M4x(H.w * 0.32, cy + casH + 0.6, fZ - casL * 0.6, 0.08, 0, 0.05), DARK));  // 天线
    }
    root.children.push(casT);
    root.children.push(buildGun([0, gunY, faceZ + 0.34], gun.r, gun.len, GUN_C, gun.brake, gun.evac));   // 枢轴贴防盾面(炮根不悬空)
  } else {
    // 旋转炮塔: cyl(铸造圆塔) / box(方塔) / open(敞篷圆塔)
    const cy = H.y + H.h / 2 + 0.04;
    const TR = T.turret;
    const turret = N('turret', { translation: [0, cy, TR.z || 0.2] });
    const ty = TR.th / 2;
    const tFront = Z('turretFront', T.armor.turretFront);
    const tSide = Z('turretSide', T.armor.turretSide);
    const tRear = Z('turretRear', T.armor.turretRear || T.armor.turretSide);
    const tRoof = Z('turretRoof', T.armor.top);
    if (TR.kind === 'dome') {
      // 铸造圆炮塔(59式/IS-3/T-44/百人队长/V2拟物): 车床曲面轮廓(环座→最宽→弧形收顶),
      // LatheGeometry 分扇区成型: 前=炮塔正面, 侧=侧面, 后=炮塔尾部(phi=0 朝 +Z 车头)
      // 剖面保持满宽到 60% 高再收顶(T-54 系塔基座近圆柱, 非半球一律内收); flatFront=塔前竖板(防盾安装面)
      const rr = TR.r;
      const prof = [
        [rr * 0.88, 0], [rr * 1.00, TR.th * 0.10], [rr * 1.04, TR.th * 0.26], [rr * 1.03, TR.th * 0.44],
        [rr * 1.00, TR.th * 0.60], [rr * 0.92, TR.th * 0.72], [rr * 0.76, TR.th * 0.83], [rr * 0.46, TR.th * 0.92], [rr * 0.01, TR.th * 0.97]
      ].map(p => new THREE.Vector2(p[0], p[1]));
      const sec = (zone, a0, len) => zone.parts.push(part(new THREE.LatheGeometry(prof, 10, a0, len), M4x(0, 0, 0), C));
      sec(tFront, -1.05, 2.10);
      sec(tSide, 1.05, 1.34); sec(tSide, -2.39, 1.34);
      sec(tRear, 2.39, 1.50);
      if (TR.flatFront) tFront.parts.push(part(box(rr * 1.30, TR.th * 0.62, 0.16), M4x(0, TR.th * 0.42, rr * 0.86), C));   // 塔前竖板(T-54A 防盾安装面)
      cupola(tRoof, -rr * 0.40, TR.th * 0.84, -rr * 0.25, C, 0.9);                                       // 弧顶上指挥塔(左后)
      turretKit(tRoof, tSide, { hw: rr * 0.52, hl: rr * 0.60, roofY: TR.th * 0.86, boxK: false }, C);
      if (TR.bustle) tRear.parts.push(part(box(rr * 1.15, TR.th * 0.42, 0.55), M4x(0, TR.th * 0.10, -rr * 0.92), C));
    } else if (TR.kind === 'hex') {
      // T-34/76 式六棱炮塔(V2拟物): 底宽顶窄锥台六棱 + 前斜面 + 圆弧尾舱(带手枪口)
      tSide.parts.push(part(cyl(TR.r * 0.90, TR.r * 1.10, TR.th, 6), M4x(0, ty, 0, 0, Math.PI / 6, 0), C));
      tFront.parts.push(part(box(TR.r * 1.16, TR.th * 0.92, 0.20), M4x(0, ty - 0.02, TR.r * 0.64, -0.16, 0, 0), C));
      tRear.parts.push(part(cyl(TR.r * 0.52, TR.r * 0.52, TR.r * 1.15, 10), M4x(0, ty - 0.03, -TR.r * 0.92, 0, 0, Math.PI / 2), C));
      tRear.parts.push(part(cyl(0.06, 0.06, 0.12, 8), M4x(0, ty - TR.th * 0.16, -TR.r * 1.50, Math.PI / 2, 0, 0), DARK));  // 手枪口
      tRoof.parts.push(part(cyl(TR.r * 0.58, TR.r * 0.88, 0.14, 6), M4x(0, TR.th + 0.02, 0, 0, Math.PI / 6, 0), C));
      cupola(tRoof, TR.r * 0.30, TR.th + 0.10, -0.1, C, 0.85);
      turretKit(tRoof, tSide, { hw: TR.r * 0.58, hl: TR.r * 0.62, roofY: TR.th + 0.10, boxK: false }, C);
      tRoof.parts.push(part(box(0.6, 0.06, 0.44), M4x(-TR.r * 0.3, TR.th + 0.10, 0.2), C));   // 双开舱门(放平)
    } else if (TR.kind === 'wedge') {
      // 楔形焊接炮塔(ZTZ-99 系史照): 底宽顶窄的楔形截面(侧壁内倾) + 整体前倾首板 + 尾舱
      // —— 替代 generic box+圆柱头(99 的塔是"三角形楔子", 不是方盒)
      const tw = TR.w, tl = TR.l, tt = TR.th, inset = TR.inset || 0.26;
      for (const sx of [-1, 1])
        tSide.parts.push(part(box(0.16, tt, tl * 0.96), M4x(sx * (tw / 2 - inset / 2), ty, 0, 0, 0, sx * Math.atan2(inset, tt)), C));
      tFront.parts.push(part(box(tw - inset * 0.6, tt * 1.06, 0.2), M4x(0, ty + 0.02, tl / 2 - 0.05, -0.30, 0, 0), C));
      tRear.parts.push(part(box(tw - inset, tt * 0.9, 0.16), M4x(0, ty - 0.02, -tl / 2 + 0.03, 0.12, 0, 0), C));
      if (TR.bustle !== false) tRear.parts.push(part(box(tw * 0.76, tt * 0.72, 0.66), M4x(0, ty - 0.04, -tl / 2 - 0.28), C));
      tRoof.parts.push(part(box(tw - inset - 0.06, 0.1, tl - 0.08), M4x(0, tt + 0.05, 0), C));
      cupola(tRoof, tw * 0.22, tt + 0.10, -tl * 0.28, C);                                        // 楔形塔自带车长塔(勿依赖下方 else)
      turretKit(tRoof, tSide, { hw: tw * 0.42, hl: tl * 0.40, roofY: tt + 0.10, boxK: false }, C);
    } else if (TR.kind === 'osc') {
      // 摇摆炮塔(AMX-13/AMX-50 家族): 低矮托架 + 大倾角楔形上塔体
      const tw = TR.w, tl = TR.l;
      tSide.parts.push(part(box(tw * 0.86, TR.th * 0.32, tl * 0.92), M4x(0, TR.th * 0.16, 0), C));            // 下托架
      tFront.parts.push(part(box(tw, TR.th * 0.8, 0.2), M4x(0, TR.th * 0.52, tl * 0.36, -0.95, 0, 0), C));    // 大倾角塔面
      tSide.parts.push(part(box(0.14, TR.th * 0.55, tl * 0.88), M4x(-tw / 2, TR.th * 0.58, 0, 0, 0, 0.14), C));
      tSide.parts.push(part(box(0.14, TR.th * 0.55, tl * 0.88), M4x(tw / 2, TR.th * 0.58, 0, 0, 0, -0.14), C));
      tRear.parts.push(part(box(tw * 0.92, TR.th * 0.55, 0.18), M4x(0, TR.th * 0.68, -tl / 2 + 0.06, 0.3, 0, 0), C));
      tRoof.parts.push(part(box(tw * 0.78, 0.08, tl * 0.6), M4x(0, TR.th * 0.86, -tl * 0.08), C));
    } else if (TR.kind === 'cyl' || TR.kind === 'open') {
      tFront.parts.push(part(cyl(TR.r * 0.90, TR.r, TR.th, 16), M4x(0, ty, 0), C));   // 微收顶锥度塔壁
      if (TR.bustle) tFront.parts.push(part(box(TR.r * 1.3, TR.th * 0.7, 0.8), M4x(0, ty, -TR.r - 0.35), C));
      tSide.parts.push(part(cyl(TR.r * 0.96, TR.r, 0.06, 16), M4x(0, TR.th + 0.02, 0), C));
      tRear.parts.push(part(box(TR.r * 1.4, TR.th * 0.6, 0.2), M4x(0, ty - 0.06, -TR.r + 0.05), C));
      if (TR.kind === 'cyl') {
        tRoof.parts.push(part(cyl(TR.r * 0.95, TR.r * 0.95, 0.08, 16), M4x(0, TR.th + 0.04, 0), C));
        tRoof.parts.push(part(cyl(TR.r * 0.45, TR.r * 0.88, TR.th * 0.26, 16), M4x(0, TR.th + 0.06, 0), C));   // 圆肩弧顶
      }
      else tRoof.parts.push(part(cyl(TR.r * 0.5, TR.r * 0.5, 0.12, 10), M4x(0, TR.th + 0.05, 0.1), C));  // 敞篷: 后部小指挥塔
    } else {  // box
      const tw = TR.w, tl = TR.l;
      if (TR.roundFront) tFront.parts.push(part(cyl(0.5, 0.5, tw * 1.04, 12),                            // 虎 I 圆弧塔面
        M4x(0, ty, tl / 2 - 0.3, 0, 0, Math.PI / 2).multiply(new THREE.Matrix4().makeScale(TR.th * 1.02, 1, tw * 0.5)), C));
      else if (TR.slopeFront) tFront.parts.push(part(box(tw, TR.th * 1.08, 0.2), M4x(0, ty, tl / 2 + 0.05, -0.42, 0, 0), C));  // 虎 II 龟壳斜面
      else tFront.parts.push(part(box(tw, TR.th, 0.2), M4x(0, ty, tl / 2 - 0.06), C));
      if (TR.bustle) tFront.parts.push(part(box(tw * 0.8, TR.th * 0.8, 0.8), M4x(0, ty, -tl / 2 - 0.4), C));
      tSide.parts.push(part(box(0.16, TR.th, tl), M4x(-tw / 2, ty, 0), C));
      tSide.parts.push(part(box(0.16, TR.th, tl), M4x(tw / 2, ty, 0), C));
      tRear.parts.push(part(box(tw, TR.th, 0.16), M4x(0, ty, -tl / 2 + 0.04), C));
      tRoof.parts.push(part(box(tw - 0.1, 0.1, tl - 0.1), M4x(0, TR.th + 0.05, 0), C));
    }
    if (TR.kind === 'open') cupola(tRoof, 0, TR.th - 0.01, 0.1, C, 1.45);                    // 敞篷: 后指挥塔
    else if (TR.kind === 'cyl') {
      cupola(tRoof, TR.r * 0.45, TR.th + 0.11, -0.2, C);
      turretKit(tRoof, tSide, { hw: TR.r * 0.55, hl: TR.r * 0.9, roofY: TR.th + 0.11, boxK: false }, C);
    } else if (TR.kind === 'osc') {
      cupola(tRoof, TR.w * 0.25, TR.th * 0.9 - 0.02, -0.2, C, 0.85);
      turretKit(tRoof, tSide, { hw: TR.w * 0.4, hl: TR.l * 0.45, roofY: TR.th * 0.9 + 0.02, boxK: false }, C);
    } else if (TR.kind === 'box') {   // 仅方塔走默认: dome/hex/wedge 已在各自分支自带 cupola+turretKit,
      cupola(tRoof, TR.w * 0.25, TR.th + 0.1, -0.2, C);   // 漏进 else 会用未定义的 TR.w 建出 NaN 炮塔件(存量bug已修)
      turretKit(tRoof, tSide, { hw: TR.w / 2, hl: TR.l / 2, roofY: TR.th + 0.1, th: TR.th, boxK: true }, C);
    }
    const mantlet = Z('mantlet', T.armor.mantlet);
    if (T.mantletBlob) mantlet.parts.push(part(sphere(0.5, 10).scale ? new THREE.SphereGeometry(0.48, 10, 8) : null, M4x(0, ty + 0.02, (TR.l || TR.r * 2) / 2 - 0.05, 0, Math.PI / 2, 0).multiply(new THREE.Matrix4().makeScale(1, 0.9, 0.8)), C));  // 猪头炮盾(黑豹/三突)
    if (T.wedgeShield) for (const sx of [-1, 1])                                                         // 箭镞楔形炮盾(WZ-111)
      mantlet.parts.push(part(box(0.62, 0.74, 0.16), M4x(sx * 0.28, ty + 0.02, TR.r + 0.12, 0, sx * 0.5, 0), C));
    const mR = (TR.kind === 'box' || TR.kind === 'dome' || TR.kind === 'hex') ? null : TR.r * 0.45;
    if (mR) mantlet.parts.push(part(cyl(mR, mR, 0.32, 12), M4x(0, ty + 0.02, (TR.l || TR.r * 2) / 2 + 0.04, Math.PI / 2, 0, 0), C));
    else if (!T.mantletBlob && !T.wedgeShield) {
      const mw = TR.outerMantlet ? TR.w * 0.62 : 0.95, mh = TR.outerMantlet ? TR.th * 0.68 : 0.66;       // 四号外置炮盾
      const mz = TR.kind === 'hex' ? TR.r * 0.80 : (TR.l || TR.r * 2) / 2 + 0.08;
      mantlet.parts.push(part(box(mw, mh, 0.3), M4x(0, ty + 0.02, mz), C));
    }
    turret.children.push(tFront, tSide, tRear, tRoof, mantlet);
    const gunZ = (TR.kind === 'dome' || TR.kind === 'cyl' || TR.kind === 'open') ? TR.r + 0.08
      : TR.kind === 'hex' ? TR.r * 0.85
      : (TR.l || TR.r * 1.5) / 2 + 0.5;   // 枢轴贴防盾面(炮根不悬空)
    turret.children.push(buildGun([0, ty, gunZ], gun.r, gun.len, GUN_C, gun.brake, gun.evac));
    root.children.push(turret);
  }
  return root;
}

/* ============ 三号突击炮 Ausf.G 专属拟物(史照还原) ============
   通用 casemate 模板的"方盒战斗室"不符史实, 本车按史照重造:
   - 六棱截面战斗室: 侧壁内倾 + 后仰梯形正面板 + 梯形后壁(通用版是竖直方盒)
   - 猪头铸造防盾(Saukopf 圆角梯形挤出), 通用版是斜插球
   - StuK 40 L/48 不带炮口制退器(通用版默认双气室制退器, 史实三突没有)
   - 鼓形车长塔 / 装填手双开舱盖 / 车尾机枪圆盾 / 驾驶员潜望镜对 / 首上备用履带 / 4 段侧裙板
   装甲数值/分区/枢轴契约与 buildRosterTank 完全一致(引擎零改动) */
function buildStug3(T) {
  const C = NATION_COLOR[T.nation], A = T.armor;
  const root = N(T.type, { extras: { type: T.type } });

  /* ---- 行走机构(6 大直径负重轮 + 滚动履带纹理) ---- */
  const hw = T.hull.w / 2;
  const tracks = Z('tracks', 20);
  runningGear(root, tracks, hw + 0.16, T.wheels, T.wr, T.tl, T.th || 0.84, 0, C);
  tracks.trackTex = true;
  root.children.push(tracks);

  /* ---- 车体(Pz III 底盘): 近垂直首上 + 大倾角首下 ---- */
  const hl = T.hull.l, hy = T.hull.y, sh = T.hull.h, topY = hy + sh / 2;
  const hullSide = Z('hullSide', A.side);
  for (const sx of [-1, 1]) {
    hullSide.parts.push(part(box(0.18, sh, hl), M4x(sx * hw, hy, 0), C));
    for (let i = 0; i < 4; i++)   // 侧裙板(Schürzen): 4 段留缝吊挂, 微歪斜
      hullSide.parts.push(part(box(0.04, 0.62, 1.08), M4x(sx * (hw + 0.40), 1.24, 2.15 - i * 1.24, 0, (hash3(i, sx, 7) - 0.5) * 0.12, 0), C));
  }
  fenders(hullSide, hw, topY + 0.04, hl * 0.94, C);
  hullKit(hullSide, T.hull.w, topY + 0.18, hl / 2 - 0.2, C);
  root.children.push(hullSide);

  const glacis = Z('glacis', A.glacis);
  const gH = 0.72, gA = 0.14;
  glacis.parts.push(part(box(2.56, gH / Math.cos(gA), 0.18), M4x(0, topY - gH / 2, hl / 2 + 0.02, -gA, 0, 0), C));
  for (let i = 0; i < 3; i++)   // 首上备用履带(史照: 挂在车头)
    glacis.parts.push(part(box(0.44, 0.07, 0.8), M4x(-0.85 + i * 0.85, topY - gH * 0.45, hl / 2 + 0.16, -gA, (hash3(i, 3, 9) - 0.5) * 0.1, 0), TRACK_C));
  root.children.push(glacis);

  const lower = Z('lowerPlate', A.lower);
  lower.parts.push(part(box(2.56, 0.62, 0.18), M4x(0, topY - gH - 0.26, hl / 2 + 0.10, -0.5, 0, 0), C));
  root.children.push(lower);

  const rear = Z('hullRear', A.rear);
  rear.parts.push(part(box(2.72, sh, 0.18), M4x(0, hy, -hl / 2 + 0.02, 0.15, 0, 0), C));
  for (const sx of [-1, 1]) {   // 双消音筒 + 护板(史照车尾标志) + 拖钩
    rear.parts.push(part(cyl(0.13, 0.13, 0.8, 8), M4x(sx * 0.62, 1.72, -hl / 2 - 0.10, 0.15, 0, 0), [0.17, 0.16, 0.14]));
    rear.parts.push(part(box(0.36, 0.80, 0.05), M4x(sx * 0.62, 1.70, -hl / 2 - 0.18, 0.15, 0, 0), C));
    rear.parts.push(part(cyl(0.045, 0.045, 0.24, 6), M4x(sx * 0.8, hy - sh * 0.3, -hl / 2 + 0.08, Math.PI / 2, 0, 0), STEEL));
  }
  root.children.push(rear);

  const top = Z('hullTop', A.top);
  top.parts.push(part(box(2.72, 0.12, hl - 0.06), M4x(0, topY + 0.05, -0.03), C));   // 前缘露到首上顶边(战斗室前留甲面台阶)
  engineDeck(top, rear, 2.72, topY + 0.07, -hl / 2 + 1.15, C);
  root.children.push(top);

  /* ---- 战斗室: 六棱截面 ---- */
  const casH = 0.95, splay = 0.20, tilt = 0.12;
  const fZ = 2.52, casLen = 2.85, rZ = fZ - casLen;   // 底部前缘/后壁 z
  const wBot = 1.47, wTop = wBot - Math.tan(splay) * casH;

  const fpShape = new THREE.Shape();   // 梯形截面(前后壁共用, 顶边收窄对齐内倾侧壁)
  fpShape.moveTo(-wBot, 0); fpShape.lineTo(wBot, 0); fpShape.lineTo(wTop, casH); fpShape.lineTo(-wTop, casH); fpShape.closePath();
  const fpGeo = new THREE.ExtrudeGeometry(fpShape, { depth: 0.14, bevelEnabled: false });
  fpGeo.translate(0, 0, -0.07);

  glacis.parts.push(part(fpGeo, M4x(0, topY, fZ, -tilt, 0, 0), C));   // 正面梯形板(后仰)
  const pY = topY + casH * 0.78, pZ = fZ - Math.tan(tilt) * casH * 0.78 + 0.10;
  for (const sx of [-1.02, -0.78])   // 驾驶员潜望镜对(史照: 双潜望镜在火炮左侧)
    glacis.parts.push(part(box(0.14, 0.1, 0.16), M4x(sx, pY, pZ, -tilt, 0, 0), DARK));

  const casS = Z('turretSide', A.turretSide);
  for (const sx of [-1, 1])   // 侧壁内倾
    casS.parts.push(part(box(0.14, casH / Math.cos(splay), casLen),
      M4x(sx * (wBot - Math.tan(splay) * casH / 2 - 0.02), topY + casH / 2, fZ - casLen / 2, 0, 0, sx * splay), C));
  casS.parts.push(part(fpGeo, M4x(0, topY, rZ, 0, Math.PI, 0), C));   // 后壁(同梯形截面, 翻转朝后)
  root.children.push(casS);

  const roofY = topY + casH + 0.06;
  const casT = Z('turretRoof', A.top);
  casT.parts.push(part(box(2.56, 0.12, casLen + 0.18), M4x(0, roofY, fZ - casLen / 2 - 0.05), C));
  cupola(casT, -0.62, roofY + 0.06, rZ + 0.45, C, 1.05);              // 鼓形车长塔(左后)
  for (const sx of [-1, 1])   // 装填手双开舱盖(右前, 平放闭合一缝)
    casT.parts.push(part(box(0.34, 0.04, 0.62), M4x(0.60 + sx * 0.19, roofY + 0.05, fZ - 1.15, 0, 0, 0), DGRAY));
  casT.parts.push(part(sphereSeg(0.14, 8, 5, 0, Math.PI * 2), M4x(0.05, roofY + 0.08, fZ - 1.85), C));  // 通风罩
  casT.parts.push(part(cyl(0.27, 0.27, 0.05, 12), M4x(0.12, roofY + 0.14, rZ + 0.12, Math.PI / 2 - 0.25, 0, 0), C));    // 车尾机枪圆盾
  casT.parts.push(part(cyl(0.028, 0.028, 0.78, 6), M4x(0.12, roofY + 0.30, rZ + 0.02, -1.15, 0, 0), GUN_C));            // MG34 枪身
  casT.parts.push(part(cyl(0.014, 0.02, 1.4, 5), M4x(1.02, roofY + 0.72, rZ + 0.55, 0.06, 0, 0.05), DARK));             // 天线
  root.children.push(casT);

  /* ---- 猪头防盾(Saukopf 圆角梯形挤出) + StuK 40 L/48(无制退器) ---- */
  const gunY = topY + casH * 0.50, gunZ = fZ - Math.tan(tilt) * casH * 0.50 + 0.05;
  const mantlet = Z('mantlet', A.mantlet);
  const sk = new THREE.Shape();
  sk.moveTo(-0.52, -0.31); sk.lineTo(0.52, -0.31);
  sk.quadraticCurveTo(0.66, -0.31, 0.60, -0.19); sk.lineTo(0.38, 0.27);
  sk.quadraticCurveTo(0.34, 0.33, 0.26, 0.33); sk.lineTo(-0.26, 0.33);
  sk.quadraticCurveTo(-0.34, 0.33, -0.38, 0.27); sk.lineTo(-0.60, -0.19);
  sk.quadraticCurveTo(-0.66, -0.31, -0.52, -0.31);
  const skGeo = new THREE.ExtrudeGeometry(sk, { depth: 0.40, bevelEnabled: false });
  skGeo.translate(0, 0, -0.05);
  mantlet.parts.push(part(skGeo, M4x(0, gunY, gunZ, -tilt, 0, 0), C));
  mantlet.parts.push(part(cyl(0.15, 0.17, 0.44, 10), M4x(0, gunY, gunZ + 0.16, Math.PI / 2 - tilt, 0, 0), C));  // 防盾枪膛座
  root.children.push(mantlet);

  root.children.push(buildGun([0, gunY, gunZ + 0.30], 0.062, 3.1, GUN_C, false, false));
  return root;
}

/* ---------- 二战坦克库(26 辆新坦克 + 数值为史实量级) ---------- */
const ROSTER = [
  // 德国
  { type: 'pz3', nation: 'GER', hw: 1.36, wheels: 6, wr: 0.42, tl: 6.0, th: 0.86,
    hull: { l: 5.5, w: 2.72, h: 1.05, y: 1.28 }, gl: 1.5, ga: 0.26, gl2: 3.3,
    armor: { glacis: 50, lower: 50, side: 30, rear: 30, top: 16, turretFront: 50, turretSide: 30, turretRear: 30, mantlet: 60 },
    turret: { kind: 'box', w: 1.9, l: 2.0, th: 0.7 } },
  { type: 'pz4', nation: 'GER', hw: 1.38, wheels: 6, wr: 0.42, tl: 6.2, th: 0.86, skirts: true,
    hull: { l: 5.9, w: 2.76, h: 1.08, y: 1.30 }, gl: 1.5, ga: 0.18, gl2: 3.45,
    armor: { glacis: 50, lower: 50, side: 30, rear: 20, top: 16, turretFront: 50, turretSide: 30, turretRear: 30, mantlet: 60 },
    turret: { kind: 'box', w: 2.1, l: 2.2, th: 0.75, bustle: true, outerMantlet: true } },
  { type: 'panther', nation: 'GER', hw: 1.55, wheels: 7, wr: 0.40, tl: 6.9, th: 0.88, interleave: 0.30, skirts: true, mantletBlob: true,
    hull: { l: 6.9, w: 3.1, h: 1.1, y: 1.30 }, gl: 2.0, ga: 0.96, gl2: 4.4,
    armor: { glacis: 80, lower: 60, side: 40, rear: 40, top: 16, turretFront: 100, turretSide: 45, turretRear: 45, mantlet: 100 },
    turret: { kind: 'box', w: 2.0, l: 2.3, th: 0.75, bustle: true, z: 0.1 } },
  { type: 'tiger1', nation: 'GER', hw: 1.7, wheels: 8, wr: 0.40, tl: 7.0, th: 0.9, interleave: 0.28,
    hull: { l: 6.3, w: 3.4, h: 1.15, y: 1.34 }, gl: 1.8, ga: 0.16, gl2: 4.3, gr: 0.088,
    armor: { glacis: 100, lower: 100, side: 80, rear: 80, top: 25, turretFront: 100, turretSide: 80, turretRear: 80, mantlet: 120 },
    turret: { kind: 'box', w: 2.3, l: 2.5, th: 0.78, bustle: true, z: 0.15, roundFront: true } },
  { type: 'stug3', nation: 'GER', hw: 1.36, wheels: 6, wr: 0.42, tl: 6.2, th: 0.86, skirts: true, mantletBlob: true,
    hull: { l: 5.9, w: 2.72, h: 1.05, y: 1.28 }, gl: 1.4, ga: 0.52, gl2: 3.45, turret: 'casemate', casH: 0.95, casA: 0.3, casL: 2.3,
    armor: { glacis: 60, lower: 50, side: 30, rear: 30, top: 16, turretSide: 30, mantlet: 80 } },
  { type: 'jagdpanther', nation: 'GER', hw: 1.55, wheels: 7, wr: 0.40, tl: 6.9, th: 0.88, interleave: 0.30, skirts: true,
    hull: { l: 6.9, w: 3.1, h: 1.1, y: 1.30 }, gl: 2.0, ga: 0.96, gl2: 4.9, gr: 0.09, turret: 'casemate', casH: 1.0, casA: 0.5, casL: 2.6, casSplay: 0.12,
    armor: { glacis: 80, lower: 60, side: 40, rear: 40, top: 16, turretSide: 45, mantlet: 100 } },
  { type: 'ru251', nation: 'GER', hw: 1.35, wheels: 6, wr: 0.40, tl: 6.2, th: 0.8,   // 低矮流线侦察车(Kanonenjagdpanzer 底盘衍生), 全场最低车体之一
    hull: { l: 6.0, w: 2.7, h: 0.85, y: 1.15 }, gl: 1.6, ga: 0.35, gl2: 3.6, gr: 0.07,
    armor: { glacis: 30, lower: 25, side: 16, rear: 16, top: 10, turretFront: 25, turretSide: 16, turretRear: 16, mantlet: 40 },
    turret: { kind: 'box', w: 1.7, l: 1.9, th: 0.6, bustle: true, roundFront: true } },
  // 苏联
  { type: 'bt7', nation: 'USSR', hw: 1.06, wheels: 4, wr: 0.55, tl: 5.5, th: 0.8,
    hull: { l: 5.5, w: 2.12, h: 1.0, y: 1.22 }, gl: 1.1, ga: 0.4, gl2: 2.2, gr: 0.055,
    armor: { glacis: 20, lower: 20, side: 13, rear: 13, top: 10, turretFront: 20, turretSide: 13, turretRear: 13, mantlet: 25 },
    turret: { kind: 'cyl', r: 0.8, th: 0.6 } },
  { type: 't34', nation: 'USSR', hw: 1.45, wheels: 5, wr: 0.45, tl: 6.2, th: 0.86,
    hull: { l: 6.0, w: 2.9, h: 1.05, y: 1.28 }, gl: 1.6, ga: 1.05, gl2: 3.3,
    armor: { glacis: 45, lower: 40, side: 45, rear: 40, top: 16, turretFront: 52, turretSide: 45, turretRear: 45, mantlet: 65 },
    turret: { kind: 'hex', r: 1.0, th: 0.62 } },
  { type: 't3485', nation: 'USSR', hw: 1.45, wheels: 5, wr: 0.45, tl: 6.2, th: 0.86,
    hull: { l: 6.0, w: 2.9, h: 1.05, y: 1.28 }, gl: 1.6, ga: 1.05, gl2: 3.9,
    armor: { glacis: 45, lower: 45, side: 45, rear: 45, top: 16, turretFront: 75, turretSide: 52, turretRear: 52, mantlet: 90 },
    turret: { kind: 'dome', r: 1.15, th: 0.7, bustle: true } },
  { type: 'kv1', nation: 'USSR', hw: 1.6, wheels: 6, wr: 0.44, tl: 6.7, th: 0.9,
    hull: { l: 6.7, w: 3.2, h: 1.15, y: 1.34 }, gl: 1.6, ga: 0.44, gl2: 3.3,
    armor: { glacis: 90, lower: 75, side: 75, rear: 70, top: 30, turretFront: 90, turretSide: 75, turretRear: 70, mantlet: 100 },
    turret: { kind: 'cyl', r: 1.15, th: 0.75 } },
  { type: 'kv2', nation: 'USSR', hw: 1.6, wheels: 6, wr: 0.44, tl: 6.7, th: 0.9,
    hull: { l: 6.7, w: 3.2, h: 1.15, y: 1.34 }, gl: 1.6, ga: 0.44, gl2: 3.0, gr: 0.15, brake: false,
    armor: { glacis: 90, lower: 75, side: 75, rear: 70, top: 30, turretFront: 75, turretSide: 75, turretRear: 70, mantlet: 90 },
    turret: { kind: 'box', w: 2.85, l: 3.0, th: 1.35, bustle: true } },
  { type: 'is2', nation: 'USSR', hw: 1.5, wheels: 6, wr: 0.44, tl: 6.8, th: 0.9,
    hull: { l: 6.8, w: 3.0, h: 1.1, y: 1.32 }, gl: 1.6, ga: 0.62, gl2: 4.0, gr: 0.11,
    armor: { glacis: 120, lower: 90, side: 90, rear: 60, top: 20, turretFront: 100, turretSide: 90, turretRear: 90, mantlet: 120 },
    turret: { kind: 'dome', r: 1.1, th: 0.68, bustle: true } },
  { type: 'su85', nation: 'USSR', hw: 1.45, wheels: 5, wr: 0.45, tl: 6.2, th: 0.86,
    hull: { l: 6.0, w: 2.9, h: 1.05, y: 1.28 }, gl: 1.6, ga: 1.05, gl2: 4.0, turret: 'casemate', casH: 0.85, casA: 0.5, casL: 2.4, casSplay: 0.24,
    armor: { glacis: 45, lower: 45, side: 45, rear: 45, top: 16, turretSide: 45, mantlet: 75 } },
  { type: 'su100', nation: 'USSR', hw: 1.45, wheels: 5, wr: 0.45, tl: 6.2, th: 0.86, mantletBlob: true,
    hull: { l: 6.0, w: 2.9, h: 1.05, y: 1.28 }, gl: 1.6, ga: 1.05, gl2: 4.6, gr: 0.09, turret: 'casemate', casH: 0.85, casA: 0.5, casL: 2.4, casSplay: 0.24,
    armor: { glacis: 45, lower: 45, side: 45, rear: 45, top: 16, turretSide: 45, mantlet: 75 } },
  { type: 'isu152', nation: 'USSR', hw: 1.5, wheels: 6, wr: 0.44, tl: 6.8, th: 0.9,
    hull: { l: 6.8, w: 3.0, h: 1.1, y: 1.32 }, gl: 1.7, ga: 0.44, gl2: 4.3, gr: 0.13, brake: false, mantletBlob: true, turret: 'casemate', casH: 1.05, casA: 0.35, casL: 2.8, casSplay: 0.22,
    armor: { glacis: 100, lower: 90, side: 90, rear: 60, top: 20, turretSide: 75, mantlet: 130 } },
  // 美国
  { type: 'm3lee', nation: 'USA', hw: 1.30, wheels: 6, wr: 0.42, tl: 6.2, th: 0.9, sponson: true,
    hull: { l: 6.2, w: 2.6, h: 1.4, y: 1.42 }, gl: 1.6, ga: 0.65, gl2: 2.8,
    armor: { glacis: 51, lower: 38, side: 38, rear: 38, top: 16, turretFront: 51, turretSide: 32, turretRear: 32, mantlet: 60 },
    turret: { kind: 'cyl', r: 0.75, th: 0.55, z: 0.5 } },
  { type: 'm10', nation: 'USA', hw: 1.31, wheels: 6, wr: 0.42, tl: 6.15, th: 0.84,
    hull: { l: 5.9, w: 2.62, h: 1.02, y: 1.30 }, gl: 1.95, ga: 0.82, gl2: 4.0,
    armor: { glacis: 51, lower: 51, side: 38, rear: 38, top: 19, turretFront: 57, turretSide: 25, turretRear: 25, mantlet: 80 },
    turret: { kind: 'open', r: 1.15, th: 0.68, z: -0.2 } },
  { type: 'm36', nation: 'USA', hw: 1.31, wheels: 6, wr: 0.42, tl: 6.15, th: 0.84,
    hull: { l: 5.9, w: 2.62, h: 1.02, y: 1.30 }, gl: 1.95, ga: 0.82, gl2: 4.6, gr: 0.09,
    armor: { glacis: 51, lower: 51, side: 38, rear: 38, top: 19, turretFront: 57, turretSide: 25, turretRear: 25, mantlet: 88 },
    turret: { kind: 'open', r: 1.18, th: 0.7, z: -0.2 } },
  // 英国
  { type: 'matilda', nation: 'UK', hw: 1.28, wheels: 5, wr: 0.34, tl: 5.9, th: 0.9, skirts: true,
    hull: { l: 5.6, w: 2.56, h: 1.2, y: 1.36 }, gl: 1.4, ga: 0.05, gl2: 2.6, gr: 0.065,
    armor: { glacis: 78, lower: 70, side: 70, rear: 55, top: 20, turretFront: 75, turretSide: 70, turretRear: 55, mantlet: 90 },
    turret: { kind: 'cyl', r: 0.85, th: 0.62 } },
  { type: 'cromwell', nation: 'UK', hw: 1.42, wheels: 5, wr: 0.45, tl: 6.3, th: 0.86,
    hull: { l: 6.3, w: 2.84, h: 1.05, y: 1.28 }, gl: 1.5, ga: 0.17, gl2: 3.3,
    armor: { glacis: 64, lower: 57, side: 32, rear: 32, top: 20, turretFront: 64, turretSide: 32, turretRear: 32, mantlet: 76 },
    turret: { kind: 'box', w: 1.9, l: 2.0, th: 0.68, bustle: true } },
  { type: 'firefly', nation: 'UK', hw: 1.31, wheels: 6, wr: 0.42, tl: 6.15, th: 0.84,
    hull: { l: 5.9, w: 2.62, h: 1.02, y: 1.30 }, gl: 1.95, ga: 0.82, gl2: 4.5,
    armor: { glacis: 51, lower: 51, side: 38, rear: 38, top: 19, turretFront: 76, turretSide: 51, turretRear: 51, mantlet: 89 },
    turret: { kind: 'cyl', r: 1.08, th: 0.72, bustle: true } },
  { type: 'churchill7', nation: 'UK', hw: 1.55, wheels: 7, wr: 0.34, tl: 7.2, th: 0.92, skirts: true,
    hull: { l: 7.4, w: 3.1, h: 1.25, y: 1.40 }, gl: 1.8, ga: 0.05, gl2: 3.1,
    armor: { glacis: 152, lower: 100, side: 95, rear: 50, top: 25, turretFront: 152, turretSide: 95, turretRear: 95, mantlet: 152 },
    turret: { kind: 'box', w: 2.1, l: 2.2, th: 0.75 } },
  // 法国
  { type: 'b1bis', nation: 'FRA', hw: 1.25, wheels: 5, wr: 0.40, tl: 6.4, th: 0.9, hullGun: true,
    hull: { l: 6.5, w: 2.5, h: 1.3, y: 1.42 }, gl: 1.6, ga: 0.0, gl2: 1.9, gr: 0.05,
    armor: { glacis: 60, lower: 60, side: 55, rear: 50, top: 20, turretFront: 56, turretSide: 40, turretRear: 40, mantlet: 60 },
    turret: { kind: 'cyl', r: 0.7, th: 0.5, z: 0.7 } },
  { type: 'somua', nation: 'FRA', hw: 1.02, wheels: 5, wr: 0.40, tl: 5.5, th: 0.8,
    hull: { l: 5.3, w: 2.05, h: 1.1, y: 1.28 }, gl: 1.3, ga: 0.35, gl2: 1.9, gr: 0.05,
    armor: { glacis: 40, lower: 40, side: 35, rear: 22, top: 15, turretFront: 42, turretSide: 30, turretRear: 30, mantlet: 50 },
    turret: { kind: 'cyl', r: 0.72, th: 0.52 } },
  // 日本
  { type: 'chiha', nation: 'JPN', hw: 1.06, wheels: 6, wr: 0.38, tl: 5.6, th: 0.8,
    hull: { l: 5.5, w: 2.12, h: 1.0, y: 1.22 }, gl: 1.2, ga: 0.17, gl2: 1.8, gr: 0.055,
    armor: { glacis: 25, lower: 25, side: 20, rear: 20, top: 12, turretFront: 25, turretSide: 20, turretRear: 20, mantlet: 35 },
    turret: { kind: 'cyl', r: 0.78, th: 0.55, z: -0.3 } },
  { type: 'chinu', nation: 'JPN', hw: 1.08, wheels: 6, wr: 0.38, tl: 6.0, th: 0.82,
    hull: { l: 6.0, w: 2.26, h: 1.05, y: 1.26 }, gl: 1.4, ga: 0.21, gl2: 2.8, gr: 0.065,
    armor: { glacis: 50, lower: 45, side: 25, rear: 20, top: 12, turretFront: 50, turretSide: 25, turretRear: 25, mantlet: 60 },
    turret: { kind: 'box', w: 1.9, l: 2.1, th: 0.68, bustle: true } },
  /* ---- 中高级(VI-VIII): 二战末期服役/原型 ---- */
  { type: 'tiger2', nation: 'GER', hw: 1.7, wheels: 8, wr: 0.40, tl: 7.3, th: 0.9, interleave: 0.26,
    hull: { l: 7.3, w: 3.4, h: 1.15, y: 1.34 }, gl: 2.0, ga: 0.87, gl2: 5.3, gr: 0.09,
    armor: { glacis: 150, lower: 100, side: 80, rear: 80, top: 25, turretFront: 180, turretSide: 80, turretRear: 80, mantlet: 180 },
    turret: { kind: 'box', w: 2.35, l: 2.6, th: 0.78, bustle: true, z: 0.15, slopeFront: true } },
  { type: 'ferdinand', nation: 'GER', hw: 1.6, wheels: 6, wr: 0.42, tl: 7.0, th: 0.9,
    hull: { l: 6.8, w: 3.1, h: 1.15, y: 1.34 }, gl: 1.9, ga: 0.26, gl2: 5.3, gr: 0.09, turret: 'casemate', casH: 1.05, casA: 0.35, casL: 2.7, casZ: -0.9, casSplay: 0.05,
    armor: { glacis: 160, lower: 100, side: 80, rear: 60, top: 25, turretSide: 80, mantlet: 200 } },
  { type: 'is3', nation: 'USSR', hw: 1.5, wheels: 6, wr: 0.44, tl: 6.9, th: 0.9, pike: true,
    hull: { l: 6.9, w: 3.1, h: 1.1, y: 1.32 }, gl: 1.7, ga: 1.05, gl2: 4.1, gr: 0.11, brake: false,
    armor: { glacis: 120, lower: 120, side: 90, rear: 60, top: 20, turretFront: 160, turretSide: 110, turretRear: 90, mantlet: 170 },
    turret: { kind: 'dome', r: 1.15, th: 0.58, bustle: true } },
  { type: 't44', nation: 'USSR', hw: 1.45, wheels: 5, wr: 0.45, tl: 6.2, th: 0.86,
    hull: { l: 6.1, w: 2.9, h: 1.0, y: 1.26 }, gl: 1.6, ga: 1.05, gl2: 4.0, gr: 0.085,
    armor: { glacis: 90, lower: 90, side: 75, rear: 45, top: 15, turretFront: 120, turretSide: 90, turretRear: 75, mantlet: 150 },
    turret: { kind: 'dome', r: 1.05, th: 0.6 } },
  { type: 'm26', nation: 'USA', hw: 1.42, wheels: 6, wr: 0.43, tl: 6.5, th: 0.88, evac: true,
    hull: { l: 6.3, w: 2.84, h: 1.05, y: 1.28 }, gl: 1.8, ga: 0.8, gl2: 4.6, gr: 0.09,
    armor: { glacis: 76, lower: 76, side: 50, rear: 50, top: 20, turretFront: 102, turretSide: 76, turretRear: 76, mantlet: 114 },
    turret: { kind: 'cyl', r: 1.1, th: 0.7, bustle: true } },
  { type: 't26e4', nation: 'USA', hw: 1.42, wheels: 6, wr: 0.43, tl: 6.5, th: 0.88, skirts: true, evac: true,
    hull: { l: 6.3, w: 2.84, h: 1.05, y: 1.28 }, gl: 1.8, ga: 0.8, gl2: 4.8, gr: 0.09,
    armor: { glacis: 114, lower: 90, side: 60, rear: 50, top: 20, turretFront: 140, turretSide: 89, turretRear: 76, mantlet: 180 },
    turret: { kind: 'cyl', r: 1.12, th: 0.72, bustle: true } },
  { type: 't29', nation: 'USA', hw: 1.58, wheels: 7, wr: 0.42, tl: 7.1, th: 0.92,
    hull: { l: 6.9, w: 3.15, h: 1.15, y: 1.36 }, gl: 1.9, ga: 0.95, gl2: 4.8, gr: 0.095,
    armor: { glacis: 102, lower: 70, side: 76, rear: 50, top: 25, turretFront: 178, turretSide: 127, turretRear: 102, mantlet: 203 },
    turret: { kind: 'box', w: 2.3, l: 2.5, th: 0.88, bustle: true } },
  { type: 'centurion', nation: 'UK', hw: 1.48, wheels: 6, wr: 0.42, tl: 7.0, th: 0.9, evac: true,
    hull: { l: 6.6, w: 2.95, h: 1.1, y: 1.32 }, gl: 1.8, ga: 1.0, gl2: 4.6, gr: 0.083,
    armor: { glacis: 76, lower: 64, side: 50, rear: 38, top: 20, turretFront: 152, turretSide: 89, turretRear: 89, mantlet: 140 },
    turret: { kind: 'cyl', r: 1.12, th: 0.75, bustle: true } },
  { type: 'type62', nation: 'CHN', hw: 1.25, wheels: 5, wr: 0.42, tl: 6.0, th: 0.82, evac: true,
    hull: { l: 5.9, w: 2.7, h: 0.80, y: 1.10 }, gl: 1.5, ga: 1.05, gl2: 4.2, gr: 0.085,   // 史实低矮车体(高2.25m) + 近车宽大圆塔
    armor: { glacis: 45, lower: 35, side: 25, rear: 20, top: 12, turretFront: 60, turretSide: 40, turretRear: 35, mantlet: 90 },
    turret: { kind: 'dome', r: 1.20, th: 0.82, flatFront: true } },   // 塔高径比 0.34(原 0.28 压成扁饼) + 塔前竖板
  { type: 'type59', nation: 'CHN', hw: 1.45, wheels: 5, wr: 0.45, tl: 6.4, th: 0.88, evac: true,
    hull: { l: 6.2, w: 2.9, h: 0.92, y: 1.20 }, gl: 1.7, ga: 1.05, gl2: 4.5, gr: 0.09,   // 史实低矮车体 + 近车宽大扁圆塔(史照)
    armor: { glacis: 100, lower: 100, side: 80, rear: 45, top: 20, turretFront: 130, turretSide: 100, turretRear: 80, mantlet: 160 },
    turret: { kind: 'dome', r: 1.32, th: 0.98, flatFront: true } },   // T-54A 系半球铸造塔: 高径比 0.37 + 塔前竖板(D-10T 防盾面)
  { type: 'wz111', nation: 'CHN', hw: 1.55, wheels: 7, wr: 0.44, tl: 7.1, th: 0.92, evac: true,
    hull: { l: 7.0, w: 3.1, h: 1.1, y: 1.32 }, gl: 1.9, ga: 0.79, gl2: 5.0, gr: 0.11, brake: false,
    armor: { glacis: 130, lower: 100, side: 90, rear: 60, top: 20, turretFront: 160, turretSide: 110, turretRear: 90, mantlet: 190 },
    turret: { kind: 'dome', r: 1.28, th: 0.95, bustle: true }, wedgeShield: true },   // 长筒塔+大尾舱(史照塔体占车长 40%)
  { type: 'chiri', nation: 'JPN', hw: 1.15, wheels: 6, wr: 0.38, tl: 6.7, th: 0.84,
    hull: { l: 6.3, w: 2.3, h: 1.1, y: 1.3 }, gl: 1.5, ga: 0.35, gl2: 3.3, gr: 0.07,
    armor: { glacis: 50, lower: 45, side: 25, rear: 20, top: 12, turretFront: 75, turretSide: 35, turretRear: 35, mantlet: 90 },
    turret: { kind: 'cyl', r: 0.95, th: 0.65 } },
  // 法国弹夹车(摇摆炮塔 / 连发)
  { type: 'amx13', nation: 'FRA', hw: 1.02, wheels: 5, wr: 0.36, tl: 4.6, th: 0.78,
    hull: { l: 4.5, w: 2.3, h: 0.9, y: 1.08 }, gl: 1.4, ga: 0.85, gl2: 2.7, gr: 0.068, brake: false,
    armor: { glacis: 60, lower: 40, side: 25, rear: 15, top: 10, turretFront: 40, turretSide: 30, turretRear: 25, mantlet: 40 },
    turret: { kind: 'osc', w: 1.7, l: 2.0, th: 0.64, z: 0.35 } },
  { type: 'amx50100', nation: 'FRA', hw: 1.4, wheels: 7, wr: 0.42, tl: 6.4, th: 0.86,
    hull: { l: 6.4, w: 3.0, h: 1.1, y: 1.3 }, gl: 1.8, ga: 0.85, gl2: 4.2, gr: 0.085,
    armor: { glacis: 90, lower: 60, side: 40, rear: 30, top: 20, turretFront: 100, turretSide: 60, turretRear: 50, mantlet: 100 },
    turret: { kind: 'osc', w: 2.0, l: 2.6, th: 0.82, z: 0.3 } },
  { type: 'lorr40t', nation: 'FRA', hw: 1.34, wheels: 6, wr: 0.42, tl: 6.0, th: 0.84,
    hull: { l: 6.0, w: 2.9, h: 1.0, y: 1.25 }, gl: 1.7, ga: 0.95, gl2: 4.0, gr: 0.08,
    armor: { glacis: 80, lower: 55, side: 35, rear: 25, top: 16, turretFront: 85, turretSide: 50, turretRear: 40, mantlet: 85 },
    turret: { kind: 'dome', r: 1.05, th: 0.66, bustle: true } },
  // 自行火炮(无塔战斗室 + 短粗榴弹炮)
  { type: 'wespe', nation: 'GER', hw: 1.08, wheels: 5, wr: 0.34, tl: 4.4, th: 0.78,
    hull: { l: 4.4, w: 2.25, h: 0.9, y: 1.05 }, gl: 1.1, ga: 0.55, gl2: 2.2, gr: 0.095, brake: false,
    turret: 'casemate', openCab: true, casH: 0.72, casA: 0.55, casL: 1.8, casZ: 0.35,
    armor: { glacis: 30, lower: 30, side: 20, rear: 16, top: 10, turretSide: 20, mantlet: 40 } },
  { type: 'hummel', nation: 'GER', hw: 1.36, wheels: 6, wr: 0.42, tl: 5.2, th: 0.86,
    hull: { l: 5.2, w: 2.8, h: 1.05, y: 1.25 }, gl: 1.5, ga: 0.7, gl2: 2.7, gr: 0.105, brake: false,
    turret: 'casemate', openCab: true, casH: 0.9, casA: 0.6, casL: 2.1, casZ: 0.5,
    armor: { glacis: 30, lower: 30, side: 20, rear: 16, top: 10, turretSide: 20, mantlet: 40 } },
  { type: 'm7priest', nation: 'USA', hw: 1.28, wheels: 6, wr: 0.42, tl: 5.4, th: 0.84,
    hull: { l: 5.4, w: 2.65, h: 1.0, y: 1.25 }, gl: 1.3, ga: 0.6, gl2: 2.5, gr: 0.1, brake: false,
    turret: 'casemate', openCab: true, casH: 0.78, casA: 0.5, casL: 1.9, casZ: 0.55,
    armor: { glacis: 50, lower: 40, side: 30, rear: 25, top: 12, turretSide: 25, mantlet: 45 } },
  { type: 'su26', nation: 'USSR', hw: 1.1, wheels: 5, wr: 0.38, tl: 4.5, th: 0.8,
    hull: { l: 4.5, w: 2.4, h: 1.0, y: 1.12 }, gl: 1.0, ga: 0.6, gl2: 2.1, gr: 0.1, brake: false,
    turret: 'casemate', casH: 0.7, casA: 0.55, casL: 1.7, casZ: 0.4,
    armor: { glacis: 25, lower: 25, side: 15, rear: 15, top: 10, turretSide: 15, mantlet: 35 } },
  /* ===== 扩充车组(WoT 同款 · 真实战车, 造型参数化近似) ===== */
  // 美国
  { type: 'm5stuart', nation: 'USA', hw: 0.95, wheels: 4, wr: 0.32, tl: 4.4, th: 0.7,
    hull: { l: 4.4, w: 2.2, h: 0.85, y: 1.05 }, gl: 0.9, ga: 0.3, gl2: 1.7,
    armor: { glacis: 29, lower: 29, side: 25, rear: 25, top: 10, turretFront: 30, turretSide: 25, turretRear: 25, mantlet: 40 },
    turret: { kind: 'cyl', r: 0.62, th: 0.5 } },
  { type: 'm24chaffee', nation: 'USA', hw: 1.05, wheels: 5, wr: 0.34, tl: 5.0, th: 0.76,
    hull: { l: 5.0, w: 2.6, h: 0.95, y: 1.15 }, gl: 1.2, ga: 0.4, gl2: 2.2,
    armor: { glacis: 25, lower: 20, side: 20, rear: 15, top: 10, turretFront: 25, turretSide: 20, turretRear: 20, mantlet: 45 },
    turret: { kind: 'cyl', r: 0.75, th: 0.55 } },
  { type: 'm41walker', nation: 'USA', hw: 1.1, wheels: 5, wr: 0.38, tl: 5.4, th: 0.8,
    hull: { l: 5.6, w: 2.7, h: 0.95, y: 1.2 }, gl: 1.4, ga: 0.5, gl2: 2.6,
    armor: { glacis: 30, lower: 25, side: 25, rear: 15, top: 10, turretFront: 30, turretSide: 25, turretRear: 20, mantlet: 50 },
    turret: { kind: 'box', w: 1.6, l: 1.9, th: 0.6 } },
  { type: 't1heavy', nation: 'USA', hw: 1.4, wheels: 6, wr: 0.40, tl: 6.2, th: 0.86,
    hull: { l: 6.1, w: 2.85, h: 1.1, y: 1.3 }, gl: 1.7, ga: 0.8, gl2: 3.2,
    armor: { glacis: 100, lower: 85, side: 70, rear: 50, top: 20, turretFront: 100, turretSide: 70, turretRear: 70, mantlet: 90 },
    turret: { kind: 'cyl', r: 1.0, th: 0.75 } },
  { type: 'm103', nation: 'USA', hw: 1.55, wheels: 7, wr: 0.42, tl: 6.9, th: 0.9,
    hull: { l: 6.9, w: 3.15, h: 1.15, y: 1.35 }, gl: 2.0, ga: 0.6, gl2: 4.4,
    armor: { glacis: 130, lower: 110, side: 75, rear: 40, top: 25, turretFront: 180, turretSide: 90, turretRear: 70, mantlet: 180 },
    turret: { kind: 'cyl', r: 1.2, th: 0.8, bustle: true } },
  { type: 't30', nation: 'USA', hw: 1.5, wheels: 7, wr: 0.44, tl: 6.9, th: 0.9,
    hull: { l: 7.0, w: 3.2, h: 1.15, y: 1.35 }, gl: 1.9, ga: 0.5, gl2: 3.6,
    armor: { glacis: 130, lower: 90, side: 75, rear: 40, top: 25, turretFront: 130, turretSide: 60, turretRear: 40, mantlet: 150 },
    turret: { kind: 'open', r: 1.35, th: 0.8 } },
  { type: 't28', nation: 'USA', hw: 1.65, wheels: 8, wr: 0.40, tl: 7.4, th: 0.95,
    hull: { l: 7.2, w: 3.4, h: 1.2, y: 1.4 }, gl: 2.4, ga: 0.15, gl2: 4.6,
    turret: 'casemate', casH: 1.1, casA: 0.1, casL: 3.2,
    armor: { glacis: 200, lower: 120, side: 75, rear: 30, top: 30, turretSide: 200, mantlet: 200 } },
  { type: 'm46patton', nation: 'USA', hw: 1.4, wheels: 6, wr: 0.42, tl: 6.3, th: 0.86,
    hull: { l: 6.4, w: 3.0, h: 1.05, y: 1.3 }, gl: 1.8, ga: 0.7, gl2: 3.5,
    armor: { glacis: 100, lower: 75, side: 50, rear: 50, top: 20, turretFront: 110, turretSide: 70, turretRear: 50, mantlet: 110 },
    turret: { kind: 'box', w: 2.0, l: 2.2, th: 0.75, bustle: true, roundFront: true } },
  { type: 'm48patton', nation: 'USA', hw: 1.4, wheels: 6, wr: 0.42, tl: 6.4, th: 0.88,
    hull: { l: 6.4, w: 3.05, h: 1.05, y: 1.3 }, gl: 1.8, ga: 0.7, gl2: 3.6,
    armor: { glacis: 110, lower: 80, side: 50, rear: 50, top: 20, turretFront: 120, turretSide: 70, turretRear: 50, mantlet: 120 },
    turret: { kind: 'box', w: 2.1, l: 2.3, th: 0.78, bustle: true, roundFront: true } },
  { type: 'm60', nation: 'USA', hw: 1.4, wheels: 6, wr: 0.42, tl: 6.4, th: 0.87,
    hull: { l: 6.4, w: 3.05, h: 1.0, y: 1.28 }, gl: 1.8, ga: 0.55, gl2: 3.6,
    armor: { glacis: 110, lower: 80, side: 50, rear: 50, top: 20, turretFront: 120, turretSide: 70, turretRear: 50, mantlet: 120 },
    turret: { kind: 'box', w: 2.1, l: 2.3, th: 0.76, bustle: true, roundFront: true } },
  { type: 'm1abrams', nation: 'USA', hw: 1.5, wheels: 7, wr: 0.42, tl: 7.0, th: 0.9, skirts: true,
    hull: { l: 7.0, w: 3.3, h: 1.0, y: 1.2 }, gl: 1.9, ga: 0.3, gl2: 3.8,
    armor: { glacis: 130, lower: 45, side: 60, rear: 35, top: 25, turretFront: 260, turretSide: 50, turretRear: 40, mantlet: 260 },
    turret: { kind: 'box', w: 2.5, l: 2.6, th: 0.85, bustle: true } },
  { type: 'm1a2', nation: 'USA', hw: 1.5, wheels: 7, wr: 0.42, tl: 7.0, th: 0.9, skirts: true,
    hull: { l: 7.0, w: 3.3, h: 1.05, y: 1.22 }, gl: 1.9, ga: 0.3, gl2: 3.8,
    armor: { glacis: 140, lower: 50, side: 65, rear: 35, top: 25, turretFront: 280, turretSide: 55, turretRear: 40, mantlet: 280 },
    turret: { kind: 'box', w: 2.55, l: 2.7, th: 0.88, bustle: true } },
  // 德国
  { type: 'pz2', nation: 'GER', hw: 0.95, wheels: 5, wr: 0.30, tl: 4.6, th: 0.72,
    hull: { l: 4.8, w: 2.1, h: 0.9, y: 1.05 }, gl: 1.0, ga: 0.35, gl2: 1.8,
    armor: { glacis: 35, lower: 30, side: 15, rear: 15, top: 10, turretFront: 30, turretSide: 15, turretRear: 15, mantlet: 35 },
    turret: { kind: 'cyl', r: 0.62, th: 0.5 } },
  { type: 'pz38t', nation: 'GER', hw: 1.0, wheels: 4, wr: 0.36, tl: 4.7, th: 0.75,
    hull: { l: 4.5, w: 2.1, h: 0.9, y: 1.05 }, gl: 1.0, ga: 0.4, gl2: 1.9,
    armor: { glacis: 50, lower: 25, side: 15, rear: 15, top: 8, turretFront: 30, turretSide: 15, turretRear: 15, mantlet: 40 },
    turret: { kind: 'box', w: 1.3, l: 1.5, th: 0.55 } },
  { type: 'hetzer', nation: 'GER', hw: 1.15, wheels: 4, wr: 0.36, tl: 4.7, th: 0.78,
    hull: { l: 4.9, w: 2.5, h: 0.95, y: 1.15 }, gl: 1.2, ga: 0.1, gl2: 2.2,
    turret: 'casemate', casH: 0.85, casA: 0.2, casL: 2.0,
    armor: { glacis: 60, lower: 40, side: 20, rear: 15, top: 8, turretSide: 60, mantlet: 60 } },
  { type: 'jgdpz4', nation: 'GER', hw: 1.2, wheels: 5, wr: 0.36, tl: 5.6, th: 0.82,
    hull: { l: 5.9, w: 2.8, h: 1.0, y: 1.25 }, gl: 1.5, ga: 0.1, gl2: 2.7,
    turret: 'casemate', casH: 0.9, casA: 0.15, casL: 2.4,
    armor: { glacis: 80, lower: 40, side: 30, rear: 20, top: 10, turretSide: 80, mantlet: 80 } },
  { type: 'nashorn', nation: 'GER', hw: 1.2, wheels: 6, wr: 0.38, tl: 5.9, th: 0.84,
    hull: { l: 5.9, w: 2.9, h: 0.95, y: 1.2 }, gl: 1.6, ga: 0.3, gl2: 3.2,
    turret: 'casemate', openCab: true, casH: 0.7, casA: 0.5, casL: 2.0, casZ: 0.3,
    armor: { glacis: 30, lower: 20, side: 15, rear: 10, top: 8, turretSide: 15, mantlet: 30 } },
  { type: 'jagdtiger', nation: 'GER', hw: 1.6, wheels: 8, wr: 0.40, tl: 7.2, th: 0.95,
    hull: { l: 7.2, w: 3.4, h: 1.15, y: 1.4 }, gl: 2.4, ga: 0.1, gl2: 4.7,
    turret: 'casemate', casH: 1.05, casA: 0.12, casL: 3.1,
    armor: { glacis: 250, lower: 150, side: 80, rear: 80, top: 30, turretSide: 250, mantlet: 250 } },
  { type: 'leopard1', nation: 'GER', hw: 1.35, wheels: 7, wr: 0.40, tl: 6.4, th: 0.82,
    hull: { l: 6.4, w: 3.0, h: 0.85, y: 1.1 }, gl: 1.7, ga: 0.35, gl2: 3.5,
    armor: { glacis: 55, lower: 45, side: 30, rear: 25, top: 10, turretFront: 55, turretSide: 30, turretRear: 25, mantlet: 55 },
    turret: { kind: 'box', w: 2.1, l: 2.3, th: 0.7, bustle: true, roundFront: true } },
  { type: 'leopard2', nation: 'GER', hw: 1.5, wheels: 7, wr: 0.42, tl: 7.0, th: 0.88, skirts: true,
    hull: { l: 7.0, w: 3.3, h: 0.95, y: 1.2 }, gl: 1.9, ga: 0.3, gl2: 3.8,
    armor: { glacis: 110, lower: 40, side: 60, rear: 35, top: 20, turretFront: 240, turretSide: 60, turretRear: 40, mantlet: 240 },
    turret: { kind: 'box', w: 2.4, l: 2.6, th: 0.8, bustle: true } },
  { type: 'leopard2a7', nation: 'GER', hw: 1.5, wheels: 7, wr: 0.42, tl: 7.0, th: 0.9, skirts: true,
    hull: { l: 7.0, w: 3.3, h: 1.0, y: 1.22 }, gl: 1.9, ga: 0.3, gl2: 3.8,
    armor: { glacis: 120, lower: 45, side: 65, rear: 35, top: 20, turretFront: 260, turretSide: 65, turretRear: 40, mantlet: 260 },
    turret: { kind: 'box', w: 2.45, l: 2.7, th: 0.85, bustle: true } },
  { type: 'maus', nation: 'GER', hw: 1.85, wheels: 8, wr: 0.40, tl: 8.4, th: 1.05,
    hull: { l: 8.4, w: 3.6, h: 1.35, y: 1.5 }, gl: 2.4, ga: 0.1, gl2: 5.0,
    armor: { glacis: 200, lower: 180, side: 160, rear: 160, top: 40, turretFront: 220, turretSide: 160, turretRear: 160, mantlet: 240 },
    turret: { kind: 'box', w: 2.6, l: 3.0, th: 1.0, roundFront: true } },
  // 苏联/俄罗斯
  { type: 't26', nation: 'USSR', hw: 0.95, wheels: 8, wr: 0.24, tl: 4.6, th: 0.7,
    hull: { l: 4.7, w: 2.3, h: 0.85, y: 1.0 }, gl: 1.0, ga: 0.35, gl2: 1.8,
    armor: { glacis: 15, lower: 15, side: 15, rear: 15, top: 6, turretFront: 15, turretSide: 15, turretRear: 15, mantlet: 25 },
    turret: { kind: 'cyl', r: 0.68, th: 0.5 } },
  { type: 't70', nation: 'USSR', hw: 0.95, wheels: 5, wr: 0.30, tl: 4.2, th: 0.7,
    hull: { l: 4.2, w: 2.2, h: 0.8, y: 0.95 }, gl: 0.9, ga: 0.25, gl2: 1.6,
    turret: 'casemate', casH: 0.6, casA: 0.15, casL: 1.4,
    armor: { glacis: 45, lower: 35, side: 15, rear: 10, top: 6, turretSide: 45, mantlet: 50 } },
  { type: 't28ru', nation: 'USSR', hw: 1.25, wheels: 8, wr: 0.26, tl: 6.0, th: 0.8,
    hull: { l: 5.9, w: 2.7, h: 1.0, y: 1.2 }, gl: 1.4, ga: 0.5, gl2: 2.8,
    armor: { glacis: 30, lower: 25, side: 20, rear: 20, top: 10, turretFront: 20, turretSide: 20, turretRear: 20, mantlet: 30 },
    turret: { kind: 'cyl', r: 0.95, th: 0.65 } },
  { type: 'kv85', nation: 'USSR', hw: 1.55, wheels: 6, wr: 0.44, tl: 6.7, th: 0.9,
    hull: { l: 6.7, w: 3.2, h: 1.15, y: 1.34 }, gl: 1.6, ga: 0.44, gl2: 3.2,
    armor: { glacis: 90, lower: 75, side: 75, rear: 70, top: 30, turretFront: 100, turretSide: 90, turretRear: 75, mantlet: 100 },
    turret: { kind: 'cyl', r: 1.05, th: 0.75 } },
  { type: 'is', nation: 'USSR', hw: 1.5, wheels: 6, wr: 0.44, tl: 6.8, th: 0.9,
    hull: { l: 6.7, w: 3.0, h: 1.1, y: 1.32 }, gl: 1.6, ga: 0.6, gl2: 4.0, gr: 0.11,
    armor: { glacis: 90, lower: 90, side: 90, rear: 60, top: 20, turretFront: 100, turretSide: 90, turretRear: 60, mantlet: 110 },
    turret: { kind: 'dome', r: 1.05, th: 0.65 } },
  { type: 'su76', nation: 'USSR', hw: 1.05, wheels: 6, wr: 0.28, tl: 4.4, th: 0.72,
    hull: { l: 4.5, w: 2.5, h: 0.8, y: 0.95 }, gl: 1.1, ga: 0.2, gl2: 2.0,
    turret: 'casemate', openCab: true, casH: 0.65, casA: 0.35, casL: 1.8, casZ: 0.3,
    armor: { glacis: 35, lower: 25, side: 15, rear: 10, top: 6, turretSide: 25, mantlet: 35 } },
  { type: 'su152', nation: 'USSR', hw: 1.55, wheels: 6, wr: 0.44, tl: 6.7, th: 0.9,
    hull: { l: 6.7, w: 3.2, h: 1.1, y: 1.3 }, gl: 1.6, ga: 0.4, gl2: 3.0,
    turret: 'casemate', casH: 1.0, casA: 0.35, casL: 2.7,
    armor: { glacis: 90, lower: 60, side: 75, rear: 60, top: 25, turretSide: 90, mantlet: 110 } },
  { type: 'is7', nation: 'USSR', hw: 1.55, wheels: 7, wr: 0.42, tl: 7.0, th: 0.9,
    hull: { l: 7.0, w: 3.2, h: 1.1, y: 1.3 }, gl: 1.8, ga: 0.55, gl2: 4.3,
    armor: { glacis: 150, lower: 150, side: 100, rear: 60, top: 25, turretFront: 200, turretSide: 125, turretRear: 85, mantlet: 200 },
    turret: { kind: 'dome', r: 1.25, th: 0.75, bustle: true } },
  { type: 't10', nation: 'USSR', hw: 1.5, wheels: 7, wr: 0.42, tl: 7.0, th: 0.9,
    hull: { l: 7.0, w: 3.2, h: 1.05, y: 1.28 }, gl: 1.8, ga: 0.5, gl2: 4.2,
    armor: { glacis: 130, lower: 120, side: 90, rear: 50, top: 25, turretFront: 190, turretSide: 110, turretRear: 70, mantlet: 200 },
    turret: { kind: 'dome', r: 1.2, th: 0.72, bustle: true } },
  { type: 't54', nation: 'USSR', hw: 1.4, wheels: 5, wr: 0.42, tl: 6.1, th: 0.84,
    hull: { l: 6.1, w: 3.05, h: 0.95, y: 1.2 }, gl: 1.7, ga: 0.5, gl2: 3.5,
    armor: { glacis: 100, lower: 45, side: 80, rear: 45, top: 20, turretFront: 200, turretSide: 120, turretRear: 60, mantlet: 200 },
    turret: { kind: 'dome', r: 1.15, th: 0.7 } },
  { type: 't62', nation: 'USSR', hw: 1.4, wheels: 5, wr: 0.42, tl: 6.3, th: 0.84,
    hull: { l: 6.3, w: 3.1, h: 0.95, y: 1.2 }, gl: 1.75, ga: 0.35, gl2: 3.6,
    armor: { glacis: 100, lower: 50, side: 80, rear: 45, top: 20, turretFront: 210, turretSide: 130, turretRear: 60, mantlet: 210 },
    turret: { kind: 'dome', r: 1.15, th: 0.68 } },
  { type: 't90a', nation: 'USSR', hw: 1.45, wheels: 6, wr: 0.44, tl: 6.9, th: 0.85,
    hull: { l: 6.9, w: 3.2, h: 0.95, y: 1.2 }, gl: 1.8, ga: 0.15, gl2: 3.6,
    armor: { glacis: 210, lower: 120, side: 70, rear: 40, top: 20, turretFront: 260, turretSide: 90, turretRear: 60, mantlet: 260 },
    turret: { kind: 'dome', r: 1.15, th: 0.7, mantletBlob: true } },
  { type: 't80u', nation: 'USSR', hw: 1.45, wheels: 6, wr: 0.44, tl: 7.0, th: 0.86,
    hull: { l: 7.0, w: 3.25, h: 0.95, y: 1.2 }, gl: 1.8, ga: 0.15, gl2: 3.7,
    armor: { glacis: 220, lower: 125, side: 75, rear: 40, top: 20, turretFront: 270, turretSide: 95, turretRear: 60, mantlet: 270 },
    turret: { kind: 'dome', r: 1.18, th: 0.72, mantletBlob: true } },
  { type: 'obj268', nation: 'USSR', hw: 1.55, wheels: 7, wr: 0.44, tl: 7.0, th: 0.9,
    hull: { l: 7.0, w: 3.25, h: 1.1, y: 1.3 }, gl: 1.8, ga: 0.1, gl2: 3.9,
    turret: 'casemate', casH: 1.0, casA: 0.25, casL: 2.9,
    armor: { glacis: 130, lower: 100, side: 100, rear: 50, top: 25, turretSide: 180, mantlet: 200 } },
  { type: 't14armata', nation: 'RUS', hw: 1.55, wheels: 7, wr: 0.44, tl: 7.4, th: 0.92, skirts: true,
    hull: { l: 7.4, w: 3.4, h: 1.0, y: 1.2 }, gl: 1.95, ga: 0.2, gl2: 4.0,
    armor: { glacis: 200, lower: 100, side: 70, rear: 45, top: 25, turretFront: 280, turretSide: 80, turretRear: 50, mantlet: 280 },
    turret: { kind: 'box', w: 2.2, l: 2.6, th: 0.85, bustle: true, roundFront: true } },
  { type: 't90m', nation: 'RUS', hw: 1.45, wheels: 6, wr: 0.44, tl: 6.9, th: 0.86,
    hull: { l: 6.9, w: 3.2, h: 0.98, y: 1.22 }, gl: 1.8, ga: 0.15, gl2: 3.6,
    armor: { glacis: 220, lower: 130, side: 75, rear: 40, top: 20, turretFront: 280, turretSide: 95, turretRear: 60, mantlet: 280 },
    turret: { kind: 'dome', r: 1.18, th: 0.73, mantletBlob: true } },
  // 英国
  { type: 'vickersmed', nation: 'UK', hw: 1.05, wheels: 8, wr: 0.22, tl: 4.4, th: 0.72,
    hull: { l: 4.4, w: 2.4, h: 0.9, y: 1.05 }, gl: 0.9, ga: 0.35, gl2: 1.6,
    armor: { glacis: 13, lower: 13, side: 10, rear: 8, top: 5, turretFront: 13, turretSide: 10, turretRear: 8, mantlet: 15 },
    turret: { kind: 'cyl', r: 0.7, th: 0.55 } },
  { type: 'valentine', nation: 'UK', hw: 1.15, wheels: 5, wr: 0.32, tl: 5.3, th: 0.8,
    hull: { l: 5.4, w: 2.55, h: 0.95, y: 1.2 }, gl: 1.3, ga: 0.2, gl2: 2.4,
    armor: { glacis: 65, lower: 60, side: 60, rear: 55, top: 15, turretFront: 65, turretSide: 60, turretRear: 60, mantlet: 65 },
    turret: { kind: 'cyl', r: 0.78, th: 0.6 } },
  { type: 'crusader', nation: 'UK', hw: 1.2, wheels: 5, wr: 0.34, tl: 5.6, th: 0.8,
    hull: { l: 5.7, w: 2.6, h: 0.85, y: 1.15 }, gl: 1.4, ga: 0.4, gl2: 2.6,
    armor: { glacis: 40, lower: 30, side: 25, rear: 20, top: 10, turretFront: 40, turretSide: 25, turretRear: 20, mantlet: 45 },
    turret: { kind: 'box', w: 1.5, l: 1.8, th: 0.6 } },
  { type: 'churchill1', nation: 'UK', hw: 1.5, wheels: 7, wr: 0.34, tl: 6.6, th: 0.9, skirts: true, hullGun: true,
    hull: { l: 6.9, w: 3.0, h: 1.2, y: 1.35 }, gl: 1.8, ga: 0.05, gl2: 3.0,
    armor: { glacis: 100, lower: 76, side: 76, rear: 50, top: 19, turretFront: 100, turretSide: 76, turretRear: 76, mantlet: 100 },
    turret: { kind: 'box', w: 1.8, l: 1.9, th: 0.7 } },
  { type: 'comet', nation: 'UK', hw: 1.3, wheels: 5, wr: 0.40, tl: 6.0, th: 0.84,
    hull: { l: 6.1, w: 2.85, h: 1.0, y: 1.25 }, gl: 1.6, ga: 0.35, gl2: 3.3,
    armor: { glacis: 75, lower: 55, side: 32, rear: 25, top: 20, turretFront: 100, turretSide: 60, turretRear: 50, mantlet: 100 },
    turret: { kind: 'box', w: 1.75, l: 2.0, th: 0.7, bustle: true } },
  { type: 'blackprince', nation: 'UK', hw: 1.5, wheels: 7, wr: 0.36, tl: 6.9, th: 0.9, skirts: true,
    hull: { l: 6.9, w: 3.1, h: 1.2, y: 1.35 }, gl: 1.8, ga: 0.05, gl2: 3.2,
    armor: { glacis: 140, lower: 100, side: 100, rear: 60, top: 25, turretFront: 140, turretSide: 100, turretRear: 80, mantlet: 140 },
    turret: { kind: 'box', w: 2.0, l: 2.3, th: 0.8 } },
  { type: 'conqueror', nation: 'UK', hw: 1.55, wheels: 7, wr: 0.40, tl: 7.0, th: 0.9,
    hull: { l: 7.0, w: 3.2, h: 1.2, y: 1.35 }, gl: 1.9, ga: 0.05, gl2: 3.4,
    armor: { glacis: 130, lower: 55, side: 51, rear: 40, top: 25, turretFront: 150, turretSide: 95, turretRear: 70, mantlet: 150 },
    turret: { kind: 'box', w: 2.2, l: 2.6, th: 0.85, bustle: true } },
  { type: 'chieftain', nation: 'UK', hw: 1.5, wheels: 6, wr: 0.40, tl: 6.9, th: 0.9,
    hull: { l: 6.9, w: 3.1, h: 1.0, y: 1.25 }, gl: 1.8, ga: 0.05, gl2: 3.5,
    armor: { glacis: 130, lower: 80, side: 50, rear: 30, top: 20, turretFront: 130, turretSide: 50, turretRear: 40, mantlet: 130 },
    turret: { kind: 'box', w: 2.2, l: 2.5, th: 0.8 } },
  { type: 'challenger2', nation: 'UK', hw: 1.55, wheels: 7, wr: 0.40, tl: 7.1, th: 0.95, skirts: true,
    hull: { l: 7.2, w: 3.35, h: 1.15, y: 1.32 }, gl: 1.9, ga: 0.08, gl2: 3.6,
    armor: { glacis: 140, lower: 60, side: 70, rear: 45, top: 25, turretFront: 260, turretSide: 110, turretRear: 60, mantlet: 260 },   // 挑战者2: 车体均衡, 炮塔复合装甲近免疫
    turret: { kind: 'box', w: 2.4, l: 2.6, th: 0.95, bustle: true, outerMantlet: true } },
  { type: 'vickersmbt', nation: 'UK', hw: 1.4, wheels: 6, wr: 0.40, tl: 6.4, th: 0.85,
    hull: { l: 6.4, w: 3.0, h: 0.95, y: 1.2 }, gl: 1.7, ga: 0.3, gl2: 3.4,
    armor: { glacis: 80, lower: 50, side: 40, rear: 30, top: 15, turretFront: 120, turretSide: 50, turretRear: 35, mantlet: 120 },
    turret: { kind: 'box', w: 2.1, l: 2.4, th: 0.75, bustle: true, roundFront: true } },
  { type: 'tortoise', nation: 'UK', hw: 1.65, wheels: 8, wr: 0.36, tl: 7.4, th: 1.0,
    hull: { l: 7.2, w: 3.3, h: 1.25, y: 1.45 }, gl: 2.3, ga: 0.1, gl2: 4.5,
    turret: 'casemate', casH: 1.05, casA: 0.1, casL: 3.0,
    armor: { glacis: 228, lower: 112, side: 112, rear: 60, top: 30, turretSide: 228, mantlet: 228 } },
  // 法国
  { type: 'ft', nation: 'FRA', hw: 0.8, wheels: 3, wr: 0.28, tl: 3.4, th: 0.65,
    hull: { l: 3.4, w: 1.7, h: 0.75, y: 0.9 }, gl: 0.6, ga: 0.3, gl2: 1.2,
    armor: { glacis: 16, lower: 16, side: 8, rear: 8, top: 6, turretFront: 22, turretSide: 16, turretRear: 16, mantlet: 22 },
    turret: { kind: 'cyl', r: 0.5, th: 0.5 } },
  { type: 'elc', nation: 'FRA', hw: 0.9, wheels: 5, wr: 0.26, tl: 3.8, th: 0.65,
    hull: { l: 3.8, w: 2.0, h: 0.7, y: 0.85 }, gl: 0.9, ga: 0.3, gl2: 1.6,
    armor: { glacis: 40, lower: 30, side: 20, rear: 15, top: 10, turretFront: 40, turretSide: 30, turretRear: 20, mantlet: 45 },
    turret: { kind: 'cyl', r: 0.6, th: 0.5 } },
  { type: 'bdr', nation: 'FRA', hw: 1.35, wheels: 5, wr: 0.36, tl: 5.9, th: 0.85,
    hull: { l: 5.9, w: 2.7, h: 1.1, y: 1.3 }, gl: 1.5, ga: 0.35, gl2: 2.6,
    armor: { glacis: 60, lower: 60, side: 60, rear: 50, top: 20, turretFront: 60, turretSide: 50, turretRear: 40, mantlet: 60 },
    turret: { kind: 'cyl', r: 0.85, th: 0.7 } },
  { type: 'arl44', nation: 'FRA', hw: 1.45, wheels: 6, wr: 0.36, tl: 6.6, th: 0.9,
    hull: { l: 6.6, w: 3.0, h: 1.1, y: 1.3 }, gl: 1.7, ga: 0.05, gl2: 3.0,
    armor: { glacis: 90, lower: 50, side: 50, rear: 40, top: 20, turretFront: 90, turretSide: 50, turretRear: 40, mantlet: 90 },
    turret: { kind: 'box', w: 1.9, l: 2.4, th: 0.75 } },
  { type: 'amx50120', nation: 'FRA', hw: 1.45, wheels: 7, wr: 0.42, tl: 6.6, th: 0.88,
    hull: { l: 6.6, w: 3.1, h: 1.1, y: 1.3 }, gl: 1.8, ga: 0.9, gl2: 4.3,
    armor: { glacis: 90, lower: 60, side: 40, rear: 30, top: 20, turretFront: 100, turretSide: 60, turretRear: 50, mantlet: 100 },
    turret: { kind: 'osc', w: 2.1, l: 2.8, th: 0.85, z: 0.3 } },
  { type: 'amx50b', nation: 'FRA', hw: 1.5, wheels: 7, wr: 0.42, tl: 6.8, th: 0.9,
    hull: { l: 6.8, w: 3.2, h: 1.1, y: 1.3 }, gl: 1.85, ga: 0.9, gl2: 4.5,
    armor: { glacis: 110, lower: 65, side: 40, rear: 30, top: 20, turretFront: 120, turretSide: 65, turretRear: 50, mantlet: 120 },
    turret: { kind: 'osc', w: 2.15, l: 2.9, th: 0.88, z: 0.3 } },
  { type: 'batchat', nation: 'FRA', hw: 1.3, wheels: 5, wr: 0.40, tl: 5.9, th: 0.82,
    hull: { l: 5.9, w: 2.9, h: 0.95, y: 1.2 }, gl: 1.6, ga: 0.9, gl2: 3.7,
    armor: { glacis: 80, lower: 50, side: 35, rear: 25, top: 15, turretFront: 80, turretSide: 50, turretRear: 35, mantlet: 85 },
    turret: { kind: 'osc', w: 1.9, l: 2.4, th: 0.75 } },
  { type: 'leclerc', nation: 'FRA', hw: 1.5, wheels: 7, wr: 0.42, tl: 6.8, th: 0.86,
    hull: { l: 6.8, w: 3.2, h: 0.9, y: 1.15 }, gl: 1.85, ga: 0.3, gl2: 3.8,
    armor: { glacis: 110, lower: 40, side: 50, rear: 30, top: 15, turretFront: 220, turretSide: 50, turretRear: 35, mantlet: 220 },
    turret: { kind: 'box', w: 2.4, l: 2.6, th: 0.78, bustle: true, roundFront: true } },
  // 日本
  { type: 'hago', nation: 'JPN', hw: 0.9, wheels: 4, wr: 0.30, tl: 4.0, th: 0.68,
    hull: { l: 4.0, w: 2.0, h: 0.8, y: 0.95 }, gl: 0.8, ga: 0.3, gl2: 1.5,
    armor: { glacis: 12, lower: 10, side: 10, rear: 8, top: 6, turretFront: 12, turretSide: 10, turretRear: 10, mantlet: 15 },
    turret: { kind: 'cyl', r: 0.58, th: 0.5 } },
  { type: 'chihe', nation: 'JPN', hw: 1.1, wheels: 6, wr: 0.30, tl: 5.4, th: 0.78,
    hull: { l: 5.4, w: 2.3, h: 0.95, y: 1.15 }, gl: 1.2, ga: 0.3, gl2: 2.4,
    armor: { glacis: 50, lower: 40, side: 25, rear: 20, top: 10, turretFront: 50, turretSide: 30, turretRear: 25, mantlet: 50 },
    turret: { kind: 'cyl', r: 0.8, th: 0.6 } },
  { type: 'chito', nation: 'JPN', hw: 1.15, wheels: 6, wr: 0.32, tl: 5.7, th: 0.8,
    hull: { l: 5.7, w: 2.5, h: 1.0, y: 1.2 }, gl: 1.3, ga: 0.35, gl2: 2.7,
    armor: { glacis: 50, lower: 35, side: 25, rear: 20, top: 12, turretFront: 75, turretSide: 35, turretRear: 30, mantlet: 75 },
    turret: { kind: 'cyl', r: 0.9, th: 0.65 } },
  { type: 'type61', nation: 'JPN', hw: 1.3, wheels: 6, wr: 0.38, tl: 6.2, th: 0.84,
    hull: { l: 6.2, w: 2.8, h: 0.95, y: 1.2 }, gl: 1.6, ga: 0.35, gl2: 3.2,
    armor: { glacis: 55, lower: 35, side: 25, rear: 20, top: 12, turretFront: 90, turretSide: 50, turretRear: 35, mantlet: 90 },
    turret: { kind: 'box', w: 1.9, l: 2.2, th: 0.7, bustle: true } },
  { type: 'stb1', nation: 'JPN', hw: 1.35, wheels: 6, wr: 0.40, tl: 6.3, th: 0.82,
    hull: { l: 6.3, w: 3.0, h: 0.9, y: 1.15 }, gl: 1.7, ga: 0.4, gl2: 3.5,
    armor: { glacis: 110, lower: 80, side: 40, rear: 30, top: 15, turretFront: 120, turretSide: 60, turretRear: 40, mantlet: 120 },
    turret: { kind: 'cyl', r: 1.1, th: 0.7 } },
  { type: 'type74', nation: 'JPN', hw: 1.35, wheels: 5, wr: 0.40, tl: 6.4, th: 0.83,
    hull: { l: 6.4, w: 3.0, h: 0.9, y: 1.15 }, gl: 1.7, ga: 0.35, gl2: 3.6,
    armor: { glacis: 100, lower: 70, side: 40, rear: 30, top: 15, turretFront: 130, turretSide: 60, turretRear: 40, mantlet: 130 },
    turret: { kind: 'cyl', r: 1.08, th: 0.68 } },
  { type: 'type90', nation: 'JPN', hw: 1.45, wheels: 6, wr: 0.42, tl: 6.9, th: 0.86,
    hull: { l: 6.9, w: 3.2, h: 0.9, y: 1.15 }, gl: 1.8, ga: 0.3, gl2: 3.7,
    armor: { glacis: 100, lower: 40, side: 50, rear: 30, top: 15, turretFront: 230, turretSide: 70, turretRear: 40, mantlet: 230 },
    turret: { kind: 'box', w: 2.3, l: 2.5, th: 0.75, bustle: true, roundFront: true } },
  { type: 'type10', nation: 'JPN', hw: 1.4, wheels: 5, wr: 0.42, tl: 6.6, th: 0.84,
    hull: { l: 6.6, w: 3.1, h: 0.88, y: 1.12 }, gl: 1.75, ga: 0.3, gl2: 3.6,
    armor: { glacis: 105, lower: 42, side: 50, rear: 30, top: 15, turretFront: 240, turretSide: 70, turretRear: 40, mantlet: 240 },
    turret: { kind: 'box', w: 2.3, l: 2.5, th: 0.76, bustle: true, roundFront: true } },
  { type: 'oi', nation: 'JPN', hw: 1.75, wheels: 8, wr: 0.34, tl: 7.6, th: 1.05, hullGun: true,
    hull: { l: 7.6, w: 3.3, h: 1.4, y: 1.5 }, gl: 2.2, ga: 0.1, gl2: 4.2,
    armor: { glacis: 100, lower: 70, side: 65, rear: 40, top: 20, turretFront: 100, turretSide: 65, turretRear: 50, mantlet: 100 },
    turret: { kind: 'box', w: 2.2, l: 2.4, th: 0.85 } },
  // 中国
  { type: 'type63', nation: 'CHN', hw: 1.1, wheels: 6, wr: 0.34, tl: 5.2, th: 0.76,
    hull: { l: 5.2, w: 2.7, h: 0.9, y: 1.1 }, gl: 1.3, ga: 0.35, gl2: 2.5,
    armor: { glacis: 45, lower: 30, side: 25, rear: 20, top: 10, turretFront: 45, turretSide: 30, turretRear: 25, mantlet: 50 },
    turret: { kind: 'dome', r: 0.95, th: 0.62 } },
  { type: 'type69', nation: 'CHN', hw: 1.4, wheels: 5, wr: 0.42, tl: 6.2, th: 0.84,
    hull: { l: 6.2, w: 3.1, h: 0.95, y: 1.2 }, gl: 1.7, ga: 0.3, gl2: 3.4,
    armor: { glacis: 100, lower: 80, side: 45, rear: 45, top: 20, turretFront: 100, turretSide: 60, turretRear: 50, mantlet: 100 },
    turret: { kind: 'dome', r: 1.1, th: 0.68 } },
  { type: 'type96', nation: 'CHN', hw: 1.45, wheels: 6, wr: 0.44, tl: 6.8, th: 0.86,
    hull: { l: 6.8, w: 3.2, h: 0.95, y: 1.2 }, gl: 1.8, ga: 0.15, gl2: 3.7,
    armor: { glacis: 180, lower: 80, side: 50, rear: 40, top: 20, turretFront: 240, turretSide: 80, turretRear: 50, mantlet: 240 },
    turret: { kind: 'dome', r: 1.30, th: 0.95, mantletBlob: true } },   // ZTZ-96 焊接楔形塔基座偏高(史照塔高径比 ~0.4)
  { type: 'type99', nation: 'CHN', hw: 1.5, wheels: 6, wr: 0.44, tl: 7.0, th: 0.88,
    hull: { l: 7.0, w: 3.3, h: 0.95, y: 1.2 }, gl: 1.9, ga: 0.15, gl2: 3.8,
    armor: { glacis: 180, lower: 60, side: 50, rear: 35, top: 20, turretFront: 250, turretSide: 80, turretRear: 50, mantlet: 250 },
    turret: { kind: 'wedge', w: 2.5, l: 2.6, th: 0.92, inset: 0.30, outerMantlet: true } },   // ZTZ-99 楔形塔(底宽顶窄+前倾首板)
  { type: 'type99a', nation: 'CHN', hw: 1.5, wheels: 6, wr: 0.44, tl: 7.0, th: 0.9, skirts: true,
    hull: { l: 7.0, w: 3.3, h: 1.0, y: 1.22 }, gl: 1.9, ga: 0.15, gl2: 3.8,
    armor: { glacis: 190, lower: 65, side: 55, rear: 35, top: 20, turretFront: 270, turretSide: 85, turretRear: 50, mantlet: 270 },
    turret: { kind: 'wedge', w: 2.55, l: 2.65, th: 0.96, inset: 0.32, outerMantlet: true } },
  // 以色列 / 瑞典 / 韩国
  { type: 'merkava3', nation: 'ISR', hw: 1.55, wheels: 7, wr: 0.40, tl: 7.0, th: 0.95, skirts: true,
    hull: { l: 7.0, w: 3.3, h: 1.2, y: 1.3 }, gl: 2.0, ga: 0.1, gl2: 3.5,
    armor: { glacis: 200, lower: 70, side: 70, rear: 40, top: 25, turretFront: 240, turretSide: 60, turretRear: 45, mantlet: 240 },
    turret: { kind: 'box', w: 2.3, l: 2.4, th: 0.85, bustle: true } },
  { type: 'merkava4', nation: 'ISR', hw: 1.55, wheels: 7, wr: 0.40, tl: 7.0, th: 0.98, skirts: true,
    hull: { l: 7.0, w: 3.35, h: 1.25, y: 1.32 }, gl: 2.0, ga: 0.1, gl2: 3.5,
    armor: { glacis: 210, lower: 75, side: 75, rear: 40, top: 25, turretFront: 260, turretSide: 65, turretRear: 45, mantlet: 260 },
    turret: { kind: 'box', w: 2.35, l: 2.5, th: 0.9, bustle: true } },
  { type: 'strv103', nation: 'SWE', hw: 1.4, wheels: 4, wr: 0.44, tl: 6.6, th: 0.85,
    hull: { l: 6.6, w: 3.0, h: 0.95, y: 1.15 }, gl: 2.2, ga: 0.0, gl2: 2.2,
    turret: 'casemate', casH: 0.75, casA: 0.0, casL: 2.6,
    armor: { glacis: 60, lower: 50, side: 40, rear: 30, top: 15, turretSide: 60, mantlet: 60 } },
  { type: 'strv122', nation: 'SWE', hw: 1.5, wheels: 7, wr: 0.42, tl: 7.0, th: 0.9, skirts: true,
    hull: { l: 7.0, w: 3.3, h: 1.0, y: 1.22 }, gl: 1.9, ga: 0.3, gl2: 3.8,
    armor: { glacis: 130, lower: 50, side: 65, rear: 35, top: 20, turretFront: 260, turretSide: 65, turretRear: 40, mantlet: 260 },
    turret: { kind: 'box', w: 2.45, l: 2.7, th: 0.86, bustle: true } },
  { type: 'k2', nation: 'KOR', hw: 1.45, wheels: 6, wr: 0.42, tl: 7.0, th: 0.85, skirts: true,
    hull: { l: 7.0, w: 3.25, h: 0.9, y: 1.15 }, gl: 1.85, ga: 0.3, gl2: 3.8,
    armor: { glacis: 110, lower: 40, side: 55, rear: 35, top: 15, turretFront: 240, turretSide: 60, turretRear: 40, mantlet: 240 },
    turret: { kind: 'box', w: 2.4, l: 2.6, th: 0.78, bustle: true, roundFront: true } }
];

/* ============ 坦克清单(V2) ============ */

function buildSherman(opts = {}) {
  const OT = opts.type || 'sherman';
  const C = OLIVE;
  const root = N(OT, { extras: { type: OT } });

  const tracks = Z('tracks', 20);
  runningGear(root, tracks, 1.06, 6, 0.42, 6.15, 0.84, 0, C); tracks.trackTex = true;
  root.children.push(tracks);

  // 车体: 上部车体侧板(含翼子板) + 首上/首下/尾/顶
  const hullSide = Z('hullSide', 38);
  const hw = 1.31, hy = 1.30, hl = 5.9, sh = 1.02;
  hullSide.parts.push(part(box(0.18, sh, hl), M4x(-hw, hy, 0), C));
  hullSide.parts.push(part(box(0.18, sh, hl), M4x(hw, hy, 0), C));
  // 首上侧斜甲(车头两侧切角)
  hullSide.parts.push(part(box(0.16, sh * 0.9, 1.1), M4x(-hw + 0.12, hy, hl / 2 - 0.35, 0, 0.5, 0), C));
  hullSide.parts.push(part(box(0.16, sh * 0.9, 1.1), M4x(hw - 0.12, hy, hl / 2 - 0.35, 0, -0.5, 0), C));
  if (opts.jumbo) {   // E2 突击型附加装甲
    for (const sx of [-1, 1]) hullSide.parts.push(part(box(0.1, 0.72, 4.6), M4x(sx * (hw + 0.14), hy - 0.05, -0.2), C));
    hullSide.parts.push(part(box(2.5, 0.62, 0.14), M4x(0, hy + sh / 2 - 0.5, hl / 2 - 0.32 - Math.tan(0.82) * 0.42, -0.82, 0, 0), C));  // 首上附加板
  }
  fenders(hullSide, hw, hy + sh / 2 + 0.05, 5.6, C);
  hullKit(hullSide, 2.62, hy + sh / 2 + 0.2, hl / 2 - 0.15, C);
  root.children.push(hullSide);

  const glacis = Z('glacis', 51);
  glacis.parts.push(part(box(2.44, 1.26 / Math.cos(0.82), 0.2), M4x(0, hy + sh / 2 - 0.63, hl / 2 - 0.32 - Math.tan(0.82) * 0.63, -0.82, 0, 0), C));
  // 三片式变速器罩(车头下缘圆弧)
  glacis.parts.push(part(cyl(0.62, 0.62, 2.2, 10, ), M4x(0, hy - sh * 0.32, hl / 2 - 0.1, 0, 0, Math.PI / 2), C));
  root.children.push(glacis);

  const lower = Z('lowerPlate', 64);
  lower.parts.push(part(box(2.44, sh * 0.72, 0.2), M4x(0, hy - sh * 0.14, hl / 2 - 0.04, -0.26, 0, 0), C));
  // 车体机枪球座
  lower.parts.push(part(sphere(0.16, 8), M4x(0.75, hy - sh * 0.05, hl / 2 + 0.06), GUN_C));
  root.children.push(lower);

  const rear = Z('hullRear', 38);
  rear.parts.push(part(box(2.62, sh, 0.18), M4x(0, hy, -hl / 2 + 0.02, 0.2, 0, 0), C));
  rear.parts.push(part(box(2.5, 0.5, 0.3), M4x(0, hy + sh / 2 - 0.1, -hl / 2 + 0.2, 0.5, 0, 0), C)); // 排气导流板
  root.children.push(rear);

  const top = Z('hullTop', 19);
  top.parts.push(part(box(2.62, 0.12, hl - 1.8), M4x(0, hy + sh / 2 + 0.06, -0.9), C));   // 顶板前缘收到首上顶边
  top.parts.push(part(box(1.7, 0.1, 1.4), M4x(0, hy + sh / 2 + 0.14, -hl / 2 + 1.1), C)); // 发动机舱凸台
  engineDeck(top, rear, 2.62, hy + sh / 2 + 0.16, -hl / 2 + 1.1, C);
  root.children.push(top);

  // 炮塔: 圆弧形(T48 风) + 尾舱 + 指挥塔 + 圆形炮盾
  const T = { ring: [0, 1.86, 0.45], w: 1.9, l: 2.2, h: 0.78 };
  const turret = N('turret', { translation: T.ring });
  const ty = T.h / 2;
  const tFront = Z('turretFront', 76);
  tFront.parts.push(part(cyl(0.96, 1.06, T.h, 18), M4x(0, ty, -0.08), C));           // 18 段圆柱体炮塔
  tFront.parts.push(part(box(1.5, 0.78, 0.8), M4x(0, ty, -1.0), C));                  // 尾部储物舱
  tFront.parts.push(part(box(0.3, 0.2, 0.5), M4x(0.55, T.h + 0.06, -0.9), C));        // 储物箱
  turret.children.push(tFront);
  const tSide = Z('turretSide', 50);
  tSide.parts.push(part(cyl(0.98, 1.06, 0.06, 18), M4x(0, T.h + 0.02, -0.08), C));    // 顶檐(侧向命中面)
  turret.children.push(tSide);
  const tRear = Z('turretRear', 50);
  tRear.parts.push(part(box(1.4, 0.5, 0.3), M4x(0, ty - 0.08, -1.35), C));            // 后舱门
  turret.children.push(tRear);
  const tRoof = Z('turretRoof', 25);
  tRoof.parts.push(part(cyl(0.95, 0.95, 0.1, 18), M4x(0, T.h + 0.06, -0.08), C));
  tRoof.parts.push(part(cyl(0.36, 0.38, 0.3, 8), M4x(0.52, T.h + 0.2, -0.25), C));    // 指挥塔
  tRoof.parts.push(part(cyl(0.34, 0.34, 0.06, 8), M4x(0.52, T.h + 0.36, -0.25), C));  // 塔盖
  tRoof.parts.push(part(cyl(0.3, 0.3, 0.06, 8), M4x(-0.4, T.h + 0.1, -0.1), C));      // 装填手舱门
  tRoof.parts.push(part(cyl(0.015, 0.015, 1.6, 4), M4x(-0.7, T.h + 0.7, -1.0, 0.25, 0, 0.15), GUN_C)); // 天线
  tRoof.parts.push(part(cyl(0.05, 0.05, 0.4, 6), M4x(0.75, T.h + 0.25, -0.55, 0, 0, 0.35), GUN_C));    // 高机座
  turret.children.push(tRoof);
  const mantlet = Z('mantlet', 89);
  mantlet.parts.push(part(cyl(opts.jumbo ? 0.58 : 0.46, opts.jumbo ? 0.58 : 0.46, 0.34, 14), M4x(0, ty + 0.02, T.l / 2 + 0.05, Math.PI / 2, 0, 0), C)); // 圆形炮盾(E2 加厚)
  turret.children.push(mantlet);
  turret.children.push(buildGun([0, 0.40, 1.10], opts.gunR || 0.075, opts.gunLen || 2.6, GUN_C, opts.brake !== false));
  root.children.push(turret);
  return root;
}

function buildMedium() {
  const C = GRAY;
  const root = N('medium', { extras: { type: 'medium' } });

  const tracks = Z('tracks', 20);
  runningGear(root, tracks, 1.13, 6, 0.40, 6.55, 0.86, 0.32, C); tracks.trackTex = true;  // 交错负重轮
  root.children.push(tracks);

  const hullSide = Z('hullSide', 40);
  const hw = 1.38, hy = 1.30, hl = 6.3, sh = 1.06;
  hullSide.parts.push(part(box(0.18, sh, hl), M4x(-hw, hy, 0), C));
  hullSide.parts.push(part(box(0.18, sh, hl), M4x(hw, hy, 0), C));
  // 上部侧斜甲(德式折线)
  hullSide.parts.push(part(box(0.14, 0.5, hl * 0.85), M4x(-hw + 0.1, hy + sh / 2 - 0.05, 0.3, 0, 0.42, 0), C));
  hullSide.parts.push(part(box(0.14, 0.5, hl * 0.85), M4x(hw - 0.1, hy + sh / 2 - 0.05, 0.3, 0, -0.42, 0), C));
  fenders(hullSide, hw, hy + sh / 2 + 0.06, 6.0, C);
  // 侧裙板
  hullSide.parts.push(part(box(0.05, 0.62, 4.6), M4x(-(hw + 0.36), hy + sh / 2 - 0.34, 0.3), C));
  hullSide.parts.push(part(box(0.05, 0.62, 4.6), M4x(hw + 0.36, hy + sh / 2 - 0.34, 0.3), C));
  hullKit(hullSide, 2.86, hy + sh / 2 + 0.2, hl / 2 - 0.15, C);
  root.children.push(hullSide);

  const glacis = Z('glacis', 60);
  glacis.parts.push(part(box(2.6, 1.28 / Math.cos(0.52), 0.2), M4x(0, hy + sh / 2 - 0.64, hl / 2 - 0.28 - Math.tan(0.52) * 0.64, -0.52, 0, 0), C));
  glacis.parts.push(part(box(0.7, 0.5, 0.5), M4x(-0.9, hy + sh / 2 - 0.1, hl / 2 - 0.3, -0.4, 0.3, 0), C)); // 驾驶员观察窗护罩
  glacis.parts.push(part(box(0.7, 0.5, 0.5), M4x(0.9, hy + sh / 2 - 0.1, hl / 2 - 0.3, -0.4, -0.3, 0), C));
  root.children.push(glacis);

  const lower = Z('lowerPlate', 60);
  lower.parts.push(part(box(2.6, sh * 0.72, 0.2), M4x(0, hy - sh * 0.14, hl / 2 - 0.04, -0.3, 0, 0), C));
  root.children.push(lower);

  const rear = Z('hullRear', 40);
  rear.parts.push(part(box(2.86, sh, 0.18), M4x(0, hy, -hl / 2 + 0.02, 0.25, 0, 0), C));
  engineDeck(Z('hullTop', 20), rear, 2.86, 1.30 + 0.53, -2.0, C);
  root.children.push(rear);

  const top = root.children[root.children.length - 2]; // hullTop 由 engineDeck 建立的引用? — 见下方说明
  // 注: engineDeck 的第一个参数挂格栅用, 这里直接补到 hullTop 分区
  root.children = root.children.filter(n => n.name !== 'hullTop');
  const topZ = Z('hullTop', 20);
  topZ.parts.push(part(box(2.86, 0.12, hl - 1.18), M4x(0, hy + sh / 2 + 0.06, -0.59), C));
  engineDeck(topZ, rear, 2.86, hy + sh / 2 + 0.08, -hl / 2 + 1.3, C);
  root.children.push(topZ);

  // 炮塔: 方形折线炮塔 + 后舱 + 鼓形指挥塔
  const T = { ring: [0, 1.86, 0.25], w: 2.0, l: 2.4, h: 0.8 };
  const turret = N('turret', { translation: T.ring });
  const ty = T.h / 2;
  const tFront = Z('turretFront', 80);
  tFront.parts.push(part(box(T.w, T.h, 0.2), M4x(0, ty, T.l / 2 - 0.28, -0.18, 0, 0), C));
  tFront.parts.push(part(box(T.w - 0.5, T.h - 0.2, 0.7), M4x(0, ty, -0.75), C));
  tFront.parts.push(part(box(1.3, 0.5, 0.8), M4x(0, ty, -1.45), C));       // 尾舱
  tFront.parts.push(part(cyl(0.06, 0.06, 1.5, 4), M4x(-0.8, T.h + 0.6, -1.2, 0.2, 0, 0.2), GUN_C)); // 天线
  turret.children.push(tFront);
  const tSide = Z('turretSide', 50);
  tSide.parts.push(part(box(0.16, T.h, T.l - 0.2), M4x(-T.w / 2, ty, -0.1, 0, 0, 0.1), C));
  tSide.parts.push(part(box(0.16, T.h, T.l - 0.2), M4x(T.w / 2, ty, -0.1, 0, 0, -0.1), C));
  turret.children.push(tSide);
  const tRear = Z('turretRear', 45);
  tRear.parts.push(part(box(T.w, T.h, 0.16), M4x(0, ty, -T.l / 2 + 0.42), C));
  turret.children.push(tRear);
  const tRoof = Z('turretRoof', 25);
  tRoof.parts.push(part(box(T.w - 0.15, 0.1, T.l - 0.3), M4x(0, T.h + 0.04, -0.1), C));
  tRoof.parts.push(part(cyl(0.34, 0.36, 0.26, 8), M4x(0.5, T.h + 0.16, -0.9), C));      // 指挥塔
  tRoof.parts.push(part(cyl(0.32, 0.32, 0.05, 8), M4x(0.5, T.h + 0.3, -0.9), C));
  tRoof.parts.push(part(cyl(0.26, 0.26, 0.05, 8), M4x(-0.45, T.h + 0.07, -0.3), C));
  turret.children.push(tRoof);
  const mantlet = Z('mantlet', 90);
  mantlet.parts.push(part(box(0.8, 0.62, 0.38), M4x(0, ty + 0.02, T.l / 2 + 0.1), C));
  mantlet.parts.push(part(cyl(0.2, 0.2, 0.3, 8), M4x(0.32, ty + 0.14, T.l / 2 + 0.24, Math.PI / 2, 0, 0), GUN_C)); // 瞄准镜
  turret.children.push(mantlet);
  turret.children.push(buildGun([0, 0.40, 1.20], 0.070, 3.2, GUN_C, true));
  root.children.push(turret);
  return root;
}

function buildTD() {
  const C = YGRAY;
  const root = N('td', { extras: { type: 'td' } });

  const tracks = Z('tracks', 20);
  runningGear(root, tracks, 1.10, 6, 0.42, 6.7, 0.84, 0, C); tracks.trackTex = true;
  root.children.push(tracks);

  const hw = 1.32, hy = 1.22, hl = 6.4, sh = 0.94;
  const hullSide = Z('hullSide', 45);
  hullSide.parts.push(part(box(0.18, sh, hl), M4x(-hw, hy, 0), C));
  hullSide.parts.push(part(box(0.18, sh, hl), M4x(hw, hy, 0), C));
  fenders(hullSide, hw, hy + sh / 2 + 0.05, 6.1, C);
  hullKit(hullSide, 2.64, hy + sh / 2 + 0.18, hl / 2 - 0.15, C);
  root.children.push(hullSide);

  const glacis = Z('glacis', 80);
  glacis.parts.push(part(box(2.5, 1.14 / Math.cos(0.78), 0.2), M4x(0, hy + sh / 2 - 0.57, hl / 2 - 0.3 - Math.tan(0.78) * 0.57, -0.78, 0, 0), C));
  root.children.push(glacis);
  const lower = Z('lowerPlate', 60);
  lower.parts.push(part(box(2.5, sh * 0.75, 0.2), M4x(0, hy - sh * 0.12, hl / 2 - 0.04, -0.3, 0, 0), C));
  root.children.push(lower);
  const rear = Z('hullRear', 40);
  rear.parts.push(part(box(2.64, sh, 0.18), M4x(0, hy, -hl / 2 + 0.02, 0.22, 0, 0), C));
  root.children.push(rear);
  const top = Z('hullTop', 20);
  top.parts.push(part(box(2.64, 0.12, hl - 1.59), M4x(0, hy + sh / 2 + 0.06, -0.795), C));
  engineDeck(top, rear, 2.64, hy + sh / 2 + 0.08, -hl / 2 + 1.2, C);
  root.children.push(top);

  // 战斗室: 大倾角首甲 + 猪头式炮盾(固定, 无炮塔)
  const cy = hy + sh / 2;   // 上车体顶面
  const mantlet = Z('mantlet', 120);
  mantlet.parts.push(part(box(2.3, 1.15, 0.22), M4x(0, cy + 0.62, hl / 2 - 0.5, -0.38, 0, 0), C)); // 战斗室首甲
  mantlet.parts.push(part(cyl(0.52, 0.62, 0.42, 12), M4x(0, cy + 0.58, hl / 2 - 0.12, Math.PI / 2 - 0.15, 0, 0), C)); // 猪头炮盾
  root.children.push(mantlet);

  const casSide = Z('turretSide', 45);
  casSide.parts.push(part(box(0.18, 1.15, 2.6), M4x(-hw + 0.05, cy + 0.55, hl / 2 - 1.5, 0, 0.22, 0), C));  // 战斗室侧斜板
  casSide.parts.push(part(box(0.18, 1.15, 2.6), M4x(hw - 0.05, cy + 0.55, hl / 2 - 1.5, 0, -0.22, 0), C));
  casSide.parts.push(part(cyl(0.015, 0.015, 1.4, 4), M4x(-hw + 0.3, cy + 1.5, -0.5, 0.3, 0, 0.2), GUN_C));
  root.children.push(casSide);

  const casTop = Z('turretRoof', 20);
  casTop.parts.push(part(box(2.3, 0.12, 2.9), M4x(0, cy + 1.12, hl / 2 - 1.35), C));
  casTop.parts.push(part(cyl(0.3, 0.32, 0.24, 8), M4x(-0.7, cy + 1.24, hl / 2 - 1.9), C));  // 舱门
  root.children.push(casTop);

  root.children.push(buildGun([0, cy + 0.58, hl / 2 + 0.1], 0.082, 3.5, GUN_C, true));
  return root;
}

function buildHeavy() {
  const C = DGRAY;
  const root = N('heavy', { extras: { type: 'heavy' } });

  const tracks = Z('tracks', 20);
  runningGear(root, tracks, 1.18, 7, 0.44, 7.0, 0.92, 0, C); tracks.trackTex = true;
  root.children.push(tracks);

  const hw = 1.45, hy = 1.38, hl = 6.7, sh = 1.14;
  const hullSide = Z('hullSide', 60);
  hullSide.parts.push(part(box(0.2, sh, hl), M4x(-hw, hy, 0), C));
  hullSide.parts.push(part(box(0.2, sh, hl), M4x(hw, hy, 0), C));
  fenders(hullSide, hw, hy + sh / 2 + 0.06, 6.4, C);
  hullSide.parts.push(part(box(0.06, 0.7, 5.2), M4x(-(hw + 0.4), hy + sh / 2 - 0.36, 0.2), C));  // 侧裙
  hullSide.parts.push(part(box(0.06, 0.7, 5.2), M4x(hw + 0.4, hy + sh / 2 - 0.36, 0.2), C));
  hullKit(hullSide, 3.0, hy + sh / 2 + 0.22, hl / 2 - 0.15, C);
  root.children.push(hullSide);

  const glacis = Z('glacis', 100);
  glacis.parts.push(part(box(2.9, 1.4 / Math.cos(0.87), 0.22), M4x(0, hy + sh / 2 - 0.7, hl / 2 - 0.34 - Math.tan(0.87) * 0.7, -0.87, 0, 0), C));
  glacis.parts.push(part(cyl(0.16, 0.16, 0.2, 8), M4x(0.95, hy + sh * 0.22, hl / 2 - 1.35, Math.PI / 2 - 0.87, 0, 0), GUN_C)); // 航向机枪
  glacis.parts.push(part(box(0.4, 0.35, 0.3), M4x(-0.95, hy + sh * 0.38, hl / 2 - 1.6, -0.5, 0, 0), C));               // 驾驶员观察塔
  root.children.push(glacis);
  const lower = Z('lowerPlate', 75);
  lower.parts.push(part(box(2.9, sh * 0.72, 0.22), M4x(0, hy - sh * 0.13, hl / 2 - 0.04, -0.28, 0, 0), C));
  root.children.push(lower);
  const rear = Z('hullRear', 50);
  rear.parts.push(part(box(3.1, sh, 0.2), M4x(0, hy, -hl / 2 + 0.02, 0.22, 0, 0), C));
  root.children.push(rear);
  const top = Z('hullTop', 22);
  top.parts.push(part(box(3.1, 0.14, hl - 2.12), M4x(0, hy + sh / 2 + 0.08, -1.06), C));
  engineDeck(top, rear, 3.1, hy + sh / 2 + 0.1, -hl / 2 + 1.3, C);
  root.children.push(top);

  // 炮塔: 大型铸炮塔 + 明显尾舱 + 双指挥塔
  const T = { ring: [0, 1.96, 0.35], w: 2.2, l: 2.6, h: 0.88 };
  const turret = N('turret', { translation: T.ring });
  const ty = T.h / 2;
  const tFront = Z('turretFront', 150);
  tFront.parts.push(part(cyl(1.12, 1.24, T.h, 18), M4x(0, ty, 0.1), C));
  tFront.parts.push(part(box(1.7, 0.8, 1.0), M4x(0, ty, -1.55), C));          // 尾舱
  tFront.parts.push(part(box(0.5, 0.35, 0.6), M4x(-0.9, T.h + 0.02, -1.3), C));
  tFront.parts.push(part(box(0.5, 0.35, 0.6), M4x(0.9, T.h + 0.02, -1.3), C));
  turret.children.push(tFront);
  const tSide = Z('turretSide', 80);
  tSide.parts.push(part(cyl(1.14, 1.24, 0.07, 18), M4x(0, T.h + 0.03, 0.1), C));
  turret.children.push(tSide);
  const tRear = Z('turretRear', 60);
  tRear.parts.push(part(cyl(0.5, 0.55, 0.4, 10), M4x(0, ty - 0.1, -1.75, 0, 0, 0), C));  // 后储物筒
  turret.children.push(tRear);
  const tRoof = Z('turretRoof', 25);
  tRoof.parts.push(part(cyl(1.1, 1.1, 0.1, 18), M4x(0, T.h + 0.07, 0.1), C));
  tRoof.parts.push(part(cyl(0.4, 0.42, 0.34, 8), M4x(-0.55, T.h + 0.24, -0.2), C));  // 车长指挥塔
  tRoof.parts.push(part(cyl(0.38, 0.38, 0.06, 8), M4x(-0.55, T.h + 0.42, -0.2), C));
  tRoof.parts.push(part(cyl(0.28, 0.3, 0.22, 8), M4x(0.62, T.h + 0.18, -0.5), C));   // 装填手塔
  tRoof.parts.push(part(cyl(0.017, 0.017, 1.8, 4), M4x(0.85, T.h + 0.8, -1.1, 0.2, 0, 0.18), GUN_C));
  turret.children.push(tRoof);
  const mantlet = Z('mantlet', 140);
  mantlet.parts.push(part(cyl(0.52, 0.52, 0.4, 14), M4x(0, ty + 0.03, T.l / 2 - 0.05, Math.PI / 2, 0, 0), C));
  mantlet.parts.push(part(box(1.0, 0.78, 0.35), M4x(0, ty + 0.02, T.l / 2 - 0.1), C));
  turret.children.push(mantlet);
  turret.children.push(buildGun([0, 0.44, 1.30], 0.088, 3.3, GUN_C, true));
  root.children.push(turret);
  return root;
}

/* ============ 主流程 ============ */
const TANKS = [
  { file: 'm4-sherman.glb', build: () => buildSherman() },
  { file: 'm4a3e8.glb', build: () => buildSherman({ type: 'sherman76', gunR: 0.07, gunLen: 3.15 }) },
  { file: 'm4a3e2-jumbo.glb', build: () => buildSherman({ type: 'jumbo', jumbo: true }) },
  { file: 'm18-hellcat.glb', build: buildHellcat },
  { file: 'enemy-medium.glb', build: buildMedium },
  { file: 'enemy-td.glb', build: buildTD },
  { file: 'enemy-heavy.glb', build: buildHeavy },
  ...ROSTER.map(T => ({ file: T.type + '.glb', build: () => (T.type === 'stug3' ? buildStug3(T) : buildRosterTank(T)), roster: true }))
];

/* ============ 部位 OBB/命中几何导出(阶段2) ============ */
// config.js 末尾已存在 window.SF 全局, partBoxes 直接挂 SF.CFG(数据字段, vm 沙箱安全)
function configTag() { return 'SF.CFG.partBoxes'; }
// 遍历节点树: 部位节点(extras.zone)的 parts 顶点已烘焙在【父空间】(车体区=root 局部,
// 炮塔区=turret 枢轴局部, 炮管=gun 枢轴局部; 部位节点自身无平移)。导出:
//   turretPivot/gunPivot(枢轴平移, gunParent='turret'|'root'), 每部位 {z,armor,c,h,p}:
//   c=父空间 AABB 中心, h=半长, p=所属空间('root'|'turret'|'gun')。同名分区多节点时合并 AABB。
function collectHitGeo(root, wantGeo) {
  const out = { turretPivot: null, gunPivot: null, gunParent: 'root', zones: wantGeo ? {} : [] };
  (function walk(n, space) {
    if (n.name === 'turret') out.turretPivot = n.translation || [0, 0, 0];
    if (n.name === 'gun') { out.gunPivot = n.translation || [0, 0, 0]; out.gunParent = space; }
    const mySpace = n.name === 'turret' ? 'turret' : (n.name === 'gun' ? 'gun' : space);
    if (n.extras && n.extras.zone && n.parts && n.parts.length) {
      if (wantGeo) {   // 基线台用: 原始三角面汤(父空间, 与 GLB 顶点同源)
        const z = n.extras.zone;
        let g = out.zones[z];
        if (!g) g = out.zones[z] = { z, armor: n.extras.armor || 0, p: mySpace, positions: [] };
        for (const pt of n.parts) for (const v of pt.positions) g.positions.push(v);
        return;
      }
      // 部位盒 = 每部件一个【有向】OBB(优先): part(geo, m) 的 m 携带真实位姿(含首上/侧斜甲倾角),
      // decompose 出 平移/四元数/半尺寸 —— 有向盒让斜面有真斜面法线(入射角/跳弹与 GLB 同口径)。
      // 大体积非 Box 部件(履带环 Extrude/铸造弧塔 Lathe/球盾 Sphere)是中空壳, 实心包络会把
      // 穿过缝隙/弧面的弹误记到本分区(阶段2 基线对账里 hullSide/tracks 漂移 10-13pp 的主因)
      // → 改体素覆盖: 三角面按 0.4m 采样标记 0.55m 格, 贪行合并成盒(轴对齐于父空间)。
      const z = n.extras.zone;
      for (const pt of n.parts) {
        if (!pt.localHalf) continue;   // part() 未记录本地几何时跳过(防御)
        // NaN 护栏: 个别车型参数缺项导致部件位姿 NaN(GLB 里该面片同样不可命中, 存量模型瑕疵), 跳过
        const bad = [...pt.localPos, ...pt.localHalf, ...(pt.voxels ? pt.voxels.flatMap(b => [...b.c, ...b.h]) : [])]
          .some(v => !Number.isFinite(v));
        if (bad) { process.exitCode = 0; continue; }
        if (pt.voxels) { for (const b of pt.voxels) out.zones.push({ z, armor: n.extras.armor || 0, p: mySpace, c: b.c, h: b.h }); continue; }
        out.zones.push({ z, armor: n.extras.armor || 0, p: mySpace, c: pt.localPos, q: pt.localQuat, h: pt.localHalf });
      }
    }
    for (const c of n.children || []) walk(c, mySpace);
  })(root, 'root');
  if (wantGeo) out.zones = Object.values(out.zones);
  return out;
}

/* ============ 命中几何烘焙(--bake-hitgeo): 抽取三角面汤 + 车体轮廓凸包 ============
   与 partBoxes(有向盒表)并存的第二判定数据源: 真·三角网, 零 THREE(浏览器/服务器同函数)。
   - zones[].tris: 每部位三角面(父空间, 9 浮点/三角形), 按 cell 网格抽取 —— 每格保留面积
     最大三角形, 三角形 3 顶点格+重心格四重标记保连续覆盖; gun/mantlet 用 0.05m 保炮管
     命中, 其余部位 0.1m(轮廓误差 ≤10cm, 交战视距外即"像素级")
   - zones[].bb: 部位 AABB(父空间) —— sim-engine 探针宽相位(先盒后网)
   - fp: 车体(根空间 hull 系与 tracks 区)XZ 投影凸包 —— 移动碰撞多边形(炮塔/炮管空间不入包:
     炮管外挑薄, 入凸包会吞掉车首形; 凸包顶点 1mm 量化)
   坐标统一 1mm 量化: JSON 体积减半 + 双侧确定性(判定精度需求远粗于此)。 */
function decimateTris(positions, cell) {
  const best = new Map();          // 格键 → {a: 面积, o: 三角形在 positions 中的偏移}
  const triN = (positions.length / 9) | 0;
  for (let t = 0; t < triN; t++) {
    const o = t * 9;
    const ax = positions[o], ay = positions[o + 1], az = positions[o + 2];
    const bx = positions[o + 3], by = positions[o + 4], bz = positions[o + 5];
    const cx = positions[o + 6], cy = positions[o + 7], cz = positions[o + 8];
    if (![ax, ay, az, bx, by, bz, cx, cy, cz].every(Number.isFinite)) continue;   // NaN 护栏(存量模型瑕疵, 同 part-boxes)
    const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
    const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
    const nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
    const area = Math.sqrt(nx * nx + ny * ny + nz * nz) * 0.5;
    if (!(area > 1e-9)) continue;   // 退化三角形(零面积)不入网格
    const mark = (x, y, z) => {
      const k = ((x / cell) | 0) + ',' + ((y / cell) | 0) + ',' + ((z / cell) | 0);
      const e = best.get(k);
      if (!e || area > e.a) best.set(k, { a: area, o });
    };
    mark(ax, ay, az); mark(bx, by, bz); mark(cx, cy, cz);
    mark((ax + bx + cx) / 3, (ay + by + cy) / 3, (az + bz + cz) / 3);
  }
  const seen = new Set(), out = [];
  for (const e of best.values()) {
    if (seen.has(e.o)) continue;
    seen.add(e.o);
    for (let i = 0; i < 9; i++) out.push(Math.round(positions[e.o + i] * 1000) / 1000);   // 1mm 量化
  }
  return out;
}

// XZ 投影凸包(单调链, 逆时针)
function convexHullXZ(pts) {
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

function bakeHitGeo(root) {
  const out = { turretPivot: null, gunPivot: null, gunParent: 'root', zones: [], fp: [] };
  const fpPts = [];
  (function walk(n, space) {
    if (n.name === 'turret') out.turretPivot = n.translation || [0, 0, 0];
    if (n.name === 'gun') { out.gunPivot = n.translation || [0, 0, 0]; out.gunParent = space; }
    const mySpace = n.name === 'turret' ? 'turret' : (n.name === 'gun' ? 'gun' : space);
    if (n.extras && n.extras.zone && n.parts && n.parts.length) {
      const z = n.extras.zone;
      const cell = (z === 'gun' || z === 'mantlet') ? 0.05 : 0.1;
      let tris = [];
      for (const pt of n.parts) tris = tris.concat(decimateTris(pt.positions, cell));
      if (tris.length) {
        let mnx = 1e9, mny = 1e9, mnz = 1e9, mxx = -1e9, mxy = -1e9, mxz = -1e9;
        for (let i = 0; i < tris.length; i += 3) {
          if (tris[i] < mnx) mnx = tris[i]; if (tris[i] > mxx) mxx = tris[i];
          if (tris[i + 1] < mny) mny = tris[i + 1]; if (tris[i + 1] > mxy) mxy = tris[i + 1];
          if (tris[i + 2] < mnz) mnz = tris[i + 2]; if (tris[i + 2] > mxz) mxz = tris[i + 2];
        }
        out.zones.push({ z, armor: n.extras.armor || 0, p: mySpace, bb: [mnx, mny, mnz, mxx, mxy, mxz], tris });
      }
      // 车体轮廓来源: 根空间非炮管区(履带最宽 + 车体各处); 炮塔/炮管空间不入凸包
      if (mySpace === 'root' && z !== 'gun' && z !== 'mantlet') {
        for (const pt of n.parts) {
          const P = pt.positions;
          for (let i = 0; i < P.length; i += 3) {
            if (!Number.isFinite(P[i]) || !Number.isFinite(P[i + 2])) continue;
            fpPts.push([P[i], P[i + 2]]);
          }
        }
      }
    }
    for (const c of n.children || []) walk(c, mySpace);
  })(root, 'root');
  const seen = new Set(), fp = [];
  for (const p of convexHullXZ(fpPts)) {
    const x = Math.round(p[0] * 1000) / 1000, z = Math.round(p[1] * 1000) / 1000;
    const k = x + ',' + z;
    if (seen.has(k)) continue;
    seen.add(k); fp.push(x, z);
  }
  out.fp = fp;
  return out;
}

const MODE = process.argv[2] || '';
if (MODE === '--part-boxes' || MODE === '--emit-hit-geo') {
  const CFJ = path.join(__dirname, '..', 'client', 'js', 'config.js');
  const stemToType = { 'm4-sherman': 'sherman', 'm4a3e8': 'sherman76', 'm4a3e2-jumbo': 'jumbo', 'm18-hellcat': 'hellcat', 'enemy-medium': 'medium', 'enemy-td': 'td', 'enemy-heavy': 'heavy' };
  const all = {};
  for (const t of TANKS) {
    wheelSeq = 0;
    const stem = t.file.replace(/\.glb$/, '');
    all[stemToType[stem] || stem] = collectHitGeo(t.build(), MODE === '--emit-hit-geo');
  }
  if (MODE === '--emit-hit-geo') {
    const outFile = process.argv[3] || '/tmp/hit-geo.json';
    fs.writeFileSync(outFile, JSON.stringify(all));
    console.log(`命中几何已导出 → ${outFile} (${(fs.statSync(outFile).size / 1e6).toFixed(1)}MB, ${Object.keys(all).length} 型)`);
  } else {
    const MARK_A = '/* [part-boxes:begin] 生成段(build-models.js --part-boxes), 勿手改 */';
    const MARK_B = '/* [part-boxes:end] */';
    const block = MARK_A + '\n' + configTag() + ' = ' + JSON.stringify(all) + ';\n' + MARK_B;
    let cfg = fs.readFileSync(CFJ, 'utf8');
    if (cfg.includes(MARK_A)) {
      const a = cfg.indexOf(MARK_A), b = cfg.indexOf(MARK_B);
      cfg = cfg.slice(0, a) + block + cfg.slice(b + MARK_B.length);
    } else {
      cfg = cfg.replace(/\s*$/, '\n\n' + block + '\n');
    }
    fs.writeFileSync(CFJ, cfg);
    console.log(`部位 OBB 表已写入 ${CFJ} (${Object.keys(all).length} 型, ${(block.length / 1024).toFixed(0)}KB)`);
  }
} else if (MODE === '--bake-hitgeo') {
  // 命中几何(抽取三角面汤 + 车体轮廓凸包) → client/assets/hitgeo/<type>.json(运行时按车型懒加载)
  const OUT = path.join(__dirname, '..', 'client', 'assets', 'hitgeo');
  fs.mkdirSync(OUT, { recursive: true });
  const stemToType = { 'm4-sherman': 'sherman', 'm4a3e8': 'sherman76', 'm4a3e2-jumbo': 'jumbo', 'm18-hellcat': 'hellcat', 'enemy-medium': 'medium', 'enemy-td': 'td', 'enemy-heavy': 'heavy' };
  let totalTris = 0, totalBytes = 0, nTypes = 0;
  for (const t of TANKS) {
    wheelSeq = 0;
    const stem = t.file.replace(/\.glb$/, '');
    const type = stemToType[stem] || stem;
    const g = bakeHitGeo(t.build());
    const buf = JSON.stringify(g);
    fs.writeFileSync(path.join(OUT, type + '.json'), buf);
    totalTris += g.zones.reduce((s, z) => s + z.tris.length / 9, 0);
    totalBytes += buf.length; nTypes++;
  }
  console.log(`命中几何已烘焙 → ${OUT} (${nTypes} 型, ${totalTris} 三角形, ${(totalBytes / 1e6).toFixed(1)}MB)`);
} else {

// 可选单车型过滤(试点迭代用): node tools/build-models.js <车型文件 stem 或引擎类型名>
// 例: node tools/build-models.js m4-sherman  → 只重生成 m4-sherman.glb(命中几何/partBoxes 不受影响)
const ONLY = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : '';
const want = (t) => !ONLY || t.file === ONLY + '.glb' || t.file.replace(/\.glb$/, '') === ONLY;
fs.mkdirSync(OUT_DIR, { recursive: true });
for (const t of TANKS) {
  if (!want(t)) continue;
  wheelSeq = 0;
  const root = t.build();
  // 契约自检: 分区齐全 + 枢轴存在 + 装甲数值正确
  const zones = {}, pivots = [];
  (function walk(n) {
    if (n.extras && n.extras.zone) zones[n.extras.zone] = n.extras.armor;
    if (['turret', 'gun', 'muzzle'].includes(n.name)) pivots.push(n.name);
    (n.children || []).forEach(walk);
  })(root);
  let need = ['tracks','glacis','lowerPlate','hullSide','hullRear','hullTop','turretFront','turretSide','turretRear','turretRoof','mantlet','gun'];
  const casemateTypes = new Set(ROSTER.filter(r => r.turret === 'casemate').map(r => r.type));   // 固定战斗室车型自动推导
  casemateTypes.add('enemy-td');   // 遗留敌人模型(非 ROSTER 构建)
  if (casemateTypes.has(t.file.replace('.glb', ''))) need = need.filter(z => z !== 'turretFront' && z !== 'turretRear');  // 固定战斗室: 无 turretFront/turretRear
  const missing = need.filter(z => !(z in zones));
  if (missing.length) throw new Error(`${t.file} 缺分区: ${missing}`);
  const triCount = (function cnt(n) { let s = 0; if (n.parts) for (const p of n.parts) s += p.positions.length / 9; for (const c of n.children || []) s += cnt(c); return s; })(root);
  writeGLB(path.join(OUT_DIR, t.file), root, TRACK_PNG);
  console.log(`✓ ${t.file}  三角面≈${triCount}  枢轴[${pivots.join(',')}]  分区${Object.keys(zones).length}个`);
}
console.log(`\nV2 模型完成 → ${OUT_DIR}`);
}
