const $ = s => document.querySelector(s);
const STORE_KEY = 'nutri-tracker-v1';

const MEALS = { breakfast: 'Завтрак', lunch: 'Обед', dinner: 'Ужин', snack: 'Перекус' };
const ACTIVITY = {
  low: [1.2, 'Сидячий образ жизни'],
  light: [1.375, 'Лёгкая (тренировки 1–3 раза в неделю)'],
  mid: [1.55, 'Средняя (тренировки 3–5 раз в неделю)'],
  high: [1.725, 'Высокая (тренировки 6–7 раз в неделю)'],
};
const GOALS = {
  lose: [0.85, 2.0, 'Похудение'],
  keep: [1, 1.6, 'Поддержание веса'],
  gain: [1.1, 1.8, 'Набор массы'],
};
const STEP_GOAL = 8000;
const FOX = {
  hungry: { img: 'fox-hungry.svg', text: 'Лиса голодна' },
  full: { img: 'fox-full.svg', text: 'Лиса сыта' },
  lazy: { img: 'fox-lazy.svg', text: 'Лиса объелась и лентяйничает' },
};
const foxState = (eaten, goal) => eaten / goal < 0.75 ? 'hungry' : eaten / goal <= 1.1 ? 'full' : 'lazy';

let state = load();
let currentTab = 'diary';
let currentDate = fmtDate(new Date());
let addMeal = null;
let pending = null;
let pickList = [];
let reader = null;
let searchSeq = 0;

function load() {
  const base = { profile: null, days: {}, custom: [] };
  try { return { ...base, ...JSON.parse(localStorage.getItem(STORE_KEY)) }; }
  catch { return base; }
}
const save = () => localStorage.setItem(STORE_KEY, JSON.stringify(state));

function fmtDate(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function shiftDate(s, n) {
  const [y, m, d] = s.split('-').map(Number);
  return fmtDate(new Date(y, m - 1, d + n));
}
function lastDays(n) {
  const today = fmtDate(new Date());
  return Array.from({ length: n }, (_, i) => shiftDate(today, i - n + 1));
}
function day(date = currentDate) {
  return state.days[date] ??= { meals: [], water: 0, sleep: null, steps: 0 };
}

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const r1 = n => Math.round(n * 10) / 10;
const num = v => { const n = parseFloat(String(v).replace(',', '.')); return isFinite(n) ? n : 0; };
const calc = (per, grams) => ({ kcal: per.kcal * grams / 100, p: per.p * grams / 100, f: per.f * grams / 100, c: per.c * grams / 100 });
function totals(list) {
  return list.reduce((a, e) => {
    const x = calc(e.per, e.grams);
    a.kcal += x.kcal; a.p += x.p; a.f += x.f; a.c += x.c;
    return a;
  }, { kcal: 0, p: 0, f: 0, c: 0 });
}
function defaultMeal() {
  const h = new Date().getHours();
  return h < 11 ? 'breakfast' : h < 16 ? 'lunch' : h < 21 ? 'dinner' : 'snack';
}

/* ---------- расчёты ---------- */

function targets(p) {
  const bmr = 10 * p.weight + 6.25 * p.height - 5 * p.age + (p.sex === 'm' ? 5 : -161);
  const tdee = bmr * ACTIVITY[p.activity][0];
  const kcal = Math.round(tdee * GOALS[p.goal][0]);
  const protein = Math.round(p.weight * GOALS[p.goal][1]);
  const fat = Math.round(kcal * 0.25 / 9);
  const carbs = Math.max(0, Math.round((kcal - protein * 4 - fat * 9) / 4));
  return { bmr: Math.round(bmr), tdee: Math.round(tdee), kcal, protein, fat, carbs, water: Math.round(p.weight * 30) };
}

function bmi(p) {
  const hm = p.height / 100;
  const value = p.weight / (hm * hm);
  const cat = value < 18.5 ? 'Недостаточный вес' : value < 25 ? 'Норма' : value < 30 ? 'Избыточный вес' : 'Ожирение';
  return { value, cat, min: 18.5 * hm * hm, max: 24.9 * hm * hm };
}

function sleepHours(s) {
  if (!s) return 0;
  const toMin = t => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
  let m = toMin(s.wake) - toMin(s.bed);
  if (m <= 0) m += 1440;
  return m / 60;
}
function fmtH(h) {
  const m = Math.round(h * 60);
  return `${Math.floor(m / 60)} ч ${m % 60} мин`;
}

/* ---------- Open Food Facts ---------- */

function fromOFF(p) {
  const n = p.nutriments || {};
  const kcal = n['energy-kcal_100g'] ?? (n.energy_100g != null ? n.energy_100g / 4.184 : 0);
  return {
    name: p.product_name_ru || p.product_name || 'Без названия',
    brand: (p.brands || '').split(',')[0].trim(),
    per: { kcal: Math.round(kcal), p: r1(n.proteins_100g || 0), f: r1(n.fat_100g || 0), c: r1(n.carbohydrates_100g || 0) },
  };
}

const OFF_HOSTS = ['https://ru.openfoodfacts.org', 'https://world.openfoodfacts.org'];

async function searchFood(q) {
  const params = '&search_simple=1&action=process&json=1&page_size=30'
    + '&fields=code,product_name,product_name_ru,brands,nutriments&search_terms=' + encodeURIComponent(q);
  const results = await Promise.allSettled(
    OFF_HOSTS.map(host => fetch(host + '/cgi/search.pl?' + params).then(r => r.json()))
  );
  if (results.every(r => r.status === 'rejected')) throw new Error('network');
  const seen = new Set();
  const list = [];
  for (const r of results) {
    if (r.status !== 'fulfilled') continue;
    for (const p of r.value.products || []) {
      if (!(p.product_name || p.product_name_ru)) continue;
      const key = p.code || p.product_name;
      if (seen.has(key)) continue;
      seen.add(key);
      const prod = fromOFF(p);
      if (prod.per.kcal > 0) list.push(prod);
    }
  }
  return list;
}

async function lookupBarcode(code) {
  const res = await fetch(`https://world.openfoodfacts.org/api/v2/product/${code}.json?fields=product_name,product_name_ru,brands,nutriments`);
  const data = await res.json();
  return data.status === 1 ? fromOFF(data.product) : null;
}

/* ---------- модальные окна ---------- */

function openModal(html) {
  $('#modalCard').innerHTML = html;
  $('#modal').classList.remove('hidden');
}
function closeModal() {
  stopScan();
  $('#modal').classList.add('hidden');
}

function openAdd(meal) {
  addMeal = meal || defaultMeal();
  openModal(`
    <div class="sheet-head"><h2>Добавить: ${MEALS[addMeal]}</h2><button class="x" data-act="close">✕</button></div>
    <input id="q" class="input" type="search" placeholder="Поиск продукта, например «гречка»">
    <div class="row gap">
      <button class="btn" data-act="scan">📷 Штрихкод</button>
      <button class="btn ghost" data-act="custom">✏️ Свой продукт</button>
    </div>
    <div id="results" class="list"><p class="muted">Введите название продукта</p></div>`);
  const q = $('#q');
  let t;
  q.addEventListener('input', () => {
    clearTimeout(t);
    t = setTimeout(() => runSearch(q.value.trim()), 400);
  });
  q.focus();
}

const productRow = (p, i) => `<button class="prod" data-act="pick" data-i="${i}">
  <b>${esc(p.name)}</b>
  <span>${esc(p.brand)}${p.brand ? ' · ' : ''}${p.per.kcal} ккал на 100 г</span></button>`;

async function runSearch(q) {
  const seq = ++searchSeq;
  const box = $('#results');
  if (!box) return;
  if (q.length < 2) {
    box.innerHTML = '<p class="muted">Введите минимум 2 символа</p>';
    return;
  }
  box.innerHTML = '<p class="muted">Ищем…</p>';
  const local = state.custom.filter(p => p.name.toLowerCase().includes(q.toLowerCase()));
  let remote = [], failed = false;
  try { remote = await searchFood(q); } catch { failed = true; }
  if (seq !== searchSeq || !$('#results')) return;
  pickList = [...local, ...remote];
  const web = `https://yandex.ru/search/?text=${encodeURIComponent(q + ' калорийность БЖУ на 100 г')}`;
  box.innerHTML = (pickList.map(productRow).join('') || '<p class="muted">Ничего не найдено в базе.</p>')
    + (failed ? '<p class="muted">Нет связи с базой продуктов</p>' : '')
    + `<p class="muted"><a href="${web}" target="_blank" rel="noopener">Искать КБЖУ в интернете</a> и добавить вручную</p>`;
}

function showPortion(p, grams = 100) {
  pending = p;
  addMeal ||= defaultMeal();
  openModal(`
    <div class="sheet-head"><h2>${esc(p.name)}</h2><button class="x" data-act="close">✕</button></div>
    ${p.brand ? `<p class="muted">${esc(p.brand)}</p>` : ''}
    <p class="muted">На 100 г: ${p.per.kcal} ккал · Б ${p.per.p} · Ж ${p.per.f} · У ${p.per.c}</p>
    <div class="row gap">
      <label class="field">Граммы<input id="grams" class="input" type="number" inputmode="decimal" value="${grams}"></label>
      <label class="field">Приём<select id="meal" class="input">
        ${Object.entries(MEALS).map(([k, v]) => `<option value="${k}" ${k === addMeal ? 'selected' : ''}>${v}</option>`).join('')}
      </select></label>
    </div>
    <div id="preview" class="preview"></div>
    <button class="btn full" data-act="addEntry">Добавить в дневник</button>`);
  const update = () => {
    const t = calc(p.per, num($('#grams').value));
    $('#preview').textContent = `${Math.round(t.kcal)} ккал · Б ${r1(t.p)} · Ж ${r1(t.f)} · У ${r1(t.c)}`;
  };
  $('#grams').addEventListener('input', update);
  update();
}

function openCustom() {
  stopScan();
  openModal(`
    <div class="sheet-head"><h2>Свой продукт</h2><button class="x" data-act="close">✕</button></div>
    <p class="muted">Значения на 100 г — возьмите с упаковки</p>
    <label class="field">Название<input id="cn" class="input"></label>
    <div class="row gap">
      <label class="field">Ккал<input id="ck" class="input" inputmode="decimal"></label>
      <label class="field">Белки<input id="cp" class="input" inputmode="decimal"></label>
    </div>
    <div class="row gap">
      <label class="field">Жиры<input id="cf" class="input" inputmode="decimal"></label>
      <label class="field">Углеводы<input id="cc" class="input" inputmode="decimal"></label>
    </div>
    <button class="btn full" data-act="saveCustom">Далее</button>
    <button class="btn ghost full" data-act="back">Назад</button>`);
}

/* ---------- сканер штрихкода ---------- */

function openScanner() {
  stopScan();
  openModal(`
    <div class="sheet-head"><h2>Сканер штрихкода</h2><button class="x" data-act="close">✕</button></div>
    <div class="scanbox"><video id="video" playsinline muted autoplay></video><div class="frame"></div></div>
    <p id="scanMsg" class="muted">Наведите камеру на штрихкод на упаковке</p>
    <button class="btn ghost full" data-act="back">Назад к поиску</button>`);
  startScan();
}

function startScan() {
  if (!window.ZXing) {
    $('#scanMsg').textContent = 'Не загрузился модуль сканера. Нужен интернет.';
    return;
  }
  const hints = new Map([[ZXing.DecodeHintType.POSSIBLE_FORMATS, [
    ZXing.BarcodeFormat.EAN_13, ZXing.BarcodeFormat.EAN_8,
    ZXing.BarcodeFormat.UPC_A, ZXing.BarcodeFormat.UPC_E,
  ]]]);
  reader = new ZXing.BrowserMultiFormatReader(hints);
  reader.decodeFromConstraints({ video: { facingMode: 'environment' } }, $('#video'), onCode)
    .catch(() => {
      const m = $('#scanMsg');
      if (m) m.textContent = 'Нет доступа к камере. Разрешите её в Настройках → Safari → Камера.';
    });
}

async function onCode(result) {
  if (!result || !reader) return;
  const code = result.getText();
  stopScan();
  const m = $('#scanMsg');
  if (m) m.textContent = `Ищем ${code}…`;
  const prod = await lookupBarcode(code).catch(() => null);
  if (prod) {
    prod.barcode = code;
    showPortion(prod);
  } else {
    openModal(`
      <div class="sheet-head"><h2>Не найдено</h2><button class="x" data-act="close">✕</button></div>
      <p>Штрихкод <b>${esc(code)}</b> нет в базе Open Food Facts.</p>
      <p class="muted">Добавьте продукт вручную, он сохранится и будет находиться поиском.</p>
      <button class="btn full" data-act="custom">Добавить вручную</button>`);
  }
}

function stopScan() {
  if (reader) {
    try { reader.reset(); } catch {}
    reader = null;
  }
}

/* ---------- действия ---------- */

const actions = {
  close: () => closeModal(),
  back: () => { stopScan(); openAdd(addMeal); },
  scan: () => openScanner(),
  custom: () => openCustom(),
  pick: el => showPortion(pickList[+el.dataset.i]),

  saveCustom() {
    const name = $('#cn').value.trim();
    if (!name) return alert('Введите название');
    const prod = {
      name, brand: '',
      per: { kcal: Math.round(num($('#ck').value)), p: r1(num($('#cp').value)), f: r1(num($('#cf').value)), c: r1(num($('#cc').value)) },
    };
    state.custom = [prod, ...state.custom.filter(p => p.name !== name)];
    save();
    showPortion(prod);
  },

  addEntry() {
    const grams = num($('#grams').value);
    if (grams <= 0) return alert('Укажите количество граммов');
    day().meals.push({ id: Date.now().toString(36), meal: $('#meal').value, name: pending.name, grams, per: pending.per });
    save();
    closeModal();
    render();
  },

  addTo: el => openAdd(el.dataset.meal || null),

  delEntry(el) {
    if (!confirm('Удалить запись?')) return;
    const d = day();
    d.meals = d.meals.filter(e => e.id !== el.dataset.id);
    save();
    render();
  },

  shiftDay(el) {
    currentDate = shiftDate(currentDate, +el.dataset.n);
    render();
  },

  water(el) { addWater(+el.dataset.v); },
  waterCustom() {
    const v = num(prompt('Сколько миллилитров добавить? (минус — чтобы убрать)', '300'));
    if (v) addWater(v);
  },

  saveSleep() {
    const bed = $('#bed').value, wake = $('#wake').value;
    if (!bed || !wake) return alert('Укажите время сна и пробуждения');
    day().sleep = { bed, wake, q: +$('#quality').value };
    save();
    render();
  },

  saveProfile() {
    const p = {
      sex: $('#sex').value,
      age: num($('#age').value),
      height: num($('#height').value),
      weight: num($('#weight').value),
      activity: $('#activity').value,
      goal: $('#goal').value,
    };
    if (!(p.age > 0 && p.height > 0 && p.weight > 0)) return alert('Заполните возраст, рост и вес');
    state.profile = p;
    save();
    render();
  },

  saveSteps() {
    day().steps = Math.max(0, Math.round(num($('#steps').value)));
    save();
    render();
  },

  async importClipboard() {
    let text = '';
    try { text = await navigator.clipboard.readText(); } catch {}
    if (!text || !applyImport(text)) {
      const pasted = prompt('Вставьте данные из команды, например:\nsteps=8200&bed=23:10&wake=07:05', '');
      if (pasted) applyImport(pasted);
    }
    render();
  },
};

function addWater(v) {
  const d = day();
  d.water = Math.max(0, d.water + v);
  save();
  render();
}

function applyImport(text) {
  const params = new URLSearchParams(text.trim().replace(/^[?#]/, ''));
  const date = /^\d{4}-\d{2}-\d{2}$/.test(params.get('date') || '') ? params.get('date') : fmtDate(new Date());
  const d = day(date);
  const got = [];
  if (params.has('steps')) {
    d.steps = Math.max(0, Math.round(num(params.get('steps'))));
    got.push(`шаги ${d.steps}`);
  }
  const bed = params.get('bed') || '', wake = params.get('wake') || '';
  if (/^\d{1,2}:\d{2}$/.test(bed) && /^\d{1,2}:\d{2}$/.test(wake)) {
    d.sleep = { bed, wake, q: num(params.get('q')) || d.sleep?.q || 4 };
    got.push(`сон ${fmtH(sleepHours(d.sleep))}`);
  }
  if (!got.length) return false;
  currentDate = date;
  save();
  alert(`Из «Здоровья» сохранено за ${date}: ${got.join(', ')}`);
  return true;
}

/* ---------- экраны ---------- */

function dateBar() {
  const isToday = currentDate === fmtDate(new Date());
  return `<div class="datebar">
    <button class="ibtn" data-act="shiftDay" data-n="-1">‹</button>
    <label>${isToday ? 'Сегодня' : ''}<br><input type="date" id="dateInput" value="${currentDate}"></label>
    <button class="ibtn" data-act="shiftDay" data-n="1">›</button>
  </div>`;
}

const macro = (name, val, target, color) => `<div class="macro">
  <div class="mrow"><span>${name}</span><span>${r1(val)}${target ? ' / ' + target : ''} г</span></div>
  <div class="bar thin"><div style="width:${target ? Math.min(100, val / target * 100) : 0}%;background:${color}"></div></div>
</div>`;

const entryRow = e => {
  const x = calc(e.per, e.grams);
  return `<div class="entry">
    <div class="ename"><b>${esc(e.name)}</b><span class="muted">${e.grams} г · Б ${r1(x.p)} · Ж ${r1(x.f)} · У ${r1(x.c)}</span></div>
    <div class="ekcal">${Math.round(x.kcal)}</div>
    <button class="ibtn small" data-act="delEntry" data-id="${e.id}" aria-label="Удалить">✕</button>
  </div>`;
};

function renderDiary() {
  const t = state.profile ? targets(state.profile) : null;
  const d = day();
  const tot = totals(d.meals);
  const goal = t ? t.kcal : 0;
  const left = goal - tot.kcal;
  const pc = goal ? Math.min(100, tot.kcal / goal * 100) : 0;

  const summary = `<div class="card">
    <div class="kcal-head">
      <div><div class="big">${Math.round(tot.kcal)}</div><div class="muted">ккал съедено${goal ? ' из ' + goal : ''}</div></div>
      ${goal ? `<div class="kcal-right">
        <img class="fox" src="${FOX[foxState(tot.kcal, goal)].img}" alt="${FOX[foxState(tot.kcal, goal)].text}">
        <div class="left ${left < 0 ? 'over' : ''}">${left >= 0 ? Math.round(left) + ' осталось' : Math.round(-left) + ' сверх нормы'}</div>
      </div>` : ''}
    </div>
    ${goal ? `<div class="bar"><div style="width:${pc}%"></div></div>` : ''}
    ${macro('Белки', tot.p, t?.protein, '#3b82f6')}
    ${macro('Жиры', tot.f, t?.fat, '#f59e0b')}
    ${macro('Углеводы', tot.c, t?.carbs, '#a855f7')}
    ${t ? '' : '<p class="muted">Заполните профиль во вкладке «Профиль», чтобы видеть свои нормы</p>'}
  </div>`;

  const sections = Object.entries(MEALS).map(([key, label]) => {
    const items = d.meals.filter(e => e.meal === key);
    return `<div class="card">
      <div class="sec-head"><h3>${label}</h3><span class="muted">${Math.round(totals(items).kcal)} ккал</span></div>
      ${items.map(entryRow).join('')}
      <button class="link" data-act="addTo" data-meal="${key}">+ Добавить</button>
    </div>`;
  }).join('');

  return dateBar() + summary + sections + `<button class="fab" data-act="addTo" aria-label="Добавить продукт">+</button>`;
}

function renderWater() {
  const d = day();
  const goal = state.profile ? targets(state.profile).water : 2000;
  const pc = Math.min(100, d.water / goal * 100);
  const hist = lastDays(7).map(date => {
    const w = state.days[date]?.water || 0;
    return `<div class="hbar"><div class="fill"><i style="height:${Math.min(100, w / goal * 100)}%"></i></div><span>${date.slice(8)}</span></div>`;
  }).join('');

  return dateBar() + `
    <div class="card center">
      <div class="water-circle" style="--p:${pc}"><b>${d.water}</b><span>из ${goal} мл</span></div>
      <div class="row gap wrap">
        ${[150, 250, 500].map(v => `<button class="btn" data-act="water" data-v="${v}">+${v} мл</button>`).join('')}
      </div>
      <div class="row gap">
        <button class="btn ghost" data-act="water" data-v="-250">−250 мл</button>
        <button class="btn ghost" data-act="waterCustom">Другое…</button>
      </div>
      <p class="muted">Норма: 30 мл на 1 кг веса</p>
    </div>
    <div class="card"><h3>Последние 7 дней</h3><div class="hist">${hist}</div></div>`;
}

function renderSleep() {
  const s = day().sleep;
  const recent = lastDays(7).map(date => ({ date, h: sleepHours(state.days[date]?.sleep) }));
  const withData = recent.filter(r => r.h);
  const avg = withData.length ? withData.reduce((a, r) => a + r.h, 0) / withData.length : 0;

  return dateBar() + `
    <div class="card">
      <h3>Сон перед этим днём</h3>
      <p class="muted">Запись относится к дате пробуждения: ${currentDate}</p>
      <div class="row gap">
        <label class="field">Лёг спать<input id="bed" type="time" class="input" value="${s?.bed || '23:00'}"></label>
        <label class="field">Проснулся<input id="wake" type="time" class="input" value="${s?.wake || '07:00'}"></label>
      </div>
      <label class="field">Качество сна
        <select id="quality" class="input">
          ${[5, 4, 3, 2, 1].map(q => `<option value="${q}" ${s?.q === q ? 'selected' : ''}>${'★'.repeat(q)}${'☆'.repeat(5 - q)}</option>`).join('')}
        </select>
      </label>
      <button class="btn full" data-act="saveSleep">Сохранить</button>
      ${s ? `<p class="big" style="font-size:22px;margin-top:12px">Спал ${fmtH(sleepHours(s))}</p>` : ''}
    </div>
    <div class="card">
      <h3>Среднее за 7 дней: ${avg ? fmtH(avg) : '—'}</h3>
      <p class="muted">Норма: 8 ч · Синие столбцы — норма выполнена</p>
      <div class="hist">${recent.map(r => `<div class="hbar"><div class="fill"><i style="height:${Math.min(100, r.h / 10 * 100)}%;background:${r.h >= 8 ? '#818cf8' : '#c7d2fe'}"></i></div><span>${r.date.slice(8)}</span></div>`).join('')}</div>
    </div>`;
}

function renderActivity() {
  const steps = day().steps || 0;
  const pc = Math.min(100, steps / STEP_GOAL * 100);
  const fmtSteps = n => Math.round(n).toLocaleString('ru-RU');
  const week = lastDays(7).map(date => {
    const s = state.days[date]?.steps || 0;
    return `<div class="hbar"><div class="fill"><i style="height:${Math.min(100, s / STEP_GOAL * 100)}%;background:${s >= STEP_GOAL ? '#f59e0b' : '#fcd34d'}"></i></div><span>${date.slice(8)}</span></div>`;
  }).join('');
  const withSteps = lastDays(7).map(date => state.days[date]?.steps || 0).filter(Boolean);
  const avg = withSteps.length ? withSteps.reduce((a, b) => a + b, 0) / withSteps.length : 0;

  return dateBar() + `
    <div class="card center">
      <div class="water-circle" style="--p:${pc};background:conic-gradient(#f59e0b calc(var(--p) * 1%), #fef3c7 0)">
        <b>${fmtSteps(steps)}</b><span>из ${fmtSteps(STEP_GOAL)} шагов</span>
      </div>
      <div class="row gap">
        <input id="steps" class="input" type="number" inputmode="numeric" value="${steps}" style="flex:1">
        <button class="btn" data-act="saveSteps">Сохранить</button>
      </div>
    </div>
    <div class="card">
      <h3>Импорт из «Здоровья»</h3>
      <button class="btn full" data-act="importClipboard">📥 Вставить данные из команды</button>
      <p class="muted">Команда «Команды» копирует шаги и время сна. Нажмите кнопку, чтобы записать их за выбранный день. Настройка описана в README.</p>
    </div>
    <div class="card">
      <h3>Шаги за 7 дней</h3>
      <p class="muted">Среднее: ${fmtSteps(avg)} шагов · Цель: ${fmtSteps(STEP_GOAL)}</p>
      <div class="hist">${week}</div>
    </div>`;
}

function renderProfile() {
  const p = state.profile || { sex: 'f', age: 30, height: 165, weight: 60, activity: 'light', goal: 'keep' };
  const opt = (obj, cur) => Object.entries(obj).map(([k, v]) => `<option value="${k}" ${k === cur ? 'selected' : ''}>${v[v.length - 1]}</option>`).join('');

  let result = '';
  if (state.profile) {
    const t = targets(p), b = bmi(p);
    result = `
    <div class="card">
      <h3>Индекс массы тела (ИМТ)</h3>
      <div class="big">${r1(b.value)}</div>
      <p><b>${b.cat}</b></p>
      <p class="muted">Норма ИМТ 18.5–24.9 соответствует весу ${r1(b.min)}–${r1(b.max)} кг при вашем росте</p>
    </div>
    <div class="card">
      <h3>Суточная норма КБЖУ</h3>
      <p class="muted">Базовый обмен: ${t.bmr} ккал · Расход с активностью: ${t.tdee} ккал</p>
      <div class="kbju">
        <div><b>${t.kcal}</b><span>ккал</span></div>
        <div><b>${t.protein}</b><span>белки, г</span></div>
        <div><b>${t.fat}</b><span>жиры, г</span></div>
        <div><b>${t.carbs}</b><span>углеводы, г</span></div>
      </div>
      <p class="muted">Цель: ${GOALS[p.goal][2]}. Формула Миффлина–Сан Жеора.</p>
    </div>
    <div class="card">
      <h3>Другие нормы</h3>
      <p>💧 Вода: <b>${t.water} мл</b> в день</p>
      <p>😴 Сон: <b>8 ч</b> в сутки</p>
    </div>`;
  }

  return `<div class="card">
    <h3>Ваши данные</h3>
    <div class="row gap">
      <label class="field">Пол<select id="sex" class="input">
        <option value="f" ${p.sex === 'f' ? 'selected' : ''}>Женский</option>
        <option value="m" ${p.sex === 'm' ? 'selected' : ''}>Мужской</option>
      </select></label>
      <label class="field">Возраст<input id="age" type="number" inputmode="numeric" class="input" value="${p.age}"></label>
    </div>
    <div class="row gap">
      <label class="field">Рост, см<input id="height" type="number" inputmode="decimal" class="input" value="${p.height}"></label>
      <label class="field">Вес, кг<input id="weight" type="number" inputmode="decimal" class="input" value="${p.weight}"></label>
    </div>
    <label class="field">Активность<select id="activity" class="input">${opt(ACTIVITY, p.activity)}</select></label>
    <label class="field">Цель<select id="goal" class="input">${opt(GOALS, p.goal)}</select></label>
    <button class="btn full" data-act="saveProfile">Рассчитать и сохранить</button>
  </div>${result}`;
}

function render() {
  const titles = { diary: 'Дневник', water: 'Вода', sleep: 'Сон', activity: 'Шаги', profile: 'Профиль' };
  $('#pageTitle').textContent = titles[currentTab];
  document.querySelectorAll('.tabbar button').forEach(b => b.classList.toggle('active', b.dataset.tab === currentTab));
  const views = { diary: renderDiary, water: renderWater, sleep: renderSleep, activity: renderActivity, profile: renderProfile };
  $('#app').innerHTML = views[currentTab]();
  $('#dateInput')?.addEventListener('change', e => {
    currentDate = e.target.value || fmtDate(new Date());
    render();
  });
}

document.addEventListener('click', e => {
  const tabBtn = e.target.closest('[data-tab]');
  if (tabBtn) {
    currentTab = tabBtn.dataset.tab;
    render();
    return;
  }
  const el = e.target.closest('[data-act]');
  if (el && actions[el.dataset.act]) actions[el.dataset.act](el);
});

$('#modal').addEventListener('click', e => {
  if (e.target.id === 'modal') closeModal();
});

if (location.search.length > 1) {
  applyImport(location.search.slice(1));
  history.replaceState(null, '', location.pathname);
}

render();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js');
