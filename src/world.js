// Dünya: yemler, engeller, tıklayarak yerleştirme ve engellerden kaçan rota planlama (A*).
// Koordinatlar: dünya (x, z) mm. Sahnede (X, Y, Z) = (z, x, yükseklik).
import * as THREE from 'three';

export const world = {
  foods: [], // { id, x, z, mesh }
  obstacles: [], // { id, x, z, r, mesh }
};
let nextId = 1;
let placeMode = null; // 'food' | 'obstacle' | null

const FLY_RADIUS = 2; // engellerle arasında bırakılacak güvenlik payı (mm)
let margin = FLY_RADIUS; // planlama sırasında geçici olarak küçülebilir

function sceneRoot() {
  return window.flyScene?.scene ?? null;
}

// Engel(ler)in içindeki bir noktayı en yakın serbest noktaya it
export function freePoint(p, m = margin) {
  let q = { x: p.x, z: p.z };
  for (let iter = 0; iter < 10; iter++) {
    let moved = false;
    for (const o of world.obstacles) {
      const dx = q.x - o.x,
        dz = q.z - o.z,
        d = Math.hypot(dx, dz),
        need = o.r + m + 0.1;
      if (d < need) {
        const ux = d > 1e-6 ? dx / d : 1,
          uz = d > 1e-6 ? dz / d : 0;
        q = { x: o.x + ux * need, z: o.z + uz * need };
        moved = true;
      }
    }
    if (!moved) break;
  }
  return q;
}

export function addFood(x, z) {
  ({ x, z } = freePoint({ x, z })); // engelin içine konduysa kenarına taşı
  const root = sceneRoot();
  const mesh = new THREE.Mesh(
    new THREE.SphereGeometry(0.7, 20, 14),
    new THREE.MeshStandardMaterial({ color: 0xffb020, emissive: 0x663300, roughness: 0.5 }),
  );
  mesh.position.set(z, x, 0.7);
  root?.add(mesh);
  const food = { id: nextId++, x, z, mesh };
  world.foods.push(food);
  return food;
}

export function addObstacle(x, z, r = 2.5) {
  const p = window.flyPose;
  if (p && Math.hypot(p.x - x, p.z - z) < r + FLY_RADIUS) return null; // sineğin üstüne koyma
  if (world.foods.some((f) => Math.hypot(f.x - x, f.z - z) < r + FLY_RADIUS)) return null; // yemin üstüne koyma
  const root = sceneRoot();
  const mesh = new THREE.Mesh(
    new THREE.CylinderGeometry(r, r, 3, 32),
    new THREE.MeshStandardMaterial({ color: 0x5a6b8c, roughness: 0.8 }),
  );
  mesh.rotation.x = Math.PI / 2; // silindiri dik koy (sahne Z yukarı)
  mesh.position.set(z, x, 1.5);
  root?.add(mesh);
  const obstacle = { id: nextId++, x, z, r, mesh };
  world.obstacles.push(obstacle);
  return obstacle;
}

export function removeFood(food) {
  sceneRoot()?.remove(food.mesh);
  world.foods = world.foods.filter((f) => f !== food);
}

export function clearWorld() {
  for (const o of [...world.foods, ...world.obstacles]) sceneRoot()?.remove(o.mesh);
  world.foods = [];
  world.obstacles = [];
}

export function nearestFood(p) {
  let best = null,
    bestD = Infinity;
  for (const f of world.foods) {
    const d = Math.hypot(f.x - p.x, f.z - p.z);
    if (d < bestD) {
      bestD = d;
      best = f;
    }
  }
  return best;
}

export function describeWorld(p) {
  const foods = world.foods
    .map((f) => `yem#${f.id}(${f.x.toFixed(1)}, ${f.z.toFixed(1)}; ${Math.hypot(f.x - p.x, f.z - p.z).toFixed(1)} mm)`)
    .join(', ');
  const obs = world.obstacles.map((o) => `engel#${o.id}(${o.x.toFixed(1)}, ${o.z.toFixed(1)}, r=${o.r})`).join(', ');
  return `Yemler: ${foods || 'yok'}. Engeller: ${obs || 'yok'}.`;
}

// ---- Tıklayarak yerleştirme ----
export function setPlaceMode(mode) {
  placeMode = mode;
  const canvas = window.flyScene?.canvas;
  if (canvas) canvas.style.cursor = mode ? 'crosshair' : '';
}

export function installPicking(onPlaced) {
  const scene = window.flyScene;
  if (!scene || scene.__worldPicking) return;
  scene.__worldPicking = true;
  const raycaster = new THREE.Raycaster();
  const plane = new THREE.Plane(new THREE.Vector3(0, 0, 1), 0); // zemin
  let down = null;
  // Sürükleme kamerayı döndürür; sadece kısa tıklamalar nesne koyar.
  scene.canvas.addEventListener('pointerdown', (e) => (down = { x: e.clientX, y: e.clientY }));
  scene.canvas.addEventListener('pointerup', (e) => {
    if (!placeMode || !down || Math.hypot(e.clientX - down.x, e.clientY - down.y) > 5) return;
    const rect = scene.canvas.getBoundingClientRect();
    const ndc = new THREE.Vector2(
      ((e.clientX - rect.left) / rect.width) * 2 - 1,
      -((e.clientY - rect.top) / rect.height) * 2 + 1,
    );
    raycaster.setFromCamera(ndc, scene.camera);
    const hit = new THREE.Vector3();
    if (!raycaster.ray.intersectPlane(plane, hit)) return;
    const x = hit.y,
      z = hit.x; // sahne -> dünya
    const obj = placeMode === 'food' ? addFood(x, z) : addObstacle(x, z);
    onPlaced?.(placeMode, obj);
  });
}

// ---- A* rota planlama: engellerin etrafından dolaşan yol ----
function blocked(x, z, m = margin) {
  return world.obstacles.some((o) => Math.hypot(o.x - x, o.z - z) < o.r + m);
}

function segmentClear(a, b) {
  const d = Math.hypot(b.x - a.x, b.z - a.z),
    n = Math.max(1, Math.ceil(d / 0.25));
  for (let k = 0; k <= n; k++) {
    const t = k / n;
    if (blocked(a.x + (b.x - a.x) * t, a.z + (b.z - a.z) * t)) return false;
  }
  return true;
}

// Önce geniş güvenlik payıyla dene; dar geçitler yüzünden yol yoksa payı küçült.
// Hiçbiri olmazsa hedefe en yakın ulaşılabilir noktaya giden yolu döndür.
export function planPath(start, goal) {
  const margins = [FLY_RADIUS, 1.2, 0.6];
  try {
    for (const [i, m] of margins.entries()) {
      margin = m;
      const path = planOnce(start, goal, 0.5, i === margins.length - 1);
      if (path) return path;
    }
    return null;
  } finally {
    margin = FLY_RADIUS;
  }
}

function planOnce(start, goal, cell = 0.5, allowPartial = false) {
  if (!world.obstacles.length || segmentClear(start, goal)) return [start, goal];
  // Sinek engele fazla yaklaştıysa önce dışarı çık; hedef engelin içindeyse kenarına git
  const realStart = start;
  start = freePoint(start);
  goal = freePoint(goal);
  if (start.x !== realStart.x || start.z !== realStart.z) {
    const rest = planOnce(start, goal, cell, allowPartial);
    return rest ? [realStart, ...rest] : null;
  }
  if (segmentClear(start, goal)) return [start, goal];

  // Izgara: başlangıç, hedef ve engelleri kapsayan kutu + pay
  const xs = [start.x, goal.x, ...world.obstacles.flatMap((o) => [o.x - o.r, o.x + o.r])];
  const zs = [start.z, goal.z, ...world.obstacles.flatMap((o) => [o.z - o.r, o.z + o.r])];
  const pad = 8,
    minX = Math.min(...xs) - pad,
    minZ = Math.min(...zs) - pad;
  const W = Math.ceil((Math.max(...xs) + pad - minX) / cell),
    H = Math.ceil((Math.max(...zs) + pad - minZ) / cell);
  if (W * H > 250000) return [start, goal]; // çok büyük alan: planlamadan düz git

  const toCell = (p) => [Math.round((p.x - minX) / cell), Math.round((p.z - minZ) / cell)];
  const toPoint = (i, j) => ({ x: minX + i * cell, z: minZ + j * cell });
  const key = (i, j) => j * W + i;
  const [si, sj] = toCell(start),
    [gi, gj] = toCell(goal);

  const g = new Float32Array(W * H).fill(Infinity),
    from = new Int32Array(W * H).fill(-1),
    closed = new Uint8Array(W * H);
  const open = [[0, si, sj]];
  g[key(si, sj)] = 0;
  const DIRS = [
    [1, 0, 1], [-1, 0, 1], [0, 1, 1], [0, -1, 1],
    [1, 1, Math.SQRT2], [1, -1, Math.SQRT2], [-1, 1, Math.SQRT2], [-1, -1, Math.SQRT2],
  ];
  let found = false,
    bestKey = key(si, sj),
    bestH = Math.hypot(gi - si, gj - sj);
  while (open.length) {
    // küçük ızgara için basit öncelik kuyruğu
    let bi = 0;
    for (let k = 1; k < open.length; k++) if (open[k][0] < open[bi][0]) bi = k;
    const [, i, j] = open.splice(bi, 1)[0];
    const kk = key(i, j);
    if (closed[kk]) continue;
    closed[kk] = 1;
    const h = Math.hypot(gi - i, gj - j);
    if (h < bestH) {
      bestH = h;
      bestKey = kk;
    }
    if (i === gi && j === gj) {
      found = true;
      break;
    }
    for (const [di, dj, cost] of DIRS) {
      const ni = i + di,
        nj = j + dj;
      if (ni < 0 || nj < 0 || ni >= W || nj >= H) continue;
      const nk = key(ni, nj);
      if (closed[nk]) continue;
      const pt = toPoint(ni, nj);
      if (blocked(pt.x, pt.z) && !(ni === gi && nj === gj)) continue;
      const ng = g[kk] + cost;
      if (ng < g[nk]) {
        g[nk] = ng;
        from[nk] = kk;
        open.push([ng + Math.hypot(gi - ni, gj - nj), ni, nj]);
      }
    }
  }
  if (!found && (!allowPartial || bestKey === key(si, sj))) return null;

  // Yolu geri izle (bulunamadıysa hedefe en yakın ulaşılan noktaya kadar)
  const endKey = found ? key(gi, gj) : bestKey;
  const cells = [];
  for (let k = endKey; k !== -1; k = from[k]) cells.push(toPoint(k % W, Math.floor(k / W)));
  cells.reverse();
  cells[0] = start;
  if (found) cells[cells.length - 1] = goal;
  else cells.partial = true;
  if (cells.length < 2) cells.push(cells[0]);

  // Sadeleştir: görüş hattı açık olan ara noktaları atla
  const out = [cells[0]];
  let anchor = 0;
  for (let k = 2; k < cells.length; k++) {
    if (!segmentClear(cells[anchor], cells[k])) {
      out.push(cells[k - 1]);
      anchor = k - 1;
    }
  }
  out.push(cells[cells.length - 1]);
  out.partial = !!cells.partial;
  return out;
}

// ---- Basit çarpışma: sinek engelin içine giremez, kenarından kayar ----
// main.js her simülasyon adımında window.flyCollide(controller) çağırır.
const BODY_RADIUS = 1.0;
export function collide(c) {
  if (!c || c.y >= 0.05) return false; // havadayken çarpışma yok
  let moved = false;
  for (const o of world.obstacles) {
    const dx = c.x - o.x,
      dz = c.z - o.z,
      d = Math.hypot(dx, dz),
      need = o.r + BODY_RADIUS;
    if (d < need) {
      const ux = d > 1e-6 ? dx / d : 1,
        uz = d > 1e-6 ? dz / d : 0;
      c.x = o.x + ux * need;
      c.z = o.z + uz * need;
      moved = true;
    }
  }
  return moved;
}
window.flyCollide = collide;
export function installCollision() {
  window.flyCollide = collide;
}
