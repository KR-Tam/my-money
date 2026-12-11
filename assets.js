'use strict';

const KEY = 'mymoney_monthly_v1';
const LEGACY_KEY = 'mymoney_v1';
const FX_URL = 'https://api.exchangerate-api.com/v4/latest/KRW';
const TYPES = { savings: '적금', stock: '주식', coin: '코인', cash: '현금', receivable: '미수금' };
const CURRENCIES = ['KRW', 'VND', 'USD', 'USDT'];
const LEGACY_TYPE = 'realestate';
const $ = id => document.getElementById(id);
const assetForm = $('asset-form');
const receiveForm = $('receive-form');
const ratesForm = $('rates-form');
const moneyFormat = new Intl.NumberFormat('ko-KR', { maximumFractionDigits: 8 });
const formatWon = amount => `${moneyFormat.format(Math.round(amount))}원`;
const originalAmount = item => item.currency === 'KRW' ? formatWon(item.amount) : `${moneyFormat.format(item.amount)} ${item.currency}`;
const date = new Date();
const currentMonth = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
const isMonth = value => /^\d{4}-(0[1-9]|1[0-2])$/.test(value);
const isAmount = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value < 1e15;
const validRate = value => isAmount(value) && value > 0;
let month = currentMonth;
let savedRaw = null;
let state = { version: 1, months: {} };
let editId;
let receiveId;
let ocrRun = 0;
let ocrLibrary;
let fxStatus = '최신 환율 확인 중…';
let fxPending = false;
let lastFxCheck = 0;
let ratesDirty = false;

function element(tag, value, className) {
  const node = document.createElement(tag);
  if (value !== undefined) node.textContent = value;
  if (className) node.className = className;
  return node;
}

function button(label, handler) {
  const node = element('button', label);
  node.type = 'button';
  node.addEventListener('click', handler);
  return node;
}

function previousMonth(value) {
  const [year, number] = value.split('-').map(Number);
  return `${String(number === 1 ? year - 1 : year).padStart(4, '0')}-${String(number === 1 ? 12 : number - 1).padStart(2, '0')}`;
}

function setStatus(message) {
  $('status').textContent = message;
}

function newItem(type, name, currency, amount) {
  return { id: crypto.randomUUID(), type, name, currency, amount };
}

function migrate(legacy) {
  if (!legacy || typeof legacy !== 'object' || (!legacy.accounts && !legacy.invests && !legacy.assets)) {
    throw new Error('지원하는 MY MONEY 백업 파일을 선택하세요.');
  }
  const accounts = Array.isArray(legacy.accounts) ? legacy.accounts : Object.entries(legacy.accounts || {}).map(([currency, balance]) => ({ name: `${currency} 계좌`, currency, balance }));
  const investments = legacy.invests || legacy.assets || [];
  const items = accounts.filter(account => CURRENCIES.includes(account.currency) && isAmount(account.balance))
    .map(account => newItem('cash', String(account.name || '현금 계좌'), account.currency, account.balance));
  for (const asset of investments) {
    const type = asset.type;
    if (!['stock', 'coin', LEGACY_TYPE].includes(type)) continue;
    const amount = { stock: () => asset.qty * asset.price, coin: () => Number(asset.amount), realestate: () => Number(asset.now) }[type]();
    const currency = type === 'stock' ? 'KRW' : type === 'coin' ? 'USDT' : asset.currency;
    if (isAmount(amount) && CURRENCIES.includes(currency)) items.push(newItem(type, String(asset.name || TYPES[type] || '부동산'), currency, amount));
  }
  const { vndRate, usdRate } = legacy.settings || {};
  return {
    version: 1,
    legacy,
    months: { [currentMonth]: { items, vndRate: validRate(vndRate) ? vndRate : null, usdRate: validRate(usdRate) ? usdRate : null } },
  };
}

function readBackup(data) {
  if (data?.version !== 1) return migrate(data);
  if (!data.months || typeof data.months !== 'object' || Array.isArray(data.months)) throw new Error('월별 기록을 읽을 수 없습니다.');
  for (const [key, record] of Object.entries(data.months)) {
    if (!isMonth(key) || !Array.isArray(record?.items) || ![record.vndRate, record.usdRate].every(rate => rate == null || validRate(rate))) {
      throw new Error('월별 기록 또는 환율이 올바르지 않습니다.');
    }
    const ids = new Set();
    for (const item of record.items) {
      if (!item || typeof item.name !== 'string' || !item.name.trim() || typeof item.id !== 'string' || ids.has(item.id) ||
          (!Object.hasOwn(TYPES, item.type) && item.type !== LEGACY_TYPE) || !CURRENCIES.includes(item.currency) || !isAmount(item.amount)) {
        throw new Error('백업 파일에 올바르지 않은 자산 항목이 있습니다.');
      }
      ids.add(item.id);
    }
  }
  return data;
}

function persist(next) {
  if (localStorage.getItem(KEY) !== savedRaw) throw new Error('다른 탭에서 기록이 바뀌었습니다. 새로고침한 뒤 다시 시도하세요.');
  const raw = JSON.stringify(next);
  localStorage.setItem(KEY, raw);
  savedRaw = raw;
  state = next;
}

function draft() {
  const record = structuredClone(state.months[month] || { items: [], vndRate: null, usdRate: null });
  if (month === currentMonth && !record.manualRates && latestRates()) copyRates(record, latestRates());
  return record;
}

function saveMonth(record) {
  persist({ ...state, months: { ...state.months, [month]: record } });
  render();
}

function latestRates() {
  const rates = state.latestRates;
  return validRate(rates?.vndRate) && validRate(rates?.usdRate) ? rates : null;
}

function copyRates(record, rates) {
  record.vndRate = rates.vndRate;
  record.usdRate = rates.usdRate;
  record.rateDate = rates.date;
}

function rateText(rates) {
  return `10,000 VND = ${rates?.vndRate ? `${moneyFormat.format(rates.vndRate)}원` : '—'} · 1 USD/USDT = ${rates?.usdRate ? `${moneyFormat.format(rates.usdRate)}원` : '—'}`;
}

function renderRates(applied) {
  const latest = latestRates();
  $('fx-values').textContent = latest ? rateText(latest) : '온라인 환율 정보가 없습니다.';
  const dateLabel = latest?.date ? `${latest.date} 기준` : '';
  const detail = [dateLabel, fxStatus].filter(Boolean).join(' · ');
  $('fx-date').textContent = detail ? `${detail} · ` : '';
  const caption = month !== currentMonth ? '선택한 월' : applied?.manualRates ? '이번 달 수동 환율' : '이번 달 적용 환율';
  $('fx-applied').textContent = `${caption} · ${rateText(applied)}${applied?.rateDate ? ` · ${applied.rateDate} 기준` : ''}`;
  $('fx-refresh').disabled = fxPending;
  $('fx-auto').disabled = !latest;
}

async function refreshRates() {
  if (fxPending) return;
  fxPending = true;
  lastFxCheck = Date.now();
  fxStatus = '최신 환율 확인 중…';
  renderRates(state.months[month] || (month === currentMonth ? latestRates() : null));
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch(FX_URL, { cache: 'no-store', signal: controller.signal });
    if (!response.ok) throw new Error('환율 조회 실패');
    const data = await response.json();
    const vndRate = Math.round(10000 / data.rates?.VND);
    const usdRate = Math.round(1 / data.rates?.USD);
    if (data.base !== 'KRW' || !validRate(vndRate) || !validRate(usdRate)) throw new Error('환율 데이터 오류');
    const rates = { vndRate, usdRate, date: /^\d{4}-\d{2}-\d{2}$/.test(data.date) ? data.date : '' };
    const next = { ...state, latestRates: rates };
    const current = state.months[currentMonth];
    if (current && !current.manualRates) {
      const updated = { ...current };
      copyRates(updated, rates);
      next.months = { ...state.months, [currentMonth]: updated };
    }
    if (JSON.stringify(next) !== JSON.stringify(state)) {
      try { persist(next); }
      catch { fxStatus = '환율을 저장하지 못했습니다. 새로고침한 뒤 다시 시도하세요.'; return; }
    }
    fxStatus = '';
  } catch {
    fxStatus = latestRates() ? '조회 실패 · 마지막 조회값 표시' : '조회 실패 · 저장된 월별 환율 사용';
  } finally {
    clearTimeout(timeout);
    fxPending = false;
    render();
  }
}

function summarize(record) {
  const totals = {};
  const missing = new Set();
  for (const item of record?.items || []) {
    const rate = item.currency === 'KRW' ? 1 : item.currency === 'VND' ? record.vndRate / 10000 : record.usdRate;
    if (!rate && item.amount) missing.add(item.currency);
    totals[item.type] = (totals[item.type] || 0) + item.amount * (rate || 0);
  }
  return { totals, total: Object.values(totals).reduce((sum, value) => sum + value, 0), missing };
}

function selectMonth(value) {
  if (!isMonth(value)) {
    $('month').value = month;
    return;
  }
  month = value;
  ratesDirty = false;
  $('month').value = value;
  setStatus('');
  render();
}

function itemDetails(item) {
  const details = [originalAmount(item)];
  if (item.type === 'savings') {
    const estimate = savingsEstimate(item);
    if (estimate) details.push(`${estimate.start} ~ ${item.maturity} (${item.termMonths}개월)`);
    else if (item.maturity) details.push(`만기 ${item.maturity}`);
    if (item.interest != null) details.push(`연 ${item.interest}%`);
    if (estimate?.interest != null) details.push(`예상 만기 이자 ${originalAmount({ ...item, amount: estimate.interest })} (세전)`);
  }
  if (item.type === 'receivable') details.push(item.amount === 0 ? '입금 완료' : item.due ? `예정일 ${item.due}` : '예정일 미정');
  return details.join(' · ');
}

function render() {
  const record = state.months[month];
  const previous = state.months[previousMonth(month)];
  const { total, totals, missing } = summarize(record);
  const previousTotal = summarize(previous);
  const groups = Object.entries(TYPES);
  if (record?.items.some(item => item.type === LEGACY_TYPE)) groups.push([LEGACY_TYPE, '기존 부동산']);
  $('total').textContent = record?.items.length ? formatWon(total) : '—';
  $('total-label').textContent = missing.size ? '환율 적용 자산 합계' : '총자산';
  const delta = total - previousTotal.total;
  const comparable = record?.items.length && previous?.items.length && !missing.size && !previousTotal.missing.size;
  $('change').className = comparable ? delta > 0 ? 'up' : delta < 0 ? 'down' : '' : '';
  $('change').textContent = missing.size ? `${[...missing].join(', ')} 월별 환율을 입력하세요.` : comparable ? `전월 대비 ${delta > 0 ? '+' : ''}${formatWon(delta)}` : '전월 대비 —';
  $('outstanding').textContent = `그중 미수금 ${formatWon(totals.receivable || 0)}${missing.size ? ' (환율 적용분)' : ''}`;
  $('copy').disabled = Boolean(record?.items.length) || !previous?.items.length;
  const appliedRates = record || (month === currentMonth ? latestRates() : null);
  if (!ratesDirty) {
    ratesForm.elements.vndRate.value = appliedRates?.vndRate ?? '';
    ratesForm.elements.usdRate.value = appliedRates?.usdRate ?? '';
  }
  renderRates(appliedRates);

  $('categories').replaceChildren();
  $('assets').replaceChildren();
  for (const [type, label] of groups) {
    const subtotal = totals[type] || 0;
    const percent = total ? 100 * subtotal / total : 0;
    const card = element('li');
    const line = element('div', undefined, 'share');
    line.style.width = `${percent}%`;
    card.append(element('span', label), element('strong', formatWon(subtotal)), element('span', `${percent.toFixed(1)}%`), line);
    $('categories').append(card);

    const items = record?.items.filter(item => item.type === type) || [];
    if (!items.length) continue;
    const group = element('section', undefined, 'asset-group');
    const list = element('ul', undefined, 'asset-list');
    for (const item of items) {
      const row = element('li', undefined, 'asset-item');
      const text = element('div');
      text.append(element('p', item.name), element('p', itemDetails(item), 'item-meta'));
      const actions = element('div', undefined, 'actions');
      const edit = button('수정', () => openAsset(item));
      edit.setAttribute('aria-label', `${item.name} 수정`);
      actions.append(edit);
      if (item.type === 'receivable' && item.amount > 0) {
        const receive = button('입금 처리', () => openReceive(item));
        receive.setAttribute('aria-label', `${item.name} 입금 처리`);
        actions.append(receive);
      }
      row.append(text, actions);
      list.append(row);
    }
    group.append(element('h3', label), list);
    $('assets').append(group);
  }
  if (!record?.items.length) $('assets').append(element('p', '이 달에 기록한 자산이 없습니다.', 'empty'));
  renderTrend();
}

function renderTrend() {
  const records = Object.entries(state.months).filter(([, record]) => record.items.length)
    .sort(([a], [b]) => b.localeCompare(a)).slice(0, 12).map(([key, record]) => ({ key, ...summarize(record) }));
  const maximum = Math.max(1, ...records.filter(item => !item.missing.size).map(item => item.total));
  const trend = $('trend');
  trend.replaceChildren();
  for (const { key, total, missing } of records) {
    const row = element('li');
    const control = button(key, () => selectMonth(key));
    control.setAttribute('aria-current', String(key === month));
    control.append(element('strong', missing.size ? '환율 미입력' : formatWon(total)));
    if (!missing.size) {
      const bar = element('span', undefined, 'bar');
      bar.style.width = `${100 * total / maximum}%`;
      control.append(bar);
    }
    row.append(control);
    trend.append(row);
  }
  if (!records.length) trend.append(element('li', '월별 기록을 추가하면 추이를 볼 수 있습니다.', 'empty'));
}

function updateAssetFields() {
  const type = assetForm.elements.type.value;
  $('stock-photo').hidden = type !== 'stock';
  $('savings-fields').hidden = type !== 'savings';
  for (const input of $('savings-fields').querySelectorAll('input')) input.disabled = type !== 'savings';
  $('due-field').hidden = type !== 'receivable';
  $('name-label').textContent = type === 'receivable' ? '받을 곳' : '자산 이름';
  $('amount-label').textContent = { savings: '누적 납입액', stock: '평가금액', coin: '평가금액', receivable: '받을 잔액' }[type] || '잔액';
  updateSavingsPreview();
}

function savingsFields() {
  const fields = assetForm.elements;
  const rate = fields.interest.value.trim().replace(',', '.');
  return {
    maturity: fields.maturity.value,
    termMonths: fields.termMonths.value ? fields.termMonths.valueAsNumber : null,
    interest: rate ? /^(?:\d+(?:\.\d+)?|\.\d+)$/.test(rate) ? Number(rate) : NaN : null,
    monthlyPayment: fields.monthlyPayment.value ? fields.monthlyPayment.valueAsNumber : null,
  };
}

function savingsEstimate({ maturity, termMonths, interest, monthlyPayment }) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(maturity) || !Number.isInteger(termMonths) || termMonths < 1 || termMonths > 1200) return null;
  const maturityDate = new Date(`${maturity}T00:00:00Z`);
  if (!Number.isFinite(maturityDate.getTime()) || maturityDate.toISOString().slice(0, 10) !== maturity) return null;
  const [year, monthNumber, day] = maturity.split('-').map(Number);
  if (year < 1000) return null;
  function paymentDate(monthsBefore) {
    const monthIndex = monthNumber - 1 - monthsBefore;
    const lastDay = new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
    return new Date(Date.UTC(year, monthIndex, Math.min(day, lastDay)));
  }
  const start = paymentDate(termMonths).toISOString().slice(0, 10);
  if (!isAmount(interest) || !isAmount(monthlyPayment)) return { start };
  let totalDays = 0;
  for (let offset = 1; offset <= termMonths; offset++) {
    totalDays += (maturityDate - paymentDate(offset)) / 86400000;
  }
  return { start, interest: monthlyPayment * (interest / 100) * (totalDays / 365) };
}

function updateSavingsPreview() {
  const estimate = savingsEstimate(savingsFields());
  const currency = assetForm.elements.currency.value;
  let preview = estimate ? `계산된 시작일 ${estimate.start}.` : '만기일과 기간을 입력하면 시작일을 계산합니다.';
  if (estimate?.interest != null) {
    preview += ` 예상 만기 이자 ${originalAmount({ currency, amount: estimate.interest })} (세전, 매월 같은 금액을 단리로 납입).`;
  } else if (estimate) preview += ' 연이율과 월 납입액을 입력하면 만기 이자를 계산합니다.';
  $('savings-estimate').textContent = preview;
}

function openAsset(item) {
  editId = item?.id;
  ocrRun++;
  assetForm.reset();
  $('asset-error').textContent = '';
  $('ocr-status').textContent = '';
  $('ocr-options').replaceChildren();
  $('asset-title').textContent = item ? '자산 수정' : '자산 추가';
  $('delete').hidden = !item;
  const options = Object.entries(TYPES);
  if (item?.type === LEGACY_TYPE) options.push([LEGACY_TYPE, '기존 부동산']);
  assetForm.elements.type.replaceChildren(...options.map(([value, label]) => new Option(label, value)));
  assetForm.elements.type.disabled = Boolean(item);
  for (const field of ['type', 'name', 'currency', 'amount', 'maturity', 'termMonths', 'interest', 'monthlyPayment', 'due']) {
    if (item?.[field] != null) assetForm.elements[field].value = item[field];
  }
  if (item?.type === 'receivable') assetForm.elements.currency.disabled = true;
  else assetForm.elements.currency.disabled = false;
  updateAssetFields();
  $('asset-dialog').showModal();
}

assetForm.addEventListener('submit', event => {
  event.preventDefault();
  const fields = assetForm.elements;
  const type = fields.type.value;
  const name = fields.name.value.trim();
  const amount = fields.amount.valueAsNumber;
  try {
    if (!name || !isAmount(amount)) throw new Error('이름과 올바른 금액을 입력하세요.');
    const item = newItem(type, name, fields.currency.value, amount);
    if (type === 'savings') {
      const savings = savingsFields();
      if (savings.interest !== null && !isAmount(savings.interest)) throw new Error('연이율을 숫자로 입력하세요. 예: 3.25');
      if (savings.monthlyPayment !== null && !isAmount(savings.monthlyPayment)) throw new Error('올바른 월 납입액을 입력하세요.');
      Object.assign(item, savings);
    }
    if (type === 'receivable') item.due = fields.due.value;
    const record = draft();
    if (editId) {
      const index = record.items.findIndex(asset => asset.id === editId);
      if (index < 0) throw new Error('수정할 자산이 없습니다.');
      item.id = editId;
      record.items[index] = item;
    } else record.items.push(item);
    saveMonth(record);
    $('asset-dialog').close();
    setStatus('이 달 자산을 저장했습니다.');
  } catch (error) {
    $('asset-error').textContent = error.message;
  }
});

function openReceive(item) {
  receiveId = item.id;
  receiveForm.reset();
  const fields = receiveForm.elements;
  fields.amount.max = item.amount;
  fields.amount.value = item.amount;
  const accounts = state.months[month].items.filter(asset => asset.type === 'cash' && asset.currency === item.currency);
  fields.destination.replaceChildren(...accounts.map(account => new Option(account.name, account.id)), new Option(`새 ${item.currency} 현금 항목`, 'new'));
  $('receivable-balance').textContent = `${item.name} · 남은 금액 ${originalAmount(item)}`;
  $('receive-error').textContent = '';
  $('receive-dialog').showModal();
}

receiveForm.addEventListener('submit', event => {
  event.preventDefault();
  const record = draft();
  const item = record.items.find(asset => asset.id === receiveId && asset.type === 'receivable');
  const amount = receiveForm.elements.amount.valueAsNumber;
  const destination = receiveForm.elements.destination.value;
  try {
    if (!item || !isAmount(amount) || amount <= 0 || amount > item.amount) throw new Error('남은 미수금 이내로 입력하세요.');
    const newCash = destination === 'new';
    const cash = newCash ? newItem('cash', `${item.currency} 현금`, item.currency, 0)
      : record.items.find(asset => asset.id === destination && asset.type === 'cash' && asset.currency === item.currency);
    if (!cash || !isAmount(cash.amount + amount)) throw new Error('입금 계좌 또는 금액을 확인하세요.');
    item.amount = Number((item.amount - amount).toFixed(8));
    cash.amount = Number((cash.amount + amount).toFixed(8));
    if (newCash) record.items.push(cash);
    saveMonth(record);
    $('receive-dialog').close();
    setStatus('받은 금액을 미수금에서 현금으로 옮겼습니다.');
  } catch (error) {
    $('receive-error').textContent = error.message;
  }
});

function findStockAmounts(text) {
  const labels = /총\s*자산|총\s*평가\s*(?:금액|액)|평가\s*금액|순\s*자산|total\s*(?:assets?|equity|value)|account\s*value|tổng\s*tài\s*sản/i;
  const money = /(?:₩|\$|₫|(?:KRW|VND|USD|USDT)\s+)?\s*(?:\d{1,3}(?:[, .]\d{3})+|\d+)(?:[.,]\d{1,2})?\s*(?:USDT|KRW|VND|USD|원|₫|동)?/gi;
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const candidates = [];
  for (const [index, line] of lines.entries()) {
    const label = labels.exec(line);
    if (!label) continue;
    const tail = line.slice(label.index + label[0].length);
    const next = lines[index + 1] || '';
    for (const raw of (tail.match(money) || (labels.test(next) ? [] : next.match(money)) || [])) {
      const value = raw.trim();
      const digits = value.replace(/[^0-9,. ]/g, '').trim();
      const decimal = /([.,])\d{1,2}$/.exec(digits);
      const amount = Number(decimal ? digits.slice(0, decimal.index).replace(/\D/g, '') + '.' + digits.slice(decimal.index + 1) : digits.replace(/\D/g, ''));
      const currency = /USDT/i.test(value) ? 'USDT' : /USD|\$/i.test(value) ? 'USD' : /VND|₫|동/i.test(value) ? 'VND' : /KRW|₩|원/i.test(value) ? 'KRW' : '';
      if (digits && isAmount(amount) && !candidates.some(item => item.amount === amount && item.currency === currency)) candidates.push({ amount, currency });
    }
  }
  return candidates.slice(0, 6);
}

function loadOcr() {
  if (!ocrLibrary) {
    ocrLibrary = new Promise((resolve, reject) => {
      const script = element('script');
      script.src = 'https://cdn.jsdelivr.net/npm/tesseract.js@6.0.1/dist/tesseract.min.js';
      script.onload = () => resolve(window.Tesseract);
      script.onerror = () => { script.remove(); reject(new Error('인식 모듈을 불러오지 못했습니다.')); };
      document.head.append(script);
    }).catch(error => { ocrLibrary = undefined; throw error; });
  }
  return ocrLibrary;
}

$('stock-file').addEventListener('change', async event => {
  const file = event.target.files[0];
  const run = ++ocrRun;
  const active = () => run === ocrRun && $('asset-dialog').open && assetForm.elements.type.value === 'stock';
  const status = $('ocr-status');
  const options = $('ocr-options');
  options.replaceChildren();
  status.textContent = '';
  if (!file) return;
  if (!file.type.startsWith('image/') || file.size > 20 * 1024 * 1024) {
    status.textContent = '20MB 이하의 이미지 파일을 선택하세요.';
    return;
  }
  status.textContent = '캡처에서 금액을 읽는 중입니다.';
  let worker;
  try {
    const tesseract = await loadOcr();
    if (!active()) return;
    worker = await tesseract.createWorker(['kor', 'eng', 'vie']);
    if (!active()) return;
    const result = await worker.recognize(file);
    if (!active()) return;
    const candidates = findStockAmounts(result.data.text);
    if (!candidates.length) {
      status.textContent = '캡처에서 평가금액을 찾지 못했습니다. 금액을 직접 입력하세요.';
      return;
    }
    function applyCandidate(candidate) {
      assetForm.elements.amount.value = candidate.amount;
      if (candidate.currency) assetForm.elements.currency.value = candidate.currency;
      status.textContent = '채운 금액과 통화를 확인한 뒤 저장하세요.';
    }
    status.textContent = '캡처에서 읽은 금액을 선택하세요.';
    for (const candidate of candidates) {
      options.append(button(`${moneyFormat.format(candidate.amount)} ${candidate.currency}`.trim(), () => applyCandidate(candidate)));
    }
    if (candidates.length === 1) applyCandidate(candidates[0]);
  } catch {
    if (active()) status.textContent = '캡처를 읽지 못했습니다. 다른 이미지로 다시 시도하거나 직접 입력하세요.';
  } finally {
    if (worker) await worker.terminate().catch(() => {});
  }
});

$('month').addEventListener('change', event => selectMonth(event.target.value));
$('add').addEventListener('click', () => openAsset());
$('savings-fields').addEventListener('input', updateSavingsPreview);
assetForm.elements.currency.addEventListener('change', updateSavingsPreview);
assetForm.elements.type.addEventListener('change', () => {
  ocrRun++;
  $('stock-file').value = '';
  $('ocr-status').textContent = '';
  $('ocr-options').replaceChildren();
  updateAssetFields();
});
$('asset-dialog').addEventListener('close', () => { ocrRun++; });
for (const control of document.querySelectorAll('[data-close]')) {
  control.addEventListener('click', () => control.closest('dialog').close());
}

$('delete').addEventListener('click', () => {
  if (!confirm('이 달에서 이 자산을 삭제할까요?')) return;
  const record = draft();
  record.items = record.items.filter(item => item.id !== editId);
  try {
    saveMonth(record);
    $('asset-dialog').close();
    setStatus('이 달의 자산을 삭제했습니다.');
  } catch (error) {
    $('asset-error').textContent = error.message;
  }
});

$('copy').addEventListener('click', () => {
  const previous = state.months[previousMonth(month)];
  if (!previous || state.months[month]?.items.length) return;
  const record = structuredClone(previous);
  record.items = record.items.filter(item => item.type !== 'receivable' || item.amount > 0);
  const existing = state.months[month];
  record.manualRates = Boolean(existing?.manualRates);
  if (existing?.manualRates) copyRates(record, existing);
  else if (month === currentMonth && latestRates()) copyRates(record, latestRates());
  else if (existing) {
    record.vndRate = existing.vndRate ?? record.vndRate;
    record.usdRate = existing.usdRate ?? record.usdRate;
    record.rateDate = existing.rateDate ?? record.rateDate;
  }
  try {
    saveMonth(record);
    setStatus('지난달 기록을 복사했습니다. 이번 달 잔액과 환율을 확인하세요.');
  } catch (error) {
    setStatus(error.message);
  }
});

ratesForm.addEventListener('input', () => { ratesDirty = true; });
ratesForm.addEventListener('submit', event => {
  event.preventDefault();
  const record = draft();
  for (const field of ['vndRate', 'usdRate']) {
    const value = ratesForm.elements[field].valueAsNumber;
    record[field] = validRate(value) ? value : null;
  }
  record.manualRates = true;
  record.rateDate = '';
  try {
    ratesDirty = false;
    saveMonth(record);
    setStatus('이 달 환율을 저장했습니다.');
  } catch (error) {
    setStatus(error.message);
  }
});

$('fx-auto').addEventListener('click', () => {
  const rates = latestRates();
  if (!rates) return;
  const record = draft();
  copyRates(record, rates);
  record.manualRates = month !== currentMonth;
  try {
    ratesDirty = false;
    saveMonth(record);
    setStatus('최신 기준 환율을 이 달에 적용했습니다.');
  } catch (error) {
    setStatus(error.message);
  }
});
$('fx-refresh').addEventListener('click', refreshRates);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && Date.now() - lastFxCheck >= 300000) refreshRates();
});

$('export').addEventListener('click', () => {
  const url = URL.createObjectURL(new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' }));
  const link = element('a');
  link.href = url;
  link.download = `mymoney_backup_${month}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

$('import').addEventListener('click', () => $('backup-file').click());
$('backup-file').addEventListener('change', async event => {
  const file = event.target.files[0];
  event.target.value = '';
  if (!file) return;
  try {
    const data = readBackup(JSON.parse(await file.text()));
    if (!confirm('현재 월별 기록을 백업 파일의 기록으로 교체할까요?')) return;
    persist(data);
    const latest = Object.keys(state.months).sort().at(-1);
    selectMonth(Object.hasOwn(state.months, month) ? month : latest || currentMonth);
    setStatus('백업을 불러왔습니다.');
  } catch (error) {
    setStatus(`백업을 읽지 못했습니다. ${error.message}`);
  }
});

assetForm.elements.currency.replaceChildren(...CURRENCIES.map(value => new Option(value, value)));
let startupMessage = '';
try {
  savedRaw = localStorage.getItem(KEY);
  const legacyRaw = localStorage.getItem(LEGACY_KEY);
  if (savedRaw) state = readBackup(JSON.parse(savedRaw));
  else if (legacyRaw) {
    state = migrate(JSON.parse(legacyRaw));
    persist(state);
    startupMessage = '기존 잔액과 평가금액을 이 달 기록으로 가져왔습니다.';
  }
} catch {
  startupMessage = '저장된 기록을 불러오지 못했습니다. JSON 백업을 확인하세요.';
}
selectMonth(currentMonth);
setStatus(startupMessage);
refreshRates();
