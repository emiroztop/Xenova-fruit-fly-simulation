// 🔬 LLM Laboratuvarı: bir LLM, connectome üzerinde hipotez kurar, nöron tiplerini susturarak
// (lezyon) deney yapar, sonuçları ölçer ve rapor yazar.
//
// Araçlar (LLM bunları JSON ile çağırır):
//   list_types     — nöron tiplerini ara (ad, nörotransmitter, süper sınıf)
//   run_experiment — seçili tipleri sustur, bir davranış testini N kez tekrarla, ölç
//   finish         — raporu yaz ve bitir
import { launchThreat } from './threat.js';

const OLLAMA_URL = 'http://localhost:11434/api/chat';
const LAB_MODEL = 'qwen2.5:7b'; // ajan görevleri için 3b zayıf kalır; yoksa FALLBACK kullanılır
const FALLBACK_MODEL = 'qwen2.5:3b';
const MAX_STEPS = 12;
const MAX_LESION = 5000; // tek deneyde susturulabilecek en fazla nöron

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);
const round = (v, d = 1) => Math.round(v * 10 ** d) / 10 ** d;

// ---- Nöron seçimi ----
let index = null;
function buildIndex() {
  const neurons = window.flyNeurons;
  if (!neurons) return null;
  const byType = new Map(),
    byNT = new Map(),
    bySuper = new Map();
  const add = (map, key, i) => key && (map.get(key) ?? map.set(key, []).get(key)).push(i);
  neurons.forEach((r, i) => {
    add(byType, r[1], i);
    add(bySuper, r[2], i);
    add(byNT, r[4], i);
  });
  return { byType, byNT, bySuper };
}

// Seçici: "LC4", "type:LC4", "nt:octopamine", "superclass:visual_projection", "LC4:L" (sadece sol)
function resolve(selector) {
  index ??= buildIndex();
  const s = String(selector).trim();
  const [kindOrName, rest] = s.includes(':') ? s.split(/:(.+)/) : [s, null];
  let ids, label;
  if (kindOrName === 'nt') [ids, label] = [index.byNT.get(rest), `NT=${rest}`];
  else if (kindOrName === 'superclass') [ids, label] = [index.bySuper.get(rest), `süper sınıf=${rest}`];
  else {
    const name = kindOrName === 'type' ? rest : kindOrName;
    ids = index.byType.get(name);
    label = name;
    const side = kindOrName !== 'type' && (rest === 'L' || rest === 'R') ? rest : null;
    if (ids && side) {
      ids = ids.filter((i) => window.flyNeurons[i][3] === side);
      label += ` (${side === 'L' ? 'sol' : 'sağ'})`;
    }
  }
  return ids?.length ? { ids, label } : null;
}

export function listTypes(query = '') {
  index ??= buildIndex();
  if (!index) return 'Simülasyon hazır değil.';
  const q = query.toLowerCase();
  const rows = [...index.byType.entries()]
    .filter(([t]) => t.toLowerCase().includes(q))
    .sort((a, b) => a[0].length - b[0].length || b[1].length - a[1].length)
    .slice(0, 30)
    .map(([t, ids]) => `${t}(${ids.length})`);
  const nts = [...index.byNT.keys()].filter((k) => k.toLowerCase().includes(q)).map((k) => `nt:${k}`);
  return rows.length || nts.length ? [...rows, ...nts].join(', ') : 'Eşleşme yok.';
}

// ---- Nöral zaman ----
const now = () => window.flyPose?.time ?? 0;
// Nöral zamanda bekle (reset zamanı sıfırlasa bile doğru sayar)
async function waitNeural(seconds, isCancelled) {
  let elapsed = 0,
    last = now();
  const deadline = performance.now() + 60000;
  while (elapsed < seconds && !isCancelled() && performance.now() < deadline) {
    await sleep(30);
    const t = now();
    if (t >= last) elapsed += t - last;
    last = t;
  }
}

async function freshTrial(isCancelled) {
  const before = now();
  window.flyReset();
  // Yeni simülasyon adımı gelene kadar bekle (zaman sıfırlanır)
  const deadline = performance.now() + 5000;
  while (now() >= before && before > 0.05 && performance.now() < deadline && !isCancelled()) await sleep(30);
  await waitNeural(0.3, isCancelled); // ağ otursun
}

// Bir preset'i nöral süre boyunca tekrar tekrar sür
async function drive(key, seconds, everyMs, isCancelled) {
  let elapsed = 0,
    last = now(),
    lastPress = -Infinity;
  const deadline = performance.now() + 60000;
  while (elapsed < seconds && !isCancelled() && performance.now() < deadline) {
    if (performance.now() - lastPress > everyMs) {
      window.flyDrive(key);
      lastPress = performance.now();
    }
    await sleep(30);
    const t = now();
    if (t >= last) elapsed += t - last;
    last = t;
  }
  document.querySelector('#clear')?.click(); // uyarımı kes
}

// ---- Davranış testleri ----
const ASSAYS = {
  // Yaklaşan top: kaçış oldu mu, hangi açıda, ne kadar kala
  async escape({ bearing = 0 }, isCancelled) {
    const r = await launchThreat({ bearing, isCancelled });
    return r ? { escaped: r.escaped ? 1 : 0, theta: r.escaped ? r.theta : null, distance: r.escaped ? r.distance : null } : null;
  },
  // 2 nöral saniye yürüme sürüşü: alınan yol
  async walk(_, isCancelled) {
    const p0 = window.flyPose;
    await drive('walk', 2, 300, isCancelled);
    const p1 = window.flyPose;
    return { distance: Math.hypot(p1.x - p0.x, p1.z - p0.z) };
  },
  // 1.5 nöral saniye sola dönüş sürüşü: dönüş açısı
  async turn(_, isCancelled) {
    const y0 = window.flyPose.yaw;
    await drive('left', 1.5, 400, isCancelled);
    return { yawDeg: ((window.flyPose.yaw - y0) * 180) / Math.PI };
  },
};

function summarize(assay, trials) {
  const ok = trials.filter(Boolean);
  if (!ok.length) return { assay, trials: 0, note: 'ölçüm alınamadı' };
  if (assay === 'escape') {
    const esc = ok.filter((t) => t.escaped);
    return {
      assay,
      trials: ok.length,
      escapeRate: `${esc.length}/${ok.length}`,
      meanThetaDeg: esc.length ? round(mean(esc.map((t) => t.theta))) : null,
      meanDistanceMm: esc.length ? round(mean(esc.map((t) => t.distance))) : null,
    };
  }
  if (assay === 'walk') return { assay, trials: ok.length, meanDistanceMm: round(mean(ok.map((t) => t.distance))) };
  return { assay, trials: ok.length, meanYawDeg: round(mean(ok.map((t) => t.yawDeg))) };
}

// ---- Tek deney ----
export async function runExperiment({ lesion = [], assay = 'escape', trials = 4, bearing = 0 }, { isCancelled = () => false, log = () => {} } = {}) {
  if (!ASSAYS[assay]) return { error: `Bilinmeyen test: ${assay}. Seçenekler: ${Object.keys(ASSAYS).join(', ')}` };
  trials = Math.max(1, Math.min(10, trials | 0));
  const picked = [],
    missing = [];
  for (const s of lesion) {
    const r = resolve(s);
    r ? picked.push(r) : missing.push(s);
  }
  if (missing.length) {
    log(`⚠ Bulunamayan seçiciler: ${missing.join(', ')}`);
    return { error: `Bulunamayan seçiciler: ${missing.join(', ')}. list_types ile ara.` };
  }
  const ids = [...new Set(picked.flatMap((p) => p.ids))];
  if (ids.length > MAX_LESION) return { error: `Çok büyük lezyon (${ids.length} nöron, sınır ${MAX_LESION}).` };

  const label = picked.length ? picked.map((p) => `${p.label}[${p.ids.length}]`).join(' + ') : 'kontrol (lezyon yok)';
  log(`🧪 ${assay} · ${label} · ${trials} tekrar`);
  window.flyLesion(null, false, true); // önceki lezyonları kaldır
  if (ids.length) window.flyLesion(ids, true);
  const results = [];
  try {
    for (let k = 0; k < trials && !isCancelled(); k++) {
      await freshTrial(isCancelled);
      results.push(await ASSAYS[assay]({ bearing }, isCancelled));
    }
  } finally {
    window.flyLesion(null, false, true);
  }
  const summary = { lesion: label, silencedNeurons: ids.length, ...summarize(assay, results) };
  if (assay === 'escape') summary.bearingDeg = bearing;
  log('   → ' + JSON.stringify(summary));
  return summary;
}

// ---- LLM ajanı ----
const SYSTEM = `Sen bir sinirbilimcisin. Bir meyve sineğinin gerçek bağlantı haritası (MaleCNS connectome, 166.700 nöron)
üzerinde çalışan bir sızıntılı-entegre-ateşle (LIF) simülasyonunda deney yapıyorsun.
Görevin: kullanıcının sorusunu yanıtlamak için hipotez kur, nöron tiplerini susturarak (lezyon) deney yap, sonuçları yorumla.

Simülasyon hakkında bilmen gerekenler:
- Davranış, inen nöronların (DN) ateşleme hızından okunur: yürüme = DNp09/DNg100/DNg97, dönüş = DNa02/DNa11/DNg13,
  geri yürüme = MDN, kaçış/kalkış = DNp01 (100 Hz üstü).
- escape testi: sineğe yaklaşan bir top LC4 görsel nöronlarını uyarır; sinek kaçarsa kaçış oranı, açısı ve mesafesi ölçülür.
- walk testi: LC9 nöronları 2 sn uyarılır, alınan yol (mm) ölçülür. turn testi: sol LC9+DNa02 1.5 sn uyarılır, dönüş açısı ölçülür.
- Lezyon nöronu tamamen susturur (ne ateşler ne sinyal iletir). Uyarılan nöronu susturursan test girdisini de yok edersin.
- Seçiciler: "LC4", "LC4:L" (sadece sol), "nt:octopamine", "superclass:..."
- Her deney yavaştır; az ama iyi seçilmiş deney yap. Önce kontrol (lezyon: []) çalıştır.
- Bu simülasyon doğrulanmış bir sinek değildir; sonuçlar "bu modelde" geçerlidir. Sonuçları abartma.

Her adımda tek bir araç çağır, JSON döndür:
{"thought": "kısa düşünce", "tool": "list_types", "query": "LC"}
{"thought": "...", "tool": "run_experiment", "lesion": ["LC4"], "assay": "escape", "trials": 4, "bearing": 0}
{"thought": "...", "tool": "finish", "report": "Türkçe rapor: soru, deneyler (tablo gibi), bulgular, sınırlamalar, sonraki deney önerisi"}
En fazla ${MAX_STEPS} adımın var. Yeterli kanıt toplayınca finish ile bitir.`;

const SCHEMA = {
  type: 'object',
  properties: {
    thought: { type: 'string' },
    tool: { type: 'string', enum: ['list_types', 'run_experiment', 'finish'] },
    query: { type: 'string' },
    lesion: { type: 'array', items: { type: 'string' } },
    assay: { type: 'string', enum: Object.keys(ASSAYS) },
    trials: { type: 'integer' },
    bearing: { type: 'number' },
    report: { type: 'string' },
  },
  required: ['thought', 'tool'],
};

let model = LAB_MODEL;
async function ask(messages) {
  const res = await fetch(OLLAMA_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      stream: false,
      format: SCHEMA,
      keep_alive: '30m',
      options: { temperature: 0.3, num_ctx: 8192, num_predict: 900 },
      messages,
    }),
  });
  if (res.status === 404 && model !== FALLBACK_MODEL) {
    model = FALLBACK_MODEL;
    return { fallback: true };
  }
  if (!res.ok) throw Error(`Ollama hatası (HTTP ${res.status}): ${await res.text()}`);
  return JSON.parse((await res.json()).message.content);
}

export async function investigate(question, { isCancelled = () => false, log = () => {}, onReport = () => {} } = {}) {
  if (!window.flyLesion || !window.flyNeurons) throw Error('Simülasyon hazır değil veya main.js eklemeleri eksik.');
  const messages = [
    { role: 'system', content: SYSTEM },
    { role: 'user', content: `Soru: ${question}` },
  ];
  for (let step = 1; step <= MAX_STEPS && !isCancelled(); step++) {
    let action = await ask(messages);
    if (action.fallback) {
      log(`⚠ ${LAB_MODEL} bulunamadı, ${FALLBACK_MODEL} kullanılıyor (daha zayıf). İndirmek için: ollama pull ${LAB_MODEL}`);
      action = await ask(messages);
    }
    messages.push({ role: 'assistant', content: JSON.stringify(action) });
    log(`💭 ${action.thought}`);
    let result;
    if (action.tool === 'finish') {
      onReport(action.report || '(boş rapor)');
      return action.report;
    } else if (action.tool === 'list_types') {
      result = listTypes(action.query ?? '');
      log(`🔎 "${action.query}" → ${result.slice(0, 160)}${result.length > 160 ? '…' : ''}`);
    } else if (action.tool === 'run_experiment') {
      result = JSON.stringify(
        await runExperiment(
          { lesion: action.lesion ?? [], assay: action.assay, trials: action.trials ?? 4, bearing: action.bearing ?? 0 },
          { isCancelled, log },
        ),
      );
    } else result = 'Bilinmeyen araç.';
    const left = MAX_STEPS - step;
    messages.push({
      role: 'user',
      content: `Sonuç: ${result}\nKalan adım: ${left}.${left <= 2 ? ' Artık finish ile raporu yaz.' : ''}`,
    });
  }
  if (!isCancelled()) {
    messages.push({ role: 'user', content: 'Adımların bitti. Şimdi finish ile raporu yaz.' });
    const last = await ask(messages);
    onReport(last.report || '(rapor yazılamadı)');
    return last.report;
  }
  return null;
}

// ---- Panel ----
function buildPanel() {
  const panel = document.createElement('div');
  panel.id = 'lab-panel';
  panel.innerHTML = `
    <style>
      #lab-panel{position:fixed;right:16px;top:16px;z-index:9999;width:360px;background:rgba(14,22,30,.94);color:#e6edf3;
        border:1px solid #2ea043;border-radius:12px;padding:12px;font:13px/1.45 system-ui,sans-serif;box-shadow:0 8px 30px rgba(0,0,0,.4)}
      #lab-panel.min #lab-body{display:none}
      #lab-panel textarea{width:100%;box-sizing:border-box;height:52px;padding:8px;border-radius:8px;border:1px solid #444;background:#0d1117;color:#fff;resize:vertical}
      #lab-panel button{padding:7px 10px;border-radius:8px;border:0;background:#2ea043;color:#fff;cursor:pointer}
      #lab-panel button.secondary{background:#30363d}
      #lab-panel button:disabled{opacity:.5}
      #lab-log{margin-top:8px;max-height:200px;overflow:auto;white-space:pre-wrap;font-size:12px;color:#9fd5a8}
      #lab-report{margin-top:8px;max-height:260px;overflow:auto;white-space:pre-wrap;font-size:12px;background:#0d1117;border-radius:8px;padding:8px;display:none}
    </style>
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px">
      <b>🔬 Laboratuvar</b><button class="secondary" id="lab-min" title="Küçült">–</button>
    </div>
    <div id="lab-body">
      <textarea placeholder="ör. Kaçış tepkisi için hangi görsel nöron tipleri gerekli?"></textarea>
      <div style="display:flex;gap:6px;margin-top:6px">
        <button id="lab-go">Araştır</button>
        <button class="secondary" id="lab-stop" disabled>■ Durdur</button>
        <button class="secondary" id="lab-copy" style="margin-left:auto" disabled>Raporu kopyala</button>
      </div>
      <div id="lab-log"></div>
      <div id="lab-report"></div>
    </div>`;
  document.body.appendChild(panel);
  const $ = (s) => panel.querySelector(s);
  const logEl = $('#lab-log'),
    reportEl = $('#lab-report');
  const log = (t) => {
    logEl.textContent += t + '\n';
    logEl.scrollTop = logEl.scrollHeight;
  };
  let cancelled = false;
  $('#lab-min').onclick = () => panel.classList.toggle('min');
  $('#lab-stop').onclick = () => {
    cancelled = true;
    log('■ Durduruluyor…');
  };
  $('#lab-copy').onclick = () => navigator.clipboard?.writeText(reportEl.textContent);
  $('#lab-go').onclick = async () => {
    const q = $('textarea').value.trim();
    if (!q) return;
    if (!window.flyPose) return log('⚠ Önce simülasyonu başlat.');
    cancelled = false;
    logEl.textContent = '';
    reportEl.style.display = 'none';
    $('#lab-go').disabled = true;
    $('#lab-stop').disabled = false;
    $('#lab-copy').disabled = true;
    try {
      await investigate(q, {
        isCancelled: () => cancelled,
        log,
        onReport: (r) => {
          reportEl.textContent = r;
          reportEl.style.display = 'block';
          $('#lab-copy').disabled = false;
          log('📄 Rapor hazır');
        },
      });
    } catch (e) {
      log('⚠ ' + e.message);
      console.error(e);
    } finally {
      window.flyLesion?.(null, false, true);
      $('#lab-go').disabled = false;
      $('#lab-stop').disabled = true;
    }
  };
}

buildPanel();
window.flyLab = { runExperiment, listTypes, investigate };
