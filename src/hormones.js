// Nöromodülasyon katmanı: yapay hormon bezleri.
// Sinir ağı milisaniyelerle çalışır; hormonlar saniyelerle yükselip söner ve
// geniş etki alanına sahiptir. İlk hormon: oktopamin (böceklerde adrenalinin karşılığı).
//
// Akış: nöral aktivite (spike sayıları) -> salgılama sinyali -> hormon seviyesi (0..1)
//       -> etkiler (vücut: window.flyController.arousal; ileride: beyin parametreleri)
//
// Oktopamin artık kesintisiz bir oranla değil, şok dalgalarıyla salgılanır:
//   • LC4 aktivitesi yavaş bir EMA ile R_normal (olağan seviye) olarak izlenir.
//   • Aktivite R_normal'in belirgin üstüne çıkınca bir şok olayı başlar.
//   • Her olay log₁₀(1 + şok) ile ölçeklenen yükselme-plato-düşüş profili üretir.
//   • Art arda gelen olayların profilleri üst üste biner (şok dalgaları).
//   • Rezerv (alışma) toplam kapasiteyi sınırlar.

const hz = (spikes, n, dt) => (n ? spikes / (n * dt) : 0);
const clamp01 = (v) => Math.max(0, Math.min(1, v));

// ---- Genel hormon bezi (sabit salgılama için) ----
class Gland {
  constructor({ name, label, color, release, tauRise = 0.15, tauDecay = 6, habituation = null }) {
    Object.assign(this, { name, label, color, release, tauRise, tauDecay, habituation });
    this.level = 0; // dolaşımdaki hormon (0..1)
    this.reserve = 1; // alışma: tekrarlanan uyaranda salgılama azalır (0..1)
    this.signal = 0; // son salgılama sinyali
  }
  step(activity, dt) {
    const s = Math.max(0, this.release(activity));
    this.signal = s;
    const drive = clamp01(s) * this.reserve;
    // Hızlı yükselme (tauRise), yavaş sönme (tauDecay)
    if (drive > this.level) this.level += (drive - this.level) * (1 - Math.exp(-dt / this.tauRise));
    else this.level -= this.level * (1 - Math.exp(-dt / this.tauDecay));
    this.level = clamp01(this.level);
    if (this.habituation) {
      const { deplete, recoverTau } = this.habituation;
      this.reserve = clamp01(this.reserve - drive * deplete * dt + ((1 - this.reserve) * dt) / recoverTau);
    }
  }
  reset() {
    this.level = 0;
    this.reserve = 1;
    this.signal = 0;
  }
}

// ---- Şok dalgası üreten hormon bezi (oktopamin) ----
//
// Her şok olayı şu profile sahiptir:
//   yükselme: tauRise zaman sabitiyle 0 -> amp
//   plato:    plateauDur boyunca amp
//   düşüş:    fallTau zaman sabitiyle amp -> 0
//
// Olayların anlık değerleri toplanır (üst üste binme), sonra rezervle çarpılır.
class ShockGland {
  constructor({
    name,
    label,
    color,
    tauNormal = 30, // R_normal için yavaş EMA zaman sabiti (s)
    warmup = 0.5, // başlangıçta R_normal'ı hızla oturt (s)
    threshold = 12, // şok eşiği: R_normal üstü fazla aktivite (Hz)
    ampScale = 2, // amp = log10(1+şok) / ampScale, 0..1'e sıkıştırılır
    tauRise = 0.15, // yükselme zaman sabiti (s)
    plateauDur = 1.2, // plato süresi (s)
    fallTau = 3, // düşüş zaman sabiti (s)
    habituation = null,
  }) {
    Object.assign(this, {
      name,
      label,
      color,
      tauNormal,
      warmup,
      threshold,
      ampScale,
      tauRise,
      plateauDur,
      fallTau,
      habituation,
    });
    this.riseDur = tauRise * 3; // yükselme evresinin süresi (~%95 tamamlanma)
    this.level = 0;
    this.reserve = 1;
    this.signal = 0;
    this.R_normal = 0;
    this._warmupLeft = warmup;
    this.armed = true; // histerezis: yeni şok için hazır mı?
    this.waves = []; // aktif şok dalgaları
    this.lastShock = { amp: 0, phase: null, age: 0, wave: null };
  }

  step(activity, dt) {
    // 1) Olağan seviye (R_normal): başlangıçta hızlı, sonra yavaş EMA
    if (this._warmupLeft > 0) {
      this._warmupLeft -= dt;
      this.R_normal = activity.lc4;
    } else {
      this.R_normal += (activity.lc4 - this.R_normal) * (1 - Math.exp(-dt / this.tauNormal));
    }

    // 2) Şok tetiği (histerezisli)
    const excess = activity.lc4 - this.R_normal;
    if (!this.armed && excess < this.threshold * 0.5) this.armed = true;
    if (this.armed && excess > this.threshold) {
      this.armed = false;
      // log₁₀(1 + şok) ile ölçeklenen genlik
      const wave = { t: 0, amp: 0 };
      this.shapeWave(wave, excess);
      this.waves.push(wave);
      this.lastShock = { amp: wave.amp, phase: 'yükselme', age: 0, wave };
    }
    // Son dalga hâlâ yükselme/platodaysa şoku zirveye göre büyüt (tetik anına göre değil)
    const lw = this.lastShock.wave;
    if (lw && !this.armed && lw.t < lw.riseDur + lw.plateau && excess > lw.peak) {
      this.shapeWave(lw, excess);
      this.lastShock.amp = lw.amp;
    }

    // 3) Dalgaları ilerlet ve üst üste bindir
    let total = 0;
    for (let i = this.waves.length - 1; i >= 0; i--) {
      const w = this.waves[i];
      w.t += dt;
      const env = this.envelope(w);
      if (env < 1e-3 && w.t > w.riseDur + w.plateau + w.fallTau * 5) {
        this.waves.splice(i, 1);
        continue;
      }
      total += env;
    }

    // 4) Son şokun evresini güncelle
    if (this.lastShock.wave) {
      const w = this.lastShock.wave;
      this.lastShock.age = w.t;
      if (w.t < w.riseDur) this.lastShock.phase = 'yükselme';
      else if (w.t < w.riseDur + w.plateau) this.lastShock.phase = 'plato';
      else this.lastShock.phase = 'düşüş';
    }

    // 5) Rezerv (alışma): kapasite sınırı
    if (this.habituation) {
      const { deplete, recoverTau } = this.habituation;
      this.reserve = clamp01(this.reserve - total * deplete * dt + ((1 - this.reserve) * dt) / recoverTau);
    }

    this.signal = total;
    this.level = clamp01(total * this.reserve);
  }

  // Makaledeki gibi: şok seviyesi S = fazla aktivite / eşik, k = log₁₀(1 + S)
  //   yükselme ∝ 1/k (büyük şok hızlı yükselir), plato ∝ k, düşüş ∝ k (uzun sürer)
  // k = 1 olduğunda (S = 9) temel süreler kullanılır.
  shapeWave(w, excess) {
    const k = Math.max(0.3, Math.log10(1 + excess / this.threshold));
    w.peak = excess;
    w.amp = clamp01(Math.log10(1 + excess) / this.ampScale);
    w.riseTau = this.tauRise / k;
    w.riseDur = w.riseTau * 3;
    w.plateau = this.plateauDur * k;
    w.fallTau = this.fallTau * k;
  }

  // Tek bir dalganın zarfı (yükselme-plato-düşüş)
  envelope(w) {
    const t = w.t;
    if (t < w.riseDur) {
      const norm = 1 - Math.exp(-w.riseDur / w.riseTau);
      return (w.amp * (1 - Math.exp(-t / w.riseTau))) / norm;
    }
    const plateauEnd = w.riseDur + w.plateau;
    if (t < plateauEnd) return w.amp;
    return w.amp * Math.exp(-(t - plateauEnd) / w.fallTau);
  }

  // Panelde ek satır olarak gösterilecek şok bilgisi
  hudExtra() {
    const l = this.lastShock;
    if (!l || !l.amp) return '';
    const phaseColor = { yükselme: '#7ee787', plato: '#ffb86c', düşüş: '#8b949e' }[l.phase] || '#999';
    return (
      `<div style="display:flex;justify-content:space-between;color:${phaseColor};font-size:11px;margin-bottom:2px">` +
      `<span>son şok %${Math.round(l.amp * 100)}</span><span>${l.phase}</span></div>` +
      `<div style="color:#777;font-size:10px;margin-bottom:4px">R_normal ${this.R_normal.toFixed(0)} Hz</div>`
    );
  }

  reset() {
    this.level = 0;
    this.reserve = 1;
    this.signal = 0;
    this.R_normal = 0;
    this._warmupLeft = this.warmup;
    this.armed = true;
    this.waves = [];
    this.lastShock = { amp: 0, phase: null, age: 0, wave: null };
  }
}

// ---- Nöron grupları (connectome'dan) ----
let groups = null;
function buildGroups() {
  const neurons = window.flyNeurons;
  if (!neurons) return null;
  const g = { lc4: [], dnp01: [], octopamine: [] };
  neurons.forEach((row, i) => {
    const type = row[1],
      nt = row[4];
    if (type === 'LC4') g.lc4.push(i);
    if (type === 'DNp01') g.dnp01.push(i);
    if (nt === 'octopamine') g.octopamine.push(i);
  });
  g.sets = Object.fromEntries(Object.entries(g).map(([k, v]) => [k, new Set(v)]));
  return g;
}

export function getHormoneGroups() {
  groups ??= buildGroups();
  return groups;
}

// ---- Hormonlar ----
export const glands = {
  octopamine: new ShockGland({
    name: 'octopamine',
    label: 'Oktopamin',
    color: '#ff5a5f',
    // LC4 aktivitesi R_normal'in belirgin üstüne çıkınca şok dalgası üretir.
    tauNormal: 30,
    warmup: 0.5,
    threshold: 12,
    ampScale: 2,
    tauRise: 0.15,
    plateauDur: 1.2,
    fallTau: 3,
    habituation: { deplete: 0.25, recoverTau: 30 },
  }),
};

// Ölçülen aktivite (son adım, Hz) — panel ve deneyler için
export const activity = { lc4: 0, dnp01: 0, octopamine: 0 };

// ---- main.js her simülasyon adımında çağırır ----
export function neuroTick(firing, counts, dt) {
  groups ??= buildGroups();
  if (!groups || dt <= 0) return;
  const sums = { lc4: 0, dnp01: 0, octopamine: 0 };
  for (let j = 0; j < firing.length; j++) {
    const i = firing[j];
    for (const k in sums) if (groups.sets[k].has(i)) sums[k] += counts[j];
  }
  for (const k in sums) {
    // ani sıçramaları yumuşat (~50 ms)
    const now = hz(sums[k], groups[k].length, dt);
    activity[k] += (now - activity[k]) * (1 - Math.exp(-dt / 0.05));
  }
  for (const g of Object.values(glands)) g.step(activity, dt);
  applyEffects();
  updateHud();
}

// ---- Etkiler ----
function applyEffects() {
  const c = window.flyController;
  if (c) c.arousal = glands.octopamine.level; // controller.js bu değeri kullanır
}

export function resetHormones() {
  for (const g of Object.values(glands)) g.reset();
  for (const k in activity) activity[k] = 0;
  applyEffects();
  updateHud();
}

export function describeHormones() {
  const o = glands.octopamine;
  const mood = o.level > 0.6 ? 'panik halinde' : o.level > 0.3 ? 'gergin' : o.level > 0.1 ? 'tetikte' : 'sakin';
  const shock =
    o.lastShock && o.lastShock.amp > 0
      ? ` Son şok: %${Math.round(o.lastShock.amp * 100)} (${o.lastShock.phase}).`
      : '';
  return `Oktopamin %${Math.round(o.level * 100)} (sinek ${mood}).${shock}`;
}

// ---- Gösterge ----
let hud,
  lastHud = 0;
function updateHud() {
  if (performance.now() - lastHud < 100) return; // 10 kez/sn yeter
  lastHud = performance.now();
  if (!hud) {
    hud = document.createElement('div');
    hud.id = 'hormone-hud';
    hud.style.cssText =
      'position:fixed;left:16px;bottom:16px;z-index:9999;width:220px;padding:10px 12px;border-radius:12px;' +
      'background:rgba(20,16,32,.92);border:1px solid #6b5bd2;color:#eee;font:12px/1.5 system-ui,sans-serif';
    document.body.appendChild(hud);
  }
  const rows = Object.values(glands)
    .map((g) => {
      const extra = typeof g.hudExtra === 'function' ? g.hudExtra() : '';
      return `<div style="display:flex;justify-content:space-between"><span>${g.label}</span><span>${Math.round(
        g.level * 100,
      )}%</span></div>
      <div style="height:6px;background:#333;border-radius:3px;overflow:hidden;margin-bottom:4px">
        <div style="height:100%;width:${g.level * 100}%;background:${g.color};transition:width .1s"></div></div>
      ${extra}
      <div style="color:#999;font-size:11px">rezerv ${Math.round(g.reserve * 100)}%</div>`;
    })
    .join('');
  hud.innerHTML =
    `<div style="font-weight:600;margin-bottom:6px">🧪 Hormonlar</div>${rows}` +
    `<div style="color:#999;font-size:11px;margin-top:6px">LC4 ${activity.lc4.toFixed(0)} Hz · DNp01 ${activity.dnp01.toFixed(
      0,
    )} Hz<br>` +
    `OA nöronları ${activity.octopamine.toFixed(
      1,
    )} Hz <span title="Deney: gerçek oktopamin nöronları tehdide tepki veriyor mu?">ⓘ</span></div>`;
}

window.flyNeuroTick = neuroTick;
window.flyHormones = { glands, activity, resetHormones, describeHormones };