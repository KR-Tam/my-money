'use strict';

const KEY = 'mymoney_monthly_v1';
const LEGACY_KEY = 'mymoney_v1';
const UPDATE_MONTH_KEY = 'mymoney_update_month';
const PAGE_RELEASE = document.querySelector('meta[name="mymoney-release"]')?.content || '';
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
let backupPending = false;
let pendingRelease = '';
let lastReleaseCheck = 0;
let checkingRelease = false;
let applyingRelease = false;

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

function applyPendingRelease() {
  if (!pendingRelease || applyingRelease || document.hidden) return;
  const notice = $('update-notice');
  if (ratesDirty || backupPending || document.querySelector('dialog[open]')) {
    if (notice) {
      notice.textContent = '새 버전을 찾았습니다. 작성 중인 내용을 마치면 자동으로 적용됩니다.';
      notice.hidden = false;
    }
    return;
  }

  const target = new URL(location.href);
  const now = Date.now();
  if (target.searchParams.get('v') === pendingRelease && now - Number(target.searchParams.get('refresh')) < 60000) return;
  target.searchParams.set('v', pendingRelease);
  target.searchParams.set('refresh', String(now));
  try { sessionStorage.setItem(UPDATE_MONTH_KEY, month); } catch { /* The saved records use localStorage. */ }
  applyingRelease = true;
  location.replace(target);
}

async function checkRelease() {
  applyPendingRelease();
  if (applyingRelease || checkingRelease || document.hidden || !/^https?:$/.test(location.protocol)) return;
  const now = Date.now();
  if (now - lastReleaseCheck < 1000) return;
  lastReleaseCheck = now;
  checkingRelease = true;

  const url = new URL('./MY_MONEY.html', location.href);
  url.searchParams.set('release-check', String(now));
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 7000);
  try {
    const response = await fetch(url, { cache: 'no-store', signal: controller.signal });
    if (!response.ok) return;
    const release = (await response.text()).match(/<meta name="mymoney-release" content="([a-f0-9]{16})">/)?.[1];
    if (!release) return;
    pendingRelease = release === PAGE_RELEASE ? '' : release;
    if (!pendingRelease && $('update-notice')) $('update-notice').hidden = true;
    applyPendingRelease();
  } catch {
    // Keep the open dashboard usable if the network is unavailable.
  } finally {
    clearTimeout(timeout);
    checkingRelease = false;
  }
}

function resumeMonth() {
  try {
    const savedMonth = sessionStorage.getItem(UPDATE_MONTH_KEY);
    sessionStorage.removeItem(UPDATE_MONTH_KEY);
    if (isMonth(savedMonth)) return savedMonth;
  } catch { /* The original month is optional. */ }
  return currentMonth;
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
    if (estimate?.interest != null) details.push(savingsResult(estimate, item.currency));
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
  applyPendingRelease();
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
  $('asset-photo').hidden = type !== 'stock' && type !== 'savings';
  $('photo-label').textContent = type === 'savings' ? '적금 상품 사진 또는 캡처' : '주식 자산 캡처';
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
  if (!isAmount(interest) || !isAmount(monthlyPayment) || monthlyPayment === 0) return { start };
  let totalDays = 0;
  for (let offset = 1; offset <= termMonths; offset++) {
    totalDays += (maturityDate - paymentDate(offset)) / 86400000;
  }
  const estimatedInterest = monthlyPayment * (interest / 100) * (totalDays / 365);
  return { start, interest: estimatedInterest, maturityYield: 100 * estimatedInterest / (monthlyPayment * termMonths) };
}

function savingsResult(estimate, currency) {
  const amount = originalAmount({ currency, amount: estimate.interest });
  return `예상 만기 이자 ${amount} · 예상 만기 수익률 ${estimate.maturityYield.toFixed(2)}% (세전)`;
}

function updateSavingsPreview() {
  const estimate = savingsEstimate(savingsFields());
  const currency = assetForm.elements.currency.value;
  let preview = estimate ? `계산된 시작일 ${estimate.start}.` : '만기일과 기간을 입력하면 시작일을 계산합니다.';
  if (estimate?.interest != null) {
    preview += ` ${savingsResult(estimate, currency)}. 매월 같은 금액 납입 및 단리 기준.`;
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

const PHOTO_MONEY = /(?:₩|\$|₫|(?:KRW|VND|USD|USDT)\s+)?\s*(?:\d{1,3}(?:[, .]\d{3})+|\d+)(?:[.,]\d{1,2})?\s*(?:USDT|KRW|VND|USD|원|₫|동)?/gi;

function photoMoney(value) {
  const digits = value.replace(/[^0-9,. ]/g, '').trim();
  const decimal = /([.,])\d{1,2}$/.exec(digits);
  const amount = Number(decimal ? digits.slice(0, decimal.index).replace(/\D/g, '') + '.' + digits.slice(decimal.index + 1) : digits.replace(/\D/g, ''));
  const currency = /USDT/i.test(value) ? 'USDT' : /USD|\$/i.test(value) ? 'USD' : /VND|₫|동/i.test(value) ? 'VND' : /KRW|₩|원/i.test(value) ? 'KRW' : '';
  return digits && isAmount(amount) ? { amount, currency } : null;
}

function findStockAmounts(text) {
  const labels = /총\s*자산|총\s*평가\s*(?:금액|액)|평가\s*금액|순\s*자산|total\s*(?:assets?|equity|value)|account\s*value|tổng\s*tài\s*sản/i;
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const candidates = [];
  for (const [index, line] of lines.entries()) {
    const label = labels.exec(line);
    if (!label) continue;
    const tail = line.slice(label.index + label[0].length);
    const next = lines[index + 1] || '';
    for (const raw of (tail.match(PHOTO_MONEY) || (labels.test(next) ? [] : next.match(PHOTO_MONEY)) || [])) {
      const candidate = photoMoney(raw);
      if (candidate && !candidates.some(item => item.amount === candidate.amount && item.currency === candidate.currency)) candidates.push(candidate);
    }
  }
  return candidates.slice(0, 6);
}

const SAVINGS_LABELS = {
  ignore: /(?:최고|최대|우대|기본)(?:적용)?(?:연)?(?:이율|금리)|만기(?:예상)?(?:수령액|지급액|원금|이자|수익률)|(?:만기|예상)(?:총)?납입(?:금액|금|액)|계좌번호|(?:납입|적립)횟수|account\s*(?:number|no\.?)|maturity\s*(?:amount|value)|bonus\s*rate|maximum\s*(?:annual\s*)?(?:interest\s*)?rate/,
  name: /상품(?:이름|명)|적금(?:이름|명)|예금과목|product\s*name|tên\s*sản\s*phẩm/,
  maturity: /만기(?:예정)?(?:일자|일)|계약만료일|만료일|maturity\s*date|ngày\s*đáo\s*hạn/,
  opening: /(?:가입|신규|개설|시작|약정)(?:일자|일)|(?:start|opening)\s*date|ngày\s*mở/,
  termMonths: /(?:가입|계약|저축|적금|납입|약정)기간|^기간|(?:deposit\s*|savings\s*)?\bterm\b|kỳ\s*hạn/,
  interest: /(?:현재적용|최종적용|최종|적용|약정)(?:연)?(?:이율|금리)|연이율|연금리|^(?:금리|이율)(?=[\s:(0-9])|(?:annual\s*(?:interest\s*)?rate|interest\s*rate)|lãi\s*suất/,
  monthlyPayment: /(?:매월|월별|월)(?:자동이체|납입|적립|불입|이체)(?:금액|금|액)|monthly\s*(?:payment|deposit|contribution)|(?:số\s*tiền\s*)?gửi\s*hàng\s*tháng/,
  amount: /(?:현재|총|누계|누적)(?:납입|적립|불입)(?:원금|금액|금|액)|(?:납입|적립)(?:금액|금|액)?(?:합계|누계)(?:액)?|납입원금|(?:현재|적금|계좌|예금|납입)잔액|^잔액(?=[\s:(0-9])|(?:paid[- ]in|contributed)\s*principal|current\s*balance|total\s*contributions|số\s*dư|tổng\s*tiền\s*đã\s*gửi/,
};

const SAVINGS_PATTERNS = Object.entries(SAVINGS_LABELS).map(([key, label]) => [
  key, new RegExp(label.source.replace(/[가-힣]/g, '$&[ \\t]*'), 'gi'),
]);

function photoDate(value) {
  const ymd = /\b(\d{4})\s*(?:년|[.\/-])\s*(\d{1,2})\s*(?:월|[.\/-])\s*(\d{1,2})\b/.exec(value)
    || /^(\d{4})(\d{2})(\d{2})$/.exec(value);
  const dmy = /\b(\d{1,2})\s*[.\/-]\s*(\d{1,2})\s*[.\/-]\s*(\d{4})\b/.exec(value);
  if (!ymd && !dmy) return null;
  const [, year, monthNumber, day] = ymd || [null, dmy[3], dmy[2], dmy[1]];
  const iso = `${year}-${monthNumber.padStart(2, '0')}-${day.padStart(2, '0')}`;
  const date = new Date(`${iso}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === iso ? iso : null;
}

function savingsPhotoValue(key, value) {
  if (key === 'name') return value.replace(/\s+/g, ' ').trim().slice(0, 100) || null;
  if (key === 'maturity' || key === 'opening') return photoDate(value);
  if (key === 'termMonths') {
    const years = Number(value.match(/(\d+)\s*(?:년|years?|năm)/i)?.[1] || 0);
    const months = Number(value.match(/(\d+)\s*(?:개\s*월|월|months?|tháng)/i)?.[1] || 0);
    const term = years * 12 + months;
    return term > 0 && term <= 1200 ? term : null;
  }
  if (key === 'interest') {
    const rate = value.match(/(?:^|[^\d.,])([0-9]+(?:[.,]\s*[0-9]+)?)\s*%/)
      || value.match(/^(?:\(\s*%\s*\)|\(\s*연\s*\)|연)?\s*[:=]?\s*([0-9]+(?:[.,]\s*[0-9]+)?)$/);
    const percent = rate ? Number(rate[1].replace(/\s/g, '').replace(',', '.')) : NaN;
    return isAmount(percent) && percent <= 100 ? percent : null;
  }
  const compactWon = /^(\d+(?:[.,]\d+)?)[ \t]*(천만|십만|억|만|천)[ \t]*원?$/.exec(value);
  if (compactWon) {
    const units = { 천: 1000, 만: 10000, 십만: 100000, 천만: 10000000, 억: 100000000 };
    const amount = Number(compactWon[1].replace(',', '.')) * units[compactWon[2]];
    return isAmount(amount) ? { amount, currency: 'KRW' } : null;
  }
  if (/\d[ \t]*(?:천|만|억)/.test(value)) return null;
  const matches = value.match(PHOTO_MONEY);
  return matches?.length === 1 ? photoMoney(matches[0]) : null;
}

function parseSavingsPhoto(text) {
  const lines = text.normalize('NFKC').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const segments = lines.map(line => {
    // Keep the original value text while tolerating OCR-inserted spaces inside Korean labels.
    const matches = [];
    for (const [key, pattern] of SAVINGS_PATTERNS) {
      for (const match of line.matchAll(pattern)) {
        matches.push({ key, index: match.index, end: match.index + match[0].length });
      }
    }
    return matches.sort((a, b) => a.index - b.index || b.end - a.end)
      .filter((part, index, sorted) => !sorted.slice(0, index).some(previous => previous.end > part.index));
  });
  const values = {};
  for (const [index, line] of lines.entries()) {
    segments[index].forEach(({ key, end }, position, parts) => {
      if (key === 'ignore') return;
      const tail = line.slice(end, parts[position + 1]?.index).replace(/^[\s:|–-]+/, '').trim();
      const next = segments[index + 1]?.length ? '' : lines[index + 1] || '';
      const value = savingsPhotoValue(key, tail || (position === parts.length - 1 ? next : ''));
      if (value !== null) (values[key] ||= []).push(value);
    });
  }
  const fields = {};
  for (const [key, candidates] of Object.entries(values)) {
    if (new Set(candidates.map(candidate => JSON.stringify(candidate))).size === 1) fields[key] = candidates[0];
  }
  const { amount, monthlyPayment, opening, ...result } = fields;
  if (!amount?.currency || !monthlyPayment?.currency || amount.currency === monthlyPayment.currency) {
    if (amount) result.amount = amount.amount;
    if (monthlyPayment) result.monthlyPayment = monthlyPayment.amount;
    const currency = amount?.currency || monthlyPayment?.currency;
    if (currency) result.currency = currency;
  }
  return { fields: result, opening };
}

function savingsRows(blocks) {
  const words = (blocks || []).flatMap(block => block.paragraphs.flatMap(paragraph => paragraph.lines.flatMap(line => line.words)))
    .filter(word => word.text.trim() && word.bbox);
  const center = word => (word.bbox.y0 + word.bbox.y1) / 2;
  words.sort((a, b) => center(a) - center(b));
  const rows = [];
  for (const word of words) {
    const y = center(word);
    const height = word.bbox.y1 - word.bbox.y0;
    const last = rows.at(-1);
    if (last && y - last.y <= Math.max(height, last.height) * 0.45) {
      last.words.push(word);
    } else rows.push({ y, height, words: [word] });
  }
  return rows.map(row => row.words.sort((a, b) => a.bbox.x0 - b.bbox.x0).map(word => word.text).join(' ')).join('\n');
}

function combineSavingsReads(primary, fallback) {
  const fields = { ...primary.fields };
  const mismatch = fields.currency && fallback.fields.currency && fields.currency !== fallback.fields.currency;
  for (const [key, value] of Object.entries(fallback.fields)) {
    if (mismatch && ['amount', 'monthlyPayment', 'currency'].includes(key)) continue;
    fields[key] ??= value;
  }
  return { fields, opening: primary.opening || fallback.opening };
}

function readSavingsRecognition(data) {
  return combineSavingsReads(parseSavingsPhoto(savingsRows(data.blocks)), parseSavingsPhoto(data.text));
}

function applySavingsPhoto({ fields, opening }, formValues) {
  const form = assetForm.elements;
  if (opening && !fields.termMonths && !form.termMonths.value) {
    const maturity = fields.maturity || form.maturity.value;
    const [startYear, startMonth] = opening.split('-').map(Number);
    const [endYear, endMonth] = maturity.split('-').map(Number);
    const termMonths = (endYear - startYear) * 12 + endMonth - startMonth;
    if (savingsEstimate({ maturity, termMonths })?.start === opening) fields.termMonths = termMonths;
  }
  const changes = Object.entries(fields).filter(([key]) => form[key].value === formValues[key]);
  for (const [key, value] of changes) form[key].value = value;
  updateSavingsPreview();
  const missing = { name: '상품명', amount: '누적 납입액', maturity: '만기일', termMonths: '기간', interest: '연이율', monthlyPayment: '월 납입액' };
  const unfilled = Object.entries(missing).filter(([key]) => !form[key].value).map(([, label]) => label);
  const status = changes.length ? '사진에서 읽어 채운 값과 통화를 확인한 뒤 저장하세요.' : '사진에 표시된 적금 항목을 찾지 못했습니다. 항목 이름과 숫자가 함께 보이는 캡처로 다시 시도하세요.';
  $('ocr-status').textContent = unfilled.length && changes.length ? `${status} 빈 항목: ${unfilled.join(', ')}.` : status;
}

async function prepareOcrImage(file) {
  const url = URL.createObjectURL(file);
  try {
    const image = await new Promise((resolve, reject) => {
      const photo = new Image();
      photo.onload = () => resolve(photo);
      photo.onerror = reject;
      photo.src = url;
    });
    const scale = Math.min(2, 2400 / Math.max(image.naturalWidth, image.naturalHeight), Math.max(1, 870 / image.naturalWidth));
    const canvas = element('canvas');
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const context = canvas.getContext('2d');
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return await new Promise((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('Invalid image')), 'image/png'));
  } finally {
    URL.revokeObjectURL(url);
  }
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

$('asset-file').addEventListener('change', async event => {
  const file = event.target.files[0];
  const type = assetForm.elements.type.value;
  const formValues = Object.fromEntries([...assetForm.elements].filter(field => field.name).map(field => [field.name, field.value]));
  const run = ++ocrRun;
  const active = () => run === ocrRun && $('asset-dialog').open && assetForm.elements.type.value === type;
  const status = $('ocr-status');
  const options = $('ocr-options');
  options.replaceChildren();
  status.textContent = '';
  if (!file) return;
  if (file.size > 20 * 1024 * 1024) {
    status.textContent = '20MB 이하의 이미지 파일을 선택하세요.';
    event.target.value = '';
    return;
  }
  status.textContent = type === 'savings' ? '사진에서 적금 정보를 읽는 중입니다.' : '캡처에서 금액을 읽는 중입니다.';
  let ocrImage;
  try {
    ocrImage = await prepareOcrImage(file);
  } catch {
    if (active()) {
      status.textContent = '이 사진 형식을 열 수 없습니다. PNG 화면 캡처 또는 JPG 사진으로 다시 선택하세요.';
      event.target.value = '';
    }
    return;
  }
  let worker;
  try {
    if (!active()) return;
    const tesseract = await loadOcr();
    if (!active()) return;
    worker = await tesseract.createWorker(['kor', 'eng', 'vie']);
    if (!active()) return;
    const result = await worker.recognize(ocrImage, {}, { text: true, blocks: type === 'savings' });
    if (!active()) return;
    if (type === 'savings') {
      let parsed = readSavingsRecognition(result.data);
      const { fields, opening } = parsed;
      const missing = !fields.maturity || fields.interest == null || fields.amount == null || fields.monthlyPayment == null || (!fields.termMonths && !opening);
      if (missing) {
        status.textContent = '사진에서 나머지 적금 항목을 읽는 중입니다.';
        try {
          await worker.setParameters({ tessedit_pageseg_mode: tesseract.PSM.SPARSE_TEXT });
          const retry = await worker.recognize(ocrImage, {}, { text: true, blocks: true });
          parsed = combineSavingsReads(parsed, readSavingsRecognition(retry.data));
        } catch { /* Keep any values read on the first pass. */ }
      }
      if (active()) applySavingsPhoto(parsed, formValues);
      return;
    }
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
    if (active()) {
      status.textContent = '사진 인식에 실패했습니다. 인터넷 연결을 확인하고 사진을 다시 선택하세요.';
      event.target.value = '';
    }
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
  $('asset-file').value = '';
  $('ocr-status').textContent = '';
  $('ocr-options').replaceChildren();
  updateAssetFields();
});
$('asset-dialog').addEventListener('close', () => { ocrRun++; });
for (const dialog of document.querySelectorAll('dialog')) dialog.addEventListener('close', applyPendingRelease);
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
    ratesDirty = true;
    setStatus(error.message);
  }
});

$('fx-auto').addEventListener('click', () => {
  const rates = latestRates();
  if (!rates) return;
  const record = draft();
  copyRates(record, rates);
  record.manualRates = month !== currentMonth;
  const wasDirty = ratesDirty;
  try {
    ratesDirty = false;
    saveMonth(record);
    setStatus('최신 기준 환율을 이 달에 적용했습니다.');
  } catch (error) {
    ratesDirty = wasDirty;
    setStatus(error.message);
  }
});
$('fx-refresh').addEventListener('click', refreshRates);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  checkRelease();
  if (Date.now() - lastFxCheck >= 300000) refreshRates();
});
window.addEventListener('pageshow', checkRelease);
window.addEventListener('focus', checkRelease);
window.addEventListener('online', checkRelease);

$('export').addEventListener('click', () => {
  const url = URL.createObjectURL(new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' }));
  const link = element('a');
  link.href = url;
  link.download = `mymoney_backup_${month}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

$('import').addEventListener('click', () => {
  backupPending = true;
  $('backup-file').click();
});
$('backup-file').addEventListener('cancel', () => {
  backupPending = false;
  applyPendingRelease();
});
$('backup-file').addEventListener('change', async event => {
  const file = event.target.files[0];
  event.target.value = '';
  try {
    if (!file) return;
    const data = readBackup(JSON.parse(await file.text()));
    if (!confirm('현재 월별 기록을 백업 파일의 기록으로 교체할까요?')) return;
    persist(data);
    const latest = Object.keys(state.months).sort().at(-1);
    selectMonth(Object.hasOwn(state.months, month) ? month : latest || currentMonth);
    setStatus('백업을 불러왔습니다.');
  } catch (error) {
    setStatus(`백업을 읽지 못했습니다. ${error.message}`);
  } finally {
    backupPending = false;
    applyPendingRelease();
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
selectMonth(resumeMonth());
setStatus(startupMessage);
refreshRates();
checkRelease();
setInterval(checkRelease, 60000);
