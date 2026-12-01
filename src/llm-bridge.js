// LLM köprüsü: yazılı komut -> (yönlendirici | Ollama) -> eylem planı -> sinek.
// Simülasyonun mevcut butonlarını tetikler; konumu window.flyPose'dan okur.
import * as THREE from 'three';
import {
  world, clearWorld, installCollision, nearestFood, removeFood, describeWorld, setPlaceMode, installPicking, planPath,
} from './world.js';
import { launchThreat } from './threat.js';
import { describeHormones, resetHormones } from './hormones.js';

const OLLAMA_URL = 'http://localhost:11434/api/chat';
const MODEL = 'qwen2.5:3b';

// Sineğin "dili": simülasyondaki hazır uyarım kalıpları.
const ACTIONS = {
  walk: '[data-preset="walk"]', // iki taraflı LC9 -> ileri yürüme
  left: '[data-preset="left"]', // sol LC9 + DNa02 -> sola dönüş
  right: '[data-preset="right"]', // sağ LC9 + DNa02 -> sağa dönüş
  escape: '[data-preset="escape"]', // LC4 -> kaçış / uçuş
  rest: '#clear', // uyarımı kes, sinek dinlensin
  reset: '#reset', // ağı sıfırla
};
const SHAPES = ['circle', 'square', 'triangle', 'eight'];

// ---- Durum hafızası ----
const memory = {
  places: { başlangıç: { x: 0, z: 0 } }, // dünya koordinatı, mm
  history: [], // son komutlar ve planları
};

const SYSTEM_PROMPT = `Sen bir meyve sineği simülasyonunun komut çevirmenisin.
Kullanıcının (Türkçe veya İngilizce) komutunu, sineğin yapabildiği eylemlerden oluşan bir plana çevir.
Her mesajda sineğin güncel durumu ve kayıtlı yerler verilir; bağlam gereken komutlarda bunları kullan.
Eylemler:
- walk / left / right: yürü, sola dön, sağa dön (duration_ms ile)
- escape: kaç / uç / zıpla
- rest: dur, bekle; reset: sinir ağını sıfırla
- goto: sineğin şu anki yönüne göre git. forward_mm (ileri +, geri -), left_mm (sol +, sağ -)
- goto_world: dünya koordinatındaki bir noktaya git. x_mm, z_mm ver (kayıtlı yerler bu koordinatlarda)
- shape: şekil çiz. shape: circle | square | triangle | eight, size_mm: boyut (varsayılan 8)
- find_food: en yakın yeme git ve ye (engellerin etrafından otomatik dolaşır)
- collect_food: tüm yemleri en yakından başlayarak sırayla topla
- threat: sineğe doğru bir top fırlat (görsel tehdit). bearing_deg: 0 önden, 90 soldan, -90 sağdan, 180 arkadan
goto ve goto_world de engellerin etrafından otomatik dolaşır.
Mesafe içeren her "git" komutu goto'dur; left/right sadece mesafesiz "dön" içindir.
Çapraz yönlerde iki bileşen de mesafe × 0.7 olur.
Örnekler:
"5 mm sola git" -> {"action":"goto","forward_mm":0,"left_mm":5,"duration_ms":0}
"sağ arka çapraza 8 mm git" -> {"action":"goto","forward_mm":-5.6,"left_mm":-5.6,"duration_ms":0}
"başladığın yere dön" -> {"action":"goto_world","x_mm":0,"z_mm":0,"duration_ms":0}
"büyük bir kare çiz" -> {"action":"shape","shape":"square","size_mm":14,"duration_ms":0}
Kullanıcı soru soruyorsa (ör. "ne kadar yol gittin?") steps boş olsun, cevabı reply'a yaz.
Yapılamayan isteklerde steps boş olsun ve reply'da nedenini kısaca açıkla.
reply: kullanıcıya, onun dilinde tek kısa cümle. Sadece JSON döndür.`;

const SCHEMA = {
  type: 'object',
  properties: {
    reply: { type: 'string' },
    steps: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: [...Object.keys(ACTIONS), 'goto', 'goto_world', 'shape', 'find_food', 'collect_food', 'threat'],
          },
          bearing_deg: { type: 'number' },
          duration_ms: { type: 'integer' },
          forward_mm: { type: 'number' },
          left_mm: { type: 'number' },
          x_mm: { type: 'number' },
          z_mm: { type: 'number' },
          shape: { type: 'string', enum: SHAPES },
          size_mm: { type: 'number' },
        },
        required: ['action', 'duration_ms'],
      },
    },
  },
  required: ['reply', 'steps'],
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fmt = (v) => (Math.round(v * 10) / 10).toString();
let runToken = 0;

function poseNow() {
  return window.flyPose ?? { x: 0, z: 0, yaw: 0, behavior: 'At rest' };
}

function describeState() {
  const p = poseNow();
  const heading = Math.round((((p.yaw * 180) / Math.PI) % 360 + 360) % 360);
  const places = Object.entries(memory.places)
    .map(([n, q]) => `${n}=(${fmt(q.x)}, ${fmt(q.z)})`)
    .join(', ');
  return (
    `Konum: x=${fmt(p.x)} mm, z=${fmt(p.z)} mm; yön ${heading}°; davranış: ${p.behavior}; ` +
    `başlangıca uzaklık ${fmt(Math.hypot(p.x, p.z))} mm. Kayıtlı yerler: ${places}. ` +
    describeWorld(p) +
    ' ' +
    describeHormones()
  );
}

// ---- Yönlendirici: basit komutları LLM'siz, anında çöz ----
const SHAPE_WORDS = [
  [/daire|çember|yuvarlak|circle/, 'circle'],
  [/kare|square/, 'square'],
  [/üçgen|triangle/, 'triangle'],
  [/sekiz|\b8\b(?!\s*mm)|eight/, 'eight'],
];

function parseSimple(command) {
  const text = command.toLocaleLowerCase('tr').replace(/,/g, '.');

  // Tek parça komutlar: konum sorusu ve yer kaydetme
  if (/neredesin|konumun|nerdesin/.test(text)) return { reply: describeState(), steps: [] };
  const save = text.match(/(?:burayı|buraya)\s+["']?([\p{L}\d-]+)["']?\s*(?:olarak kaydet|de\b|adını ver)/u);
  if (save) {
    const p = poseNow();
    memory.places[save[1]] = { x: p.x, z: p.z };
    return { reply: `Burayı "${save[1]}" olarak kaydettim.`, steps: [] };
  }

  const parts = text
    .split(/\s*(?:\bsonra\b|\bardından\b|\bve\b|\bthen\b|\band\b|;|\.(?!\d))\s*/)
    .map((s) => s.trim())
    .filter(Boolean);
  const steps = [];
  for (const part of parts) {
    const num = part.match(/(\d+(?:\.\d+)?)\s*(?:mm|milimetre)/) ?? part.match(/(\d+(?:\.\d+)?)/);
    const n = num ? parseFloat(num[1]) : null;
    const has = (re) => re.test(part);
    const fwd = has(/ileri|\bön|düz/),
      back = has(/geri|arka/),
      left = has(/sol/),
      right = has(/sağ/);
    const shape = SHAPE_WORDS.find(([re]) => re.test(part))?.[1];
    const place = Object.keys(memory.places).find((name) => part.includes(name));

    if (has(/(tüm|bütün|hepsi).*yem|yemleri (topla|ye)|hepsini (ye|topla)/)) {
      steps.push({ action: 'collect_food', duration_ms: 0 });
      continue;
    }
    if (has(/yem|yiyecek|food/) && has(/git|bul|ye|find/)) {
      steps.push({ action: 'find_food', duration_ms: 0 });
      continue;
    }
    if (has(/top at|top fırlat|tehdit|saldır|korkut|threat/)) {
      const bearing = has(/sol/) ? 90 : has(/sağ/) ? -90 : has(/arka/) ? 180 : 0;
      steps.push({ action: 'threat', bearing_deg: bearing, duration_ms: 0 });
      continue;
    }
    if (shape && has(/çiz|yap|draw|dolaş/)) {
      const size = n ?? (has(/büyük/) ? 14 : has(/küçük/) ? 5 : 8);
      steps.push({ action: 'shape', shape, size_mm: size, duration_ms: 0 });
    } else if (has(/başladığın yer|başa dön|eve dön|başlangıç/)) {
      steps.push({ action: 'goto_world', x_mm: 0, z_mm: 0, duration_ms: 0 });
    } else if (place && has(/git|dön|gel/)) {
      const q = memory.places[place];
      steps.push({ action: 'goto_world', x_mm: q.x, z_mm: q.z, duration_ms: 0 });
    } else if (n !== null && has(/mm|milimetre|git|ilerle|yürü/) && (fwd || back || left || right || has(/git/))) {
      let f = fwd ? 1 : back ? -1 : 0,
        l = left ? 1 : right ? -1 : 0;
      if (!f && !l) f = 1;
      const scale = f && l ? n * Math.SQRT1_2 : n;
      steps.push({
        action: 'goto',
        forward_mm: +(f * scale).toFixed(1),
        left_mm: +(l * scale).toFixed(1),
        duration_ms: 0,
      });
    } else if (has(/kaç|uç|zıpla/)) steps.push({ action: 'escape', duration_ms: 1500 });
    else if (has(/dön/) && left) steps.push({ action: 'left', duration_ms: 1500 });
    else if (has(/dön/) && right) steps.push({ action: 'right', duration_ms: 1500 });
    else if (has(/sıfırla|reset/)) steps.push({ action: 'reset', duration_ms: 0 });
    else if (has(/dur|bekle|dinlen/)) steps.push({ action: 'rest', duration_ms: n ? n * 1000 : 1500 });
    else if (has(/yürü/))
      steps.push({ action: 'walk', duration_ms: has(/biraz/) ? 1500 : has(/uzun|çok/) ? 4000 : 2000 });
    else return null; // anlaşılmayan parça varsa tüm komutu LLM'ye bırak
  }
  return steps.length ? { reply: 'Anlaşıldı.', steps } : null;
}

async function askLLM(command) {
  const recent = memory.history
    .slice(-4)
    .map((h) => `"${h.command}" -> ${JSON.stringify(h.steps)}`)
    .join('\n');
  const content =
    `Durum: ${describeState()}\n` +
    (recent ? `Önceki komutlar:\n${recent}\n` : '') +
    `Komut: ${command}`;
  const res = await fetch(OLLAMA_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: MODEL,
      stream: false,
      format: SCHEMA,
      keep_alive: '30m',
      options: { temperature: 0.2, num_predict: 300, num_ctx: 2048 },
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content },
      ],
    }),
  });
  if (!res.ok) throw Error(`Ollama hatası (HTTP ${res.status}): ${await res.text()}`);
  const data = await res.json();
  return JSON.parse(data.message.content);
}

function press(action) {
  if (['walk', 'left', 'right', 'escape'].includes(action) && window.flyDrive?.(action)) return true;
  const el = document.querySelector(ACTIONS[action]);
  if (!el || el.disabled) return false;
  el.click();
  return true;
}

// Bir buton tek bir nöral darbe verir (~1-2.5 sn). Uzun süreler için darbeyi tekrarlarız.
async function runStep(step, token) {
  const duration = Math.max(300, Math.min(8000, step.duration_ms | 0));
  if (step.action === 'rest' || step.action === 'reset') {
    press(step.action);
    await sleep(step.action === 'reset' ? 1500 : duration);
    return;
  }
  const interval = step.action === 'left' || step.action === 'right' ? 1500 : 800;
  const end = performance.now() + duration;
  while (performance.now() < end) {
    if (token !== runToken) return;
    press(step.action);
    await sleep(Math.min(interval, end - performance.now()));
  }
}

// ---- Hedef ve rota işaretleri ----
let marker, trail;
function showTarget(x, z) {
  const world = window.flyScene?.scene;
  if (!world) return;
  if (!marker) {
    marker = new THREE.Mesh(
      new THREE.RingGeometry(0.6, 0.9, 40),
      new THREE.MeshBasicMaterial({ color: 0xff4fd8, side: THREE.DoubleSide }),
    );
    world.add(marker);
  }
  marker.position.set(z, x, 0.02); // sahne ekseni: (z, x, yükseklik)
  marker.visible = true;
}
function showRoute(points) {
  const world = window.flyScene?.scene;
  if (!world) return;
  if (trail) world.remove(trail);
  trail = null;
  if (!points?.length) return;
  const geometry = new THREE.BufferGeometry().setFromPoints(
    points.map((q) => new THREE.Vector3(q.z, q.x, 0.02)),
  );
  trail = new THREE.Line(geometry, new THREE.LineDashedMaterial({ color: 0xff4fd8, dashSize: 0.6, gapSize: 0.4 }));
  trail.computeLineDistances();
  world.add(trail);
}

// Sineğin yönüne göre (ileri, sol) -> dünya koordinatı. +yaw = sola.
function toWorld(p, f, l) {
  return {
    x: p.x + Math.sin(p.yaw) * f + Math.cos(p.yaw) * l,
    z: p.z + Math.cos(p.yaw) * f - Math.sin(p.yaw) * l,
  };
}

// ---- Kapalı döngü: dünya koordinatındaki bir noktaya git ----
async function driveTo(target, token, log, { tolerance = 1.5, stopAtEnd = true, quiet = false } = {}) {
  showTarget(target.x, target.z);
  const deadline = performance.now() + 60000;
  let state = 'idle',
    lastPress = 0,
    ok = false;
  while (token === runToken) {
    const q = poseNow(),
      dx = target.x - q.x,
      dz = target.z - q.z,
      dist = Math.hypot(dx, dz);
    if (dist < tolerance) {
      ok = true;
      break;
    }
    if (performance.now() > deadline) {
      log(`⚠ Süre doldu, hedefe ${dist.toFixed(1)} mm kaldı`);
      break;
    }
    let err = Math.atan2(dx, dz) - q.yaw;
    err = (Math.atan2(Math.sin(err), Math.cos(err)) * 180) / Math.PI; // -180..180 derece
    const want = Math.abs(err) > 30 ? (err > 0 ? 'left' : 'right') : 'walk';
    const now = performance.now();

    if (state !== 'walk' && want === 'walk' && Math.abs(err) < 12) {
      // Yön tuttu: dönüş darbesini kes ki sinek fazla dönmesin
      if (state === 'left' || state === 'right') press('rest');
      state = 'walk';
      lastPress = 0;
    } else if (want !== 'walk' && state !== want) {
      state = want;
      lastPress = 0;
      if (!quiet)
        log(`↻ ${want === 'left' ? 'Sola' : 'Sağa'} dönüyor (${Math.round(err)}°), mesafe ${dist.toFixed(1)} mm`);
    }
    const interval = state === 'walk' ? 800 : 1500;
    if (state !== 'idle' && now - lastPress > interval) {
      press(state);
      lastPress = now;
    }
    await sleep(200);
  }
  if (stopAtEnd) {
    press('rest');
    if (marker) marker.visible = false;
  }
  return ok;
}

// ---- Şekiller: sineğin yerel koordinatında (ileri, sol) köşe noktaları ----
function shapePoints(shape, size) {
  const s = Math.max(3, Math.min(30, size || 8));
  const circle = (r, dir, n = 48) =>
    Array.from({ length: n }, (_, k) => {
      const a = ((k + 1) / n) * Math.PI * 2;
      return [r * Math.sin(a), dir * (r - r * Math.cos(a))]; // sinek çemberin üstünden başlar
    });
  switch (shape) {
    case 'square':
      return [[s, 0], [s, s], [0, s], [0, 0]];
    case 'triangle':
      return [[s, 0], [s / 2, s * 0.866], [0, 0]];
    case 'eight':
      return [...circle(s / 2, 1, 40), ...circle(s / 2, -1, 40)];
    default:
      return circle(s / 2, 1, 48);
  }
}

// Köşeler arasını her 0.5 mm'de bir noktayla doldur
function densify(points, step = 0.5) {
  const out = [points[0]];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1],
      b = points[i],
      d = Math.hypot(b.x - a.x, b.z - a.z),
      n = Math.max(1, Math.ceil(d / step));
    for (let k = 1; k <= n; k++)
      out.push({ x: a.x + ((b.x - a.x) * k) / n, z: a.z + ((b.z - a.z) * k) / n });
  }
  return out;
}

// ---- Pure pursuit: rotayı durmadan, ileriye bakarak takip et ----
async function followPath(path, token, log, { lookahead = 3.5, tolerance = 1.5 } = {}) {
    let idx = 0,
    progress = 0,
    mode = 'walk',
    cycleStart = 0,
    turnUntil = 0,
    lastWalk = 0;
  const deadline = performance.now() + 120000;
  press('walk');

  while (token === runToken) {
    const q = poseNow(),
      now = performance.now();
    // Rotada sineğe en yakın noktayı bul (sadece ileriye, 20 mm'lik pencerede)
    let best = Infinity;
    for (let k = progress; k < Math.min(path.length, progress + 40); k++) {
      const d = Math.hypot(path[k].x - q.x, path[k].z - q.z);
      if (d < best) {
        best = d;
        progress = k;
      }
    }
    // Hedef halka: en yakın noktanın lookahead kadar önü (asla geri gitmez)
    idx = Math.min(path.length - 1, Math.max(idx, progress + Math.round(lookahead / 0.5)));
    const target = path[idx],
      dx = target.x - q.x,
      dz = target.z - q.z;
    showTarget(target.x, target.z);

    if (idx === path.length - 1 && Math.hypot(dx, dz) < tolerance) return true;
    if (now > deadline) {
      log('⚠ Süre doldu, şekil tamamlanamadı');
      return false;
    }

    let err = Math.atan2(dx, dz) - q.yaw;
    err = (Math.atan2(Math.sin(err), Math.cos(err)) * 180) / Math.PI;
    const side = err > 0 ? 'left' : 'right';

    if (Math.abs(err) > 50) {
      if (mode !== side) {
        press(side);
        mode = side;
        cycleStart = now;
      } else if (now - cycleStart > 1500) {
        press(side);
        cycleStart = now;
      }
    } else if (mode === 'turn-burst') {
      if (now > turnUntil) {
        press('walk');
        mode = 'walk';
        lastWalk = now;
        cycleStart = now;
      }
    } else {
      if (mode === 'left' || mode === 'right') {
        press('walk');
        mode = 'walk';
        lastWalk = now;
        cycleStart = now;
      }
      if (now - cycleStart > 500) {
        cycleStart = now;
        if (Math.abs(err) > 6) {
          press(side);
          mode = 'turn-burst';
          turnUntil = now + 100 + Math.min(1, Math.abs(err) / 45) * 400; // 100–500 ms
        } else {
          press('walk');
          lastWalk = now;
        }
      } else if (now - lastWalk > 800) {
        press('walk');
        lastWalk = now;
      }
    }
    await sleep(120);
  }
  return false;
}

async function runShape(step, token, log) {
  const start = poseNow();
  const corners = [
    { x: start.x, z: start.z },
    ...shapePoints(step.shape, step.size_mm).map(([f, l]) => toWorld(start, f, l)),
  ];
  const path = densify(corners);
  showRoute(corners);
  log(`✏️ ${step.shape} çiziliyor (${fmt(step.size_mm ?? 8)} mm)`);
  const ok = await followPath(path, token, log);
  press('rest');
  showRoute(null);
  if (marker) marker.visible = false;
  if (ok) log('✓ Şekil tamamlandı');
}

// ---- Engellerden kaçarak bir noktaya git ----
async function goToPoint(target, token, log) {
  const start = poseNow();
  const route = planPath({ x: start.x, z: start.z }, target);
  if (!route) {
    log('⚠ Hedefe giden yol yok (engelin içinde olabilir)');
    return false;
  }
  if (route.length === 2) return driveTo(route[1], token, log);
  log(`🧭 Engellerin etrafından rota planlandı (${route.length - 2} ara nokta)`);
  showRoute(route);
  const ok = await followPath(densify(route), token, log);
  press('rest');
  showRoute(null);
  if (marker) marker.visible = false;
  return ok;
}

async function eatFood(food, token, log) {
  log(`🍎 yem#${food.id}'e gidiliyor`);
  const ok = await goToPoint({ x: food.x, z: food.z }, token, log);
  if (ok && world.foods.includes(food)) {
    removeFood(food);
    log(`😋 yem#${food.id} yendi`);
  }
  return ok;
}

async function runPlan(plan, log) {
  const token = ++runToken;
  for (const [i, step] of plan.steps.entries()) {
    if (token !== runToken) return;
    const tag = `▶ ${i + 1}/${plan.steps.length}:`;
    if (step.action === 'goto') {
      const f = step.forward_mm ?? 0,
        l = step.left_mm ?? 0;
      log(`${tag} goto (${f} mm ileri, ${l} mm sol)`);
      if (await goToPoint(toWorld(poseNow(), f, l), token, log)) log('✓ Hedefe ulaşıldı');
    } else if (step.action === 'goto_world') {
      log(`${tag} noktaya git (${fmt(step.x_mm ?? 0)}, ${fmt(step.z_mm ?? 0)})`);
      if (await goToPoint({ x: step.x_mm ?? 0, z: step.z_mm ?? 0 }, token, log)) log('✓ Hedefe ulaşıldı');
    } else if (step.action === 'find_food') {
      const food = nearestFood(poseNow());
      if (!food) log('⚠ Sahnede yem yok. Önce 🍎 ile yem koy.');
      else await eatFood(food, token, log);
    } else if (step.action === 'threat') {
      log(`${tag} tehdit`);
      press('rest');
      await launchThreat({ bearing: step.bearing_deg ?? 0, isCancelled: () => token !== runToken, log });
      await sleep(800); // oktopamin platosuna ulaşsın
      log('🧪 ' + describeHormones());
    } else if (step.action === 'collect_food') {
      if (!world.foods.length) log('⚠ Sahnede yem yok. Önce 🍎 ile yem koy.');
      while (world.foods.length && token === runToken) {
        if (!(await eatFood(nearestFood(poseNow()), token, log))) break;
      }
    } else if (step.action === 'shape') {
      await runShape(step, token, log);
    } else if (ACTIONS[step.action]) {
      log(`${tag} ${step.action} (${step.duration_ms} ms)`);
      await runStep(step, token);
    }
  }
  if (token === runToken) {
    press('rest');
    log('✓ Tamamlandı');
  }
}

function buildPanel() {
  const panel = document.createElement('div');
  panel.id = 'llm-panel';
  panel.innerHTML = `
    <style>
      #llm-panel{position:fixed;right:16px;bottom:16px;z-index:9999;width:320px;
        background:rgba(20,16,32,.92);color:#eee;border:1px solid #6b5bd2;border-radius:12px;
        padding:12px;font:13px/1.4 system-ui,sans-serif;box-shadow:0 8px 30px rgba(0,0,0,.4)}
      #llm-panel form{display:flex;gap:6px}
      #llm-panel input{flex:1;padding:8px;border-radius:8px;border:1px solid #555;background:#111;color:#fff}
      #llm-panel button{padding:8px 10px;border-radius:8px;border:0;background:#6b5bd2;color:#fff;cursor:pointer}
      #llm-panel button:disabled{opacity:.5}
      #llm-tools{display:flex;gap:4px;margin-bottom:8px}
      #llm-tools button{flex:1;padding:6px 4px;font-size:12px;background:#3a3160}
      #llm-tools button.on{background:#6b5bd2}
      #llm-log{margin-top:8px;max-height:180px;overflow:auto;white-space:pre-wrap;font-size:12px;color:#cfc8ff}
    </style>
    <div style="font-weight:600;margin-bottom:8px">🪰 Sineğe komut ver</div>
    <div id="llm-tools">
      <button type="button" data-place="food">🍎 Yem koy</button>
      <button type="button" data-place="obstacle">🧱 Engel koy</button>
      <button type="button" data-place="">✋</button>
      <button type="button" id="llm-threat" title="Rastgele yönden tehdit">☄️</button>
      <button type="button" id="llm-clear-world" title="Dünyayı temizle">🗑</button>
    </div>
    <form>
      <input placeholder="ör. kare çiz, sonra başladığın yere dön" />
      <button type="submit">Gönder</button>
      <button type="button" id="llm-stop" title="Durdur">■</button>
    </form>
    <div id="llm-log"></div>`;
  document.body.appendChild(panel);

  const form = panel.querySelector('form');
  const input = panel.querySelector('input');
  const send = panel.querySelector('button[type=submit]');
  const logEl = panel.querySelector('#llm-log');
  const log = (t) => {
    logEl.textContent += t + '\n';
    logEl.scrollTop = logEl.scrollHeight;
  };

  for (const b of panel.querySelectorAll('[data-place]'))
    b.onclick = () => {
      if (!window.flyScene) return log('⚠ Önce simülasyonu başlat.');
      installCollision();
      installPicking((kind, obj) =>
        log(!obj ? '⚠ Buraya konamaz (sineğin veya bir yemin üstü)' : kind === 'food' ? '🍎 Yem kondu' : '🧱 Engel kondu'),
      );
      setPlaceMode(b.dataset.place || null);
      for (const o of panel.querySelectorAll('[data-place]')) o.classList.toggle('on', o === b && !!b.dataset.place);
      if (b.dataset.place) log('Zemine tıkla (sürüklemek kamerayı döndürür). Bitince ✋');
    };
  panel.querySelector('#llm-threat').onclick = () => {
    const bearing = [0, 90, -90, 180, 45, -45][Math.floor(Math.random() * 6)];
    void runPlan({ steps: [{ action: 'threat', bearing_deg: bearing, duration_ms: 0 }] }, log);
  };
  panel.querySelector('#llm-clear-world').onclick = () => {
    clearWorld();
    log('🗑 Dünya temizlendi');
  };

  panel.querySelector('#llm-stop').onclick = () => {
    runToken++;
    press('rest');
    showRoute(null);
    if (marker) marker.visible = false;
    log('■ Durduruldu');
  };

  // Reset butonu sineği başlangıca ışınlar; kayıtlı yerler geçersiz olur.
  document.querySelector('#reset')?.addEventListener('click', () => {
    memory.places = { başlangıç: { x: 0, z: 0 } };
    memory.history = [];
    resetHormones();
  });

  form.onsubmit = async (e) => {
    e.preventDefault();
    const command = input.value.trim();
    if (!command) return;
    if (!document.querySelector(ACTIONS.walk) || document.querySelector(ACTIONS.walk).disabled) {
      log('⚠ Önce simülasyonu başlat (Download & start).');
      return;
    }
    input.value = '';
    send.disabled = true;
    logEl.textContent = `> ${command}\n`;
    try {
      let plan = parseSimple(command);
      if (plan) log('⚡ Yönlendirici çözdü');
      else {
        log('… düşünüyor');
        plan = await askLLM(command);
      }
      log('🤖 ' + plan.reply);
      if (plan.steps?.length) {
        log('📋 ' + JSON.stringify(plan.steps));
        memory.history.push({ command, steps: plan.steps });
        if (memory.history.length > 10) memory.history.shift();
        await runPlan(plan, log);
      }
    } catch (err) {
      const ollama = /fetch|Ollama|JSON/i.test(err.message);
      log('⚠ ' + err.message + (ollama ? '\n(Ollama açık mı? Model indirildi mi?)' : ''));
      console.error(err);
    } finally {
      send.disabled = false;
    }
  };
}

buildPanel();
// Modeli önceden belleğe yükle (ilk komut beklemesin)
fetch('http://localhost:11434/api/generate', {
  method: 'POST',
  body: JSON.stringify({ model: MODEL, keep_alive: '30m' }),
}).catch(() => {});
