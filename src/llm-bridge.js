// LLM bridge: text command -> (router | Ollama) -> action plan -> fly.
// Triggers the simulation's existing buttons; reads the pose from window.flyPose.
import * as THREE from 'three';
import {
  world, clearWorld, installCollision, nearestFood, removeFood, describeWorld, setPlaceMode, installPicking, planPath,
} from './world.js';
import { launchThreat } from './threat.js';
import { describeHormones, resetHormones } from './hormones.js';

const OLLAMA_URL = 'http://localhost:11434/api/chat';
const MODEL = 'qwen2.5:3b';

// The fly's "language": the simulation's preset stimulation patterns.
const ACTIONS = {
  walk: '[data-preset="walk"]', // bilateral LC9 -> forward walking
  left: '[data-preset="left"]', // left LC9 + DNa02 -> left turn
  right: '[data-preset="right"]', // right LC9 + DNa02 -> right turn
  escape: '[data-preset="escape"]', // LC4 -> escape / flight
  rest: '#clear', // stop stimulation, let the fly rest
  reset: '#reset', // reset the network
};
const SHAPES = ['circle', 'square', 'triangle', 'eight'];

// Neural combos: [action, ms] sequences. All real left/right/walk/escape pulses.
const rep = (seq, n) => Array.from({ length: n }, () => seq).flat();
const COMBOS = {
  shake: rep([['left', 140], ['right', 140]], 7),
  zigzag: rep([['left', 600], ['walk', 500], ['right', 600], ['walk', 500]], 2),
  spin: [['left', 3500]], // spin in place
  escape_turn: [['escape', 1300], ['right', 1500], ['walk', 1000]], // escape, turn, move away
  dance: [...rep([['left', 400], ['right', 400]], 3), ['walk', 600], ['escape', 1200], ['right', 1500]],
};

async function runCombo(name, token, log) {
  const seq = COMBOS[name];
  if (!seq) return log(`⚠ Unknown combo: ${name}`);
  log(`🎬 combo: ${name}`);
  for (const [action, ms] of seq) {
    if (token !== runToken) return;
    if (ms < 300) { press(action); await sleep(ms); } // fast pulses: runStep clamps below 300 ms
    else await runStep({ action, duration_ms: ms }, token);
  }
}

// ---- State memory ----
const memory = {
  places: { start: { x: 0, z: 0 } }, // world coordinates, mm
  history: [], // recent commands and plans
};

const SYSTEM_PROMPT = `You are the command translator for a fruit fly simulation.
Translate the user's command into a plan made of actions the fly can perform.
Each message includes the fly's current state and saved places; use them for commands that need context.
Actions:
- walk / left / right: walk, turn left, turn right (with duration_ms)
- escape: escape / fly / jump
- rest: stop, wait; reset: reset the neural network
- goto: move relative to the fly's current heading. forward_mm (forward +, back -), left_mm (left +, right -)
- goto_world: go to a point in world coordinates. Give x_mm, z_mm (saved places use these coordinates)
- shape: draw a shape. shape: circle | square | triangle | eight, size_mm: size (default 8)
- combo: preset movement combo. combo: shake | zigzag | spin (spin in place) | escape_turn (escape and turn) | dance
- find_food: go to the nearest food and eat it (automatically avoids obstacles)
- collect_food: collect all food one by one, nearest first
- threat: launch a ball at the fly (visual threat). bearing_deg: 0 front, 90 left, -90 right, 180 behind
goto and goto_world also route around obstacles automatically.
Every "go" command with a distance is goto; left/right are only for "turn" without a distance.
For diagonal directions both components are distance × 0.7.
Examples:
"go 5 mm left" -> {"action":"goto","forward_mm":0,"left_mm":5,"duration_ms":0}
"go 8 mm diagonally back-right" -> {"action":"goto","forward_mm":-5.6,"left_mm":-5.6,"duration_ms":0}
"go back to where you started" -> {"action":"goto_world","x_mm":0,"z_mm":0,"duration_ms":0}
"draw a big square" -> {"action":"shape","shape":"square","size_mm":14,"duration_ms":0}
"do a little dance" -> {"action":"combo","combo":"dance","duration_ms":0}
If the user asks a question (e.g. "how far have you walked?"), leave steps empty and put the answer in reply.
For requests that cannot be done, leave steps empty and briefly explain why in reply.
reply: one short sentence to the user, in English. Return only JSON.`;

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
            enum: [...Object.keys(ACTIONS), 'goto', 'goto_world', 'shape', 'find_food', 'collect_food', 'threat', 'combo'],
          },
          bearing_deg: { type: 'number' },
          duration_ms: { type: 'integer' },
          forward_mm: { type: 'number' },
          left_mm: { type: 'number' },
          x_mm: { type: 'number' },
          z_mm: { type: 'number' },
          shape: { type: 'string', enum: SHAPES },
          combo: { type: 'string', enum: Object.keys(COMBOS) },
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
    `Position: x=${fmt(p.x)} mm, z=${fmt(p.z)} mm; heading ${heading}°; behavior: ${p.behavior}; ` +
    `distance from start ${fmt(Math.hypot(p.x, p.z))} mm. Saved places: ${places}. ` +
    describeWorld(p) +
    ' ' +
    describeHormones()
  );
}

// ---- Router: solve simple commands instantly, without the LLM ----
const SHAPE_WORDS = [
  [/circle|round/, 'circle'],
  [/square/, 'square'],
  [/triangle/, 'triangle'],
  [/eight|figure.?8|\b8\b(?!\s*mm)/, 'eight'],
];
const COMBO_WORDS = [
  [/shake|shiver|tremble|jitter/, 'shake'],
  [/zig.?zag/, 'zigzag'],
  [/escape and turn|flee and turn/, 'escape_turn'],
  [/spin|pirouette|turn around in place/, 'spin'],
  [/dance/, 'dance'],
];

function parseSimple(command) {
  const text = command.toLowerCase().replace(/,/g, '.');

  // Single-part commands: location question and saving a place
  if (/where are you|your position|your location/.test(text)) return { reply: describeState(), steps: [] };
  const save = text.match(/(?:save|call|name)\s+(?:this|here)(?:\s+place)?\s+(?:as\s+)?["']?([\p{L}\d-]+)["']?/u);
  if (save) {
    const p = poseNow();
    memory.places[save[1]] = { x: p.x, z: p.z };
    return { reply: `Saved this place as "${save[1]}".`, steps: [] };
  }

  const parts = text
    .split(/\s*(?:\bthen\b|\band then\b|\bafter that\b|\band\b(?! turn)|;|\.(?!\d))\s*/)
    .map((s) => s.trim())
    .filter(Boolean);
  const steps = [];
  for (const part of parts) {
    const num = part.match(/(\d+(?:\.\d+)?)\s*(?:mm|millimet)/) ?? part.match(/(\d+(?:\.\d+)?)/);
    const n = num ? parseFloat(num[1]) : null;
    const has = (re) => re.test(part);
    const fwd = has(/forward|ahead|straight|\bfront/),
      back = has(/back|backward|behind/),
      left = has(/left/),
      right = has(/right/);
    const shape = SHAPE_WORDS.find(([re]) => re.test(part))?.[1];
    const combo = COMBO_WORDS.find(([re]) => re.test(part))?.[1];
    const place = Object.keys(memory.places).find((name) => part.includes(name));

    if (combo) {
      steps.push({ action: 'combo', combo, duration_ms: 0 });
      continue;
    }
    if (has(/(all|every).*food|collect (the )?food|eat (it )?all/)) {
      steps.push({ action: 'collect_food', duration_ms: 0 });
      continue;
    }
    if (has(/food/) && has(/go|find|eat|get/)) {
      steps.push({ action: 'find_food', duration_ms: 0 });
      continue;
    }
    if (has(/throw|launch|threat|attack|scare/)) {
      const bearing = has(/left/) ? 90 : has(/right/) ? -90 : has(/behind|back/) ? 180 : 0;
      steps.push({ action: 'threat', bearing_deg: bearing, duration_ms: 0 });
      continue;
    }
    if (shape && has(/draw|make|trace|do|walk/)) {
      const size = n ?? (has(/big|large/) ? 14 : has(/small|little/) ? 5 : 8);
      steps.push({ action: 'shape', shape, size_mm: size, duration_ms: 0 });
    } else if (has(/where you started|back to (the )?start|go home|return home|starting point/)) {
      steps.push({ action: 'goto_world', x_mm: 0, z_mm: 0, duration_ms: 0 });
    } else if (place && has(/go|return|come/)) {
      const q = memory.places[place];
      steps.push({ action: 'goto_world', x_mm: q.x, z_mm: q.z, duration_ms: 0 });
    } else if (n !== null && has(/mm|millimet|go|move|walk/) && (fwd || back || left || right || has(/go|move/))) {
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
    } else if (has(/escape|flee|fly|jump|take off/)) steps.push({ action: 'escape', duration_ms: 1500 });
    else if (has(/turn/) && left) steps.push({ action: 'left', duration_ms: 1500 });
    else if (has(/turn/) && right) steps.push({ action: 'right', duration_ms: 1500 });
    else if (has(/reset/)) steps.push({ action: 'reset', duration_ms: 0 });
    else if (has(/stop|wait|rest|stay/)) steps.push({ action: 'rest', duration_ms: n ? n * 1000 : 1500 });
    else if (has(/walk/))
      steps.push({ action: 'walk', duration_ms: has(/a bit|a little/) ? 1500 : has(/long|a lot/) ? 4000 : 2000 });
    else return null; // if any part is not understood, hand the whole command to the LLM
  }
  return steps.length ? { reply: 'Got it.', steps } : null;
}

async function askLLM(command) {
  const recent = memory.history
    .slice(-4)
    .map((h) => `"${h.command}" -> ${JSON.stringify(h.steps)}`)
    .join('\n');
  const content =
    `State: ${describeState()}\n` +
    (recent ? `Previous commands:\n${recent}\n` : '') +
    `Command: ${command}`;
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
  if (!res.ok) throw Error(`Ollama error (HTTP ${res.status}): ${await res.text()}`);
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

// One button gives a single neural pulse (~1-2.5 s). For longer durations we repeat the pulse.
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

// ---- Target and route markers ----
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
  marker.position.set(z, x, 0.02); // scene axes: (z, x, height)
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

// (forward, left) relative to the fly's heading -> world coordinates. +yaw = left.
function toWorld(p, f, l) {
  return {
    x: p.x + Math.sin(p.yaw) * f + Math.cos(p.yaw) * l,
    z: p.z + Math.cos(p.yaw) * f - Math.sin(p.yaw) * l,
  };
}

// ---- Closed loop: go to a point in world coordinates ----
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
      log(`⚠ Timed out, ${dist.toFixed(1)} mm from target`);
      break;
    }
    let err = Math.atan2(dx, dz) - q.yaw;
    err = (Math.atan2(Math.sin(err), Math.cos(err)) * 180) / Math.PI; // -180..180 degrees
    const want = Math.abs(err) > 30 ? (err > 0 ? 'left' : 'right') : 'walk';
    const now = performance.now();

    if (state !== 'walk' && want === 'walk' && Math.abs(err) < 12) {
      // Heading locked: cut the turn pulse so the fly doesn't overshoot
      if (state === 'left' || state === 'right') press('rest');
      state = 'walk';
      lastPress = 0;
    } else if (want !== 'walk' && state !== want) {
      state = want;
      lastPress = 0;
      if (!quiet)
        log(`↻ Turning ${want} (${Math.round(err)}°), distance ${dist.toFixed(1)} mm`);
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

// ---- Shapes: corner points in the fly's local frame (forward, left) ----
function shapePoints(shape, size) {
  const s = Math.max(3, Math.min(30, size || 8));
  const circle = (r, dir, n = 48) =>
    Array.from({ length: n }, (_, k) => {
      const a = ((k + 1) / n) * Math.PI * 2;
      return [r * Math.sin(a), dir * (r - r * Math.cos(a))]; // the fly starts on the circle's edge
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

// Fill the gaps between corners with a point every 0.5 mm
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

// ---- Pure pursuit: follow the route continuously, looking ahead ----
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
    // Find the route point nearest the fly (forward only, within a 20 mm window)
    let best = Infinity;
    for (let k = progress; k < Math.min(path.length, progress + 40); k++) {
      const d = Math.hypot(path[k].x - q.x, path[k].z - q.z);
      if (d < best) {
        best = d;
        progress = k;
      }
    }
    // Target ring: lookahead ahead of the nearest point (never goes backward)
    idx = Math.min(path.length - 1, Math.max(idx, progress + Math.round(lookahead / 0.5)));
    const target = path[idx],
      dx = target.x - q.x,
      dz = target.z - q.z;
    showTarget(target.x, target.z);

    if (idx === path.length - 1 && Math.hypot(dx, dz) < tolerance) return true;
    if (now > deadline) {
      log('⚠ Timed out, shape not finished');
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
  log(`✏️ drawing ${step.shape} (${fmt(step.size_mm ?? 8)} mm)`);
  const ok = await followPath(path, token, log);
  press('rest');
  showRoute(null);
  if (marker) marker.visible = false;
  if (ok) log('✓ Shape finished');
}

// ---- Go to a point while avoiding obstacles ----
async function goToPoint(target, token, log) {
  const start = poseNow();
  const route = planPath({ x: start.x, z: start.z }, target);
  if (!route) {
    log('⚠ No path to the target (it may be inside an obstacle)');
    return false;
  }
  if (route.length === 2) return driveTo(route[1], token, log);
  log(`🧭 Planned a route around obstacles (${route.length - 2} waypoints)`);
  showRoute(route);
  const ok = await followPath(densify(route), token, log);
  press('rest');
  showRoute(null);
  if (marker) marker.visible = false;
  return ok;
}

async function eatFood(food, token, log) {
  log(`🍎 heading to food#${food.id}`);
  const ok = await goToPoint({ x: food.x, z: food.z }, token, log);
  if (ok && world.foods.includes(food)) {
    removeFood(food);
    log(`😋 ate food#${food.id}`);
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
      log(`${tag} goto (${f} mm forward, ${l} mm left)`);
      if (await goToPoint(toWorld(poseNow(), f, l), token, log)) log('✓ Reached target');
    } else if (step.action === 'goto_world') {
      log(`${tag} go to point (${fmt(step.x_mm ?? 0)}, ${fmt(step.z_mm ?? 0)})`);
      if (await goToPoint({ x: step.x_mm ?? 0, z: step.z_mm ?? 0 }, token, log)) log('✓ Reached target');
    } else if (step.action === 'find_food') {
      const food = nearestFood(poseNow());
      if (!food) log('⚠ No food in the scene. Place some with 🍎 first.');
      else await eatFood(food, token, log);
    } else if (step.action === 'threat') {
      log(`${tag} threat`);
      press('rest');
      await launchThreat({ bearing: step.bearing_deg ?? 0, isCancelled: () => token !== runToken, log });
      await sleep(800); // let octopamine reach its plateau
      log('🧪 ' + describeHormones());
    } else if (step.action === 'collect_food') {
      if (!world.foods.length) log('⚠ No food in the scene. Place some with 🍎 first.');
      while (world.foods.length && token === runToken) {
        if (!(await eatFood(nearestFood(poseNow()), token, log))) break;
      }
    } else if (step.action === 'combo') {
      await runCombo(step.combo, token, log);
    } else if (step.action === 'shape') {
      await runShape(step, token, log);
    } else if (ACTIONS[step.action]) {
      log(`${tag} ${step.action} (${step.duration_ms} ms)`);
      await runStep(step, token);
    }
  }
  if (token === runToken) {
    press('rest');
    log('✓ Done');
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
    <div style="font-weight:600;margin-bottom:8px">🪰 Command the fly</div>
    <div id="llm-tools">
      <button type="button" data-place="food">🍎 Food</button>
      <button type="button" data-place="obstacle">🧱 Obstacle</button>
      <button type="button" data-place="">✋</button>
      <button type="button" id="llm-threat" title="Threat from a random direction">☄️</button>
      <button type="button" id="llm-clear-world" title="Clear the world">🗑</button>
    </div>
    <form>
      <input placeholder="e.g. draw a square, then go back to where you started" />
      <button type="submit">Send</button>
      <button type="button" id="llm-stop" title="Stop">■</button>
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
      if (!window.flyScene) return log('⚠ Start the simulation first.');
      installCollision();
      installPicking((kind, obj) =>
        log(!obj ? "⚠ Can't place here (on the fly or on food)" : kind === 'food' ? '🍎 Food placed' : '🧱 Obstacle placed'),
      );
      setPlaceMode(b.dataset.place || null);
      for (const o of panel.querySelectorAll('[data-place]')) o.classList.toggle('on', o === b && !!b.dataset.place);
      if (b.dataset.place) log('Click the floor (dragging rotates the camera). Press ✋ when done.');
    };
  panel.querySelector('#llm-threat').onclick = () => {
    const bearing = [0, 90, -90, 180, 45, -45][Math.floor(Math.random() * 6)];
    void runPlan({ steps: [{ action: 'threat', bearing_deg: bearing, duration_ms: 0 }] }, log);
  };
  panel.querySelector('#llm-clear-world').onclick = () => {
    clearWorld();
    log('🗑 World cleared');
  };

  panel.querySelector('#llm-stop').onclick = () => {
    runToken++;
    press('rest');
    showRoute(null);
    if (marker) marker.visible = false;
    log('■ Stopped');
  };

  // The reset button teleports the fly to the start; saved places become invalid.
  document.querySelector('#reset')?.addEventListener('click', () => {
    memory.places = { start: { x: 0, z: 0 } };
    memory.history = [];
    resetHormones();
  });

  form.onsubmit = async (e) => {
    e.preventDefault();
    const command = input.value.trim();
    if (!command) return;
    if (!document.querySelector(ACTIONS.walk) || document.querySelector(ACTIONS.walk).disabled) {
      log('⚠ Start the simulation first (Download & start).');
      return;
    }
    input.value = '';
    send.disabled = true;
    logEl.textContent = `> ${command}\n`;
    try {
      let plan = parseSimple(command);
      if (plan) log('⚡ Solved by router');
      else {
        log('… thinking');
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
      log('⚠ ' + err.message + (ollama ? '\n(Is Ollama running? Is the model downloaded?)' : ''));
      console.error(err);
    } finally {
      send.disabled = false;
    }
  };
}

buildPanel();
// Preload the model into memory (so the first command doesn't wait)
fetch('http://localhost:11434/api/generate', {
  method: 'POST',
  body: JSON.stringify({ model: MODEL, keep_alive: '30m' }),
}).catch(() => {});