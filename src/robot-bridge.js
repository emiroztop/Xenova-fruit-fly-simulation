// src/robot-bridge.js — Sineğin beynini (FlyController) Web Serial üzerinden Mecanum araca bağlar.
// Chrome / Edge gerektirir (navigator.serial). Arduino UNO 115200 baud ile haberleşir.

const BAUD_RATE = 115200;
const SEND_INTERVAL_MS = 50; // 20 Hz
const MAX_PWM = 210;         // Maksimum motor gücü (0-255)
const DEADBAND_V = 0.15;     // mm/s altı durmuş sayılır
const DEADBAND_W = 0.15;     // rad/s altı dönmüyor sayılır

let port = null;
let writer = null;
let timer = null;
let connected = false;

async function sendLine(line) {
  if (!writer) return;
  try {
    await writer.write(line + '\n');
  } catch {
    await disconnect();
  }
}

function computeMotorCommand() {
  const c = window.flyController;
  if (!c) return { vx: 0, wz: 0, behavior: 'Bekleniyor' };

  const v = Math.abs(c.velocity) < DEADBAND_V ? 0 : c.velocity;
  const w = Math.abs(c.yawRate) < DEADBAND_W ? 0 : c.yawRate;

  // FlyController: normal yürüyüş ~8 mm/s, kaçış ~16-24 mm/s, dönüş ±3.8 rad/s
  const clamp = (x) => Math.max(-MAX_PWM, Math.min(MAX_PWM, Math.round(x)));
  const vx = clamp((v / 10) * MAX_PWM);
  const wz = clamp((w / 3.8) * MAX_PWM);

  return { vx, wz, behavior: c.behavior || 'At rest' };
}

async function connect() {
  if (!('serial' in navigator)) {
    updateUI('Web Serial desteklenmiyor (Chrome/Edge kullanın)', true);
    return;
  }
  try {
    port = await navigator.serial.requestPort();
    await port.open({ baudRate: BAUD_RATE });

    const encoder = new TextEncoderStream();
    encoder.readable.pipeTo(port.writable).catch(() => {});
    writer = encoder.writable.getWriter();

    connected = true;
    updateUI('Bağlı · Hazır');

    timer = setInterval(() => {
      const { vx, wz, behavior } = computeMotorCommand();
      void sendLine(`M,${vx},${wz}`);
      updateUI(`${behavior} · vx:${vx} wz:${wz}`);
    }, SEND_INTERVAL_MS);
  } catch (err) {
    if (err.name !== 'NotFoundError') {
      console.error('[robot-bridge]', err);
      updateUI('Bağlantı hatası', true);
    }
  }
}

async function disconnect() {
  clearInterval(timer);
  timer = null;
  connected = false;
  if (writer) {
    try {
      await writer.write('S\n');
      await writer.close();
    } catch {}
    writer = null;
  }
  if (port) {
    try {
      await port.close();
    } catch {}
    port = null;
  }
  updateUI('Bağlı değil');
}

// ---- Mini Arayüz ----
const panel = document.createElement('div');
panel.id = 'robot-bridge-panel';
panel.style.cssText = `
  position: fixed; bottom: 14px; left: 14px; z-index: 900;
  display: flex; align-items: center; gap: 8px;
  padding: 6px 10px; border-radius: 10px;
  background: rgba(16, 23, 29, 0.88); backdrop-filter: blur(8px);
  border: 1px solid rgba(255, 255, 255, 0.14);
  color: #e6edf3; font: 12px/1.2 Inter, system-ui, sans-serif;
  box-shadow: 0 4px 16px rgba(0,0,0,0.35);
`;

const btn = document.createElement('button');
btn.textContent = '🔌 Araca Bağlan';
btn.style.cssText = `
  padding: 5px 10px; border-radius: 7px; border: none; cursor: pointer;
  background: #2563eb; color: #fff; font: 600 12px Inter, system-ui, sans-serif;
`;

const stopBtn = document.createElement('button');
stopBtn.textContent = '⏹ Dur';
stopBtn.hidden = true;
stopBtn.style.cssText = `
  padding: 5px 8px; border-radius: 7px; border: none; cursor: pointer;
  background: #dc2626; color: #fff; font: 600 12px Inter, system-ui, sans-serif;
`;

const info = document.createElement('span');
info.textContent = 'Bağlı değil';
info.style.cssText = 'color: #9fb0c0; font-variant-numeric: tabular-nums;';

panel.append(btn, stopBtn, info);
document.body.appendChild(panel);

function updateUI(text, isError = false) {
  btn.textContent = connected ? '🔌 Bağlantıyı Kes' : '🔌 Araca Bağlan';
  btn.style.background = connected ? '#475569' : '#2563eb';
  stopBtn.hidden = !connected;
  info.textContent = text;
  info.style.color = isError ? '#f87171' : connected ? '#86efac' : '#9fb0c0';
}

btn.onclick = () => (connected ? disconnect() : connect());
stopBtn.onclick = () => sendLine('S');

window.addEventListener('beforeunload', () => {
  if (connected) void sendLine('S');
});

window.flyRobot = { connect, disconnect, stop: () => sendLine('S') };
