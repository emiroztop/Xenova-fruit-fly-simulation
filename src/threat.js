// Görsel tehdit: sineğe yaklaşan bir top. Topun sineğin gözünde kapladığı açı (looming)
// hesaplanır ve sol/sağ LC4 nöronlarına orantılı uyarım olarak verilir.
// Kaçışı buton değil, sinir ağının kendi aktivitesi (DNp01'e ulaşan sinyal) tetikler.
import * as THREE from 'three';

const BALL_RADIUS = 1.5; // mm
const START_DISTANCE = 30; // mm
const SPEED = 20; // mm / nöral saniye
const THETA_MIN = 8; // derece: bunun altında LC4 uyarılmaz
const THETA_MAX = 70; // derece: tam uyarım
const MAX_RATE = 220; // Hz

let lc4 = null; // { left: [], right: [] }

function lc4Groups() {
  if (lc4) return lc4;
  const neurons = window.flyNeurons;
  if (!neurons) return null;
  lc4 = { left: [], right: [] };
  neurons.forEach((row, i) => {
    if (row[1] !== 'LC4') return;
    if (row[3] === 'L') lc4.left.push(i);
    else if (row[3] === 'R') lc4.right.push(i);
  });
  return lc4;
}

// Yön: sineğin baktığı yöne göre derece. 0 = önden, 90 = soldan, -90 = sağdan, 180 = arkadan.
export async function launchThreat({ bearing = 0, isCancelled = () => false, log = () => {} } = {}) {
  const scene = window.flyScene,
    groups = lc4Groups();
  if (!scene || !window.flyPose || !groups || !window.flyStimulate) {
    log('⚠ Tehdit için main.js eklemeleri eksik (flyNeurons / flyStimulate).');
    return null;
  }
  const p0 = window.flyPose;
  const a = p0.yaw + (bearing * Math.PI) / 180;
  // Başlangıç: sineğin etrafında, verilen yönde 30 mm uzakta; hedef: sineğin o anki konumu
  const ball = { x: p0.x + Math.sin(a) * START_DISTANCE, z: p0.z + Math.cos(a) * START_DISTANCE, y: 2 };
  const aim = { x: p0.x, z: p0.z };
  const dir = { x: (aim.x - ball.x) / START_DISTANCE, z: (aim.z - ball.z) / START_DISTANCE };

  const mesh = new THREE.Mesh(
    new THREE.SphereGeometry(BALL_RADIUS, 32, 20),
    new THREE.MeshStandardMaterial({ color: 0xd62828, roughness: 0.4 }),
  );
  scene.scene.add(mesh);

  const side = bearing > 15 && bearing < 165 ? 'soldan' : bearing < -15 && bearing > -165 ? 'sağdan' : Math.abs(bearing) >= 165 ? 'arkadan' : 'önden';
  log(`☄️ Tehdit ${side} yaklaşıyor`);

  let lastTime = p0.time,
    travelled = 0,
    result = { escaped: false, theta: 0, distance: 0 },
    peakTheta = 0;
  const startedOnGround = p0.y < 0.05;

  while (!isCancelled()) {
    const p = window.flyPose;
    const dt = Math.max(0, Math.min(0.05, p.time - lastTime)); // nöral zaman
    lastTime = p.time;
    ball.x += dir.x * SPEED * dt;
    ball.z += dir.z * SPEED * dt;
    travelled += SPEED * dt;
    mesh.position.set(ball.z, ball.x, ball.y);

    // Sineğin gözünden: uzaklık, açısal büyüklük, yön
    const dx = ball.x - p.x,
      dz = ball.z - p.z,
      dy = ball.y - p.y;
    const d = Math.max(BALL_RADIUS + 0.01, Math.hypot(dx, dz, dy));
    const theta = (2 * Math.atan(BALL_RADIUS / d) * 180) / Math.PI;
    peakTheta = Math.max(peakTheta, theta);
    let rel = Math.atan2(dx, dz) - p.yaw;
    rel = Math.atan2(Math.sin(rel), Math.cos(rel)); // + = solda

    const drive = Math.max(0, Math.min(1, (theta - THETA_MIN) / (THETA_MAX - THETA_MIN)));
    if (drive > 0) {
      // Soldaki nesne sol gözü daha çok uyarır (önde/arkada ikisi eşit)
      const leftShare = 0.5 + 0.5 * Math.sin(rel);
      const rate = MAX_RATE * drive;
      const strengthL = rate * leftShare,
        strengthR = rate * (1 - leftShare);
      // İki gözü ayrı darbelerle uyar (zayıf taraf 15 Hz altındaysa atla)
      if (strengthL > 15) window.flyStimulate(groups.left, strengthL, true);
      if (strengthR > 15) window.flyStimulate(groups.right, strengthR, strengthL <= 15);
    }

    // Kaçış oldu mu? (davranışı sinir ağı belirliyor)
    if (startedOnGround && !result.escaped && p.y > 0.05) {
      result = { escaped: true, theta, distance: d - BALL_RADIUS };
      log(`🪰 Sinek kaçtı! Top gözünde ${theta.toFixed(0)}° iken, ${(d - BALL_RADIUS).toFixed(1)} mm kala`);
    }
    if (travelled > START_DISTANCE + 15) break; // top geçip gitti
    await new Promise((r) => setTimeout(r, 60));
  }

  scene.scene.remove(mesh);
  mesh.geometry.dispose();
  mesh.material.dispose();
  if (!result.escaped && !isCancelled())
    log(`😐 Sinek kaçmadı (en büyük görüntü ${peakTheta.toFixed(0)}°)`);
  return result;
}
