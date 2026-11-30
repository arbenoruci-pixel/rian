import { resolveMonthlyMealAllowance } from './mealPolicy.js';

function n(value) {
  const parsed = Number(value || 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

function clean(value) {
  return String(value || '').trim();
}

function up(value) {
  return clean(value).toUpperCase();
}

function monthKey(value) {
  return clean(value).slice(0, 7);
}

const EXCLUDED_PAYROLL_ROLES = new Set([
  'ADMIN',
  'ADMIN_MASTER',
  'SUPERADMIN',
  'OWNER',
  'PRONAR',
  'MASTER',
  'SYSTEM',
]);

const EXCLUDED_PAYROLL_PINS = new Set(['2380']);

export function isPayrollEligibleWorker(worker = {}) {
  const role = up(worker?.role);
  const pin = clean(worker?.pin);
  const name = up(worker?.name);

  if (worker?.is_active === false) return false;
  if (EXCLUDED_PAYROLL_PINS.has(pin)) return false;
  if (EXCLUDED_PAYROLL_ROLES.has(role)) return false;
  if (name.includes('MASTER USER')) return false;
  if (name === 'MASTER') return false;

  return true;
}

function isSalaryPayment(row) {
  return up(row?.status) === 'SALARY_PAID' || up(row?.type) === 'SALARY_PAYMENT';
}

function isWithinMonth(row, month) {
  if (isSalaryPayment(row)) {
    const declaredMonth = [row.payroll_month, row.month].map(monthKey).find(value => /^\d{4}-(0[1-9]|1[0-2])$/.test(value));
    const salaryLabel = clean(row.note).match(/\bRROGA\s+(\d{4}-(?:0[1-9]|1[0-2]))\b/i);
    const handoffPeriod = clean(row.handoff_note).match(/\b(?:SALARY_PAID:|month=)(\d{4}-(?:0[1-9]|1[0-2]))\b/i);
    const period = declaredMonth || salaryLabel?.[1] || handoffPeriod?.[1];
    if (period) return period === month;
  }

  const created = row?.created_at || row?.updated_at || row?.approved_at || row?.handed_at || '';
  return monthKey(created) === month;
}

function matchesWorker(row, worker) {
  // Salary and advance rows belong to their recipient. Dispatch can record both.
  if (isSalaryPayment(row) || up(row?.status) === 'ADVANCE' || up(row?.type) === 'ADVANCE') {
    return matchesPayrollRecipient(row, worker);
  }
  const pin = clean(worker?.pin);
  const name = up(worker?.name);
  const rowPins = [
    row?.created_by_pin,
    row?.worker_pin,
    row?.handed_by_pin,
    row?.approved_by_pin,
    row?.driver_pin,
    row?.transport_pin,
  ].map(clean).filter(Boolean);

  if (pin && rowPins.includes(pin)) return true;

  const rowNames = [
    row?.created_by_name,
    row?.worker_name,
    row?.handed_by_name,
    row?.approved_by_name,
    row?.driver_name,
    row?.transport_name,
  ].map(up).filter(Boolean);

  return Boolean(name && rowNames.includes(name));
}

export function matchesPayrollRecipient(row = {}, worker = {}) {
  const recipientPin = clean(row.created_by_pin || row.worker_pin);
  // An explicit recipient PIN wins over names (including same-name staff).
  if (recipientPin) return Boolean(clean(worker.pin) && recipientPin === clean(worker.pin));
  const recipientName = up(row.created_by_name || row.worker_name);
  return Boolean(recipientName && recipientName === up(worker.name));
}

function isTransportRow(row) {
  const type = up(row?.type);
  const source = up(row?.source_module);
  if (type === 'TRANSPORT' || source === 'TRANSPORT') return true;
  if (clean(row?.transport_order_id) || clean(row?.transport_code_str)) return true;
  return /\bT\d+\b/i.test(`${clean(row?.order_code)} ${clean(row?.note)} ${clean(row?.client_name)}`);
}

function rowM2(row) {
  const direct = [
    row?.transport_m2,
    row?.m2,
    row?.m2_total,
    row?.data?.m2,
    row?.data?.m2_total,
    row?.data?.pay?.m2,
  ];
  for (const item of direct) {
    const val = n(item);
    if (val > 0) return val;
  }

  const text = `${clean(row?.note)} ${clean(row?.client_name)}`;
  const match = text.match(/(\d+(?:[.,]\d+)?)\s*(?:m²|m2)/i);
  if (match?.[1]) return n(String(match[1]).replace(',', '.'));
  return 0;
}

function amountOf(rows) {
  return rows.reduce((sum, row) => sum + n(row?.amount), 0);
}

// Source payment rows keep their original amount while Dispatch receives cash
// in parts. Replace linked tracked rows with the remaining handoff balance once.
// Callers supply rows already scoped to their worker and payroll month.
export function pendingPayrollHandoffSummary(paymentRows = [], handoffs) {
  const rows = (Array.isArray(paymentRows) ? paymentRows : []).filter(row => up(row?.status) === 'PENDING_DISPATCH_APPROVAL');
  if (handoffs === undefined) return { amount:amountOf(rows), count:rows.length };
  if (!Array.isArray(handoffs)) throw new Error('PAYROLL_HANDOFFS_UNAVAILABLE');
  const byPayment = new Map();
  for (const handoff of handoffs) {
    if (handoff?.receipt_tracking !== true || up(handoff.status) !== 'PENDING_DISPATCH_APPROVAL') continue;
    if (!Array.isArray(handoff.pending_payment_ids) || !handoff.pending_payment_ids.length || handoff.receipt_outstanding_amount == null || !Number.isFinite(Number(handoff.receipt_outstanding_amount)) || Number(handoff.receipt_outstanding_amount) < 0) throw new Error('PAYROLL_HANDOFF_LINKS_UNAVAILABLE');
    for (const id of handoff.pending_payment_ids) {
      const previous = byPayment.get(String(id));
      if (previous && String(previous.id) !== String(handoff.id)) throw new Error('PAYROLL_HANDOFF_LINKS_AMBIGUOUS');
      byPayment.set(String(id),handoff);
    }
  }
  let totalCents = 0;
  let count = 0;
  const seen = new Set();
  for (const row of rows) {
    const handoff = byPayment.get(String(row.id));
    if (!handoff) { totalCents += Math.round(n(row.amount)*100); count++; continue; }
    const id = String(handoff.id);
    if (seen.has(id)) continue;
    seen.add(id);
    totalCents += Math.round(Number(handoff.receipt_outstanding_amount)*100);
    count++;
  }
  return { amount:totalCents/100, count };
}

export function getCurrentPayrollMonth(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

export function getMonthWindow(month) {
  const safeMonth = /^\d{4}-\d{2}$/.test(String(month || '')) ? String(month) : getCurrentPayrollMonth();
  const [year, monthNumber] = safeMonth.split('-').map(Number);
  const start = new Date(Date.UTC(year, monthNumber - 1, 1, 0, 0, 0));
  const end = new Date(Date.UTC(year, monthNumber, 1, 0, 0, 0));
  return {
    month: safeMonth,
    startIso: start.toISOString(),
    endIso: end.toISOString(),
  };
}

export function buildMonthlyPayrollPreview({ workers = [], paymentRows = [], month = getCurrentPayrollMonth(), mealPolicy = {}, handoffs } = {}) {
  const safeMonth = String(month || getCurrentPayrollMonth()).slice(0, 7);
  const rows = Array.isArray(paymentRows) ? paymentRows.filter((row) => isWithinMonth(row, safeMonth)) : [];
  const eligibleWorkers = (Array.isArray(workers) ? workers : []).filter(isPayrollEligibleWorker);

  return eligibleWorkers.map((worker, index) => {
    const workerRows = rows.filter((row) => matchesWorker(row, worker));
    // UNIFIED_ARKA_PAYROLL_V1:PROFILE_FORMULA — explicit flags are authoritative.
    const salaryEnabled = worker?.pay_salary_enabled !== false;
    const baseSalary = salaryEnabled ? n(worker?.salary ?? worker?.baseSalary) : 0;
    // MEAL_POLICY_DATED_V1: resolve by payroll period, never by payment date.
    const mealAllowance = resolveMonthlyMealAllowance(worker, safeMonth, mealPolicy);
    const mealEnabled = mealAllowance.enabled;
    const bonusUshqim = mealAllowance.amount;
    const transportBonusEnabled = worker?.pay_transport_bonus_enabled === true;
    const bonusTransport = transportBonusEnabled ? n(worker?.pay_transport_bonus_amount ?? worker?.bonus_transport) : 0;
    const manualAdvance = n(worker?.avans_manual ?? worker?.manualAdvance);
    const longTermDebt = n(worker?.borxh_afatgjat ?? worker?.longTermDebt);
    const isHybridTransport = worker?.pay_commission_enabled === true && up(worker?.pay_cash_mode) === 'HYBRID_COMMISSION';
    const commissionRateM2 = isHybridTransport ? Math.max(0, n(worker?.pay_commission_rate_m2 ?? worker?.commission_rate_m2)) : 0;

    const advanceRows = workerRows.filter((row) => up(row?.status) === 'ADVANCE' || up(row?.type) === 'ADVANCE');
    const mealRows = workerRows.filter((row) => ['MEAL_PAYMENT', 'MEAL_COVERED'].includes(up(row?.type)) || /\b(USHQIM|MEAL)\b/i.test(clean(row?.note)));
    const debtRows = workerRows.filter((row) => ['OWED', 'REJECTED', 'WORKER_DEBT'].includes(up(row?.status)));
    const openCashRows = workerRows.filter((row) => {
      const type = up(row?.type);
      const status = up(row?.status);
      if (['ADVANCE', 'MEAL_PAYMENT', 'MEAL_COVERED', 'EXPENSE', 'TIMA'].includes(type)) return false;
      return ['PENDING', 'COLLECTED'].includes(status);
    });
    const pendingHandoffRows = workerRows.filter((row) => up(row?.status) === 'PENDING_DISPATCH_APPROVAL');
    const salaryPaidRows = workerRows.filter(isSalaryPayment);

    const transportRows = workerRows.filter((row) => {
      const status = up(row?.status);
      return isTransportRow(row) && ['ACCEPTED_BY_DISPATCH', 'APPROVED', 'ACCEPTED', 'DONE', 'DELIVERED', 'COLLECTED'].includes(status);
    });
    const transportM2 = transportRows.reduce((sum, row) => sum + rowM2(row), 0);
    const transportCommission = isHybridTransport ? transportM2 * commissionRateM2 : 0;

    const advancesTotal = amountOf(advanceRows) + manualAdvance;
    const mealTotal = amountOf(mealRows);
    const debtTotal = amountOf(debtRows) + longTermDebt;
    const openCash = amountOf(openCashRows);
    const pendingHandoff = pendingPayrollHandoffSummary(pendingHandoffRows, handoffs).amount;
    const salaryPaidAmount = amountOf(salaryPaidRows);
    const salaryPaidAt = salaryPaidRows
      .map((row) => row?.updated_at || row?.created_at || '')
      .filter(Boolean)
      .sort()
      .slice(-1)[0] || '';

    // Payroll monthly salary rule:
    // Monthly salary is affected only by personal advances.
    // Transport commission, meals, company expenses, and client cash are informational/control fields.
    const gross = baseSalary + bonusTransport + bonusUshqim;
    const deductions = advancesTotal;
    const net = Math.max(0, gross - deductions);
    const carryOver = Math.max(0, deductions - gross);

    const warnings = [];
    if (openCash > 0) warnings.push(`Ka cash të hapur: €${openCash.toFixed(2)}`);
    if (pendingHandoff > 0) warnings.push(`Ka dorëzim në pritje: €${pendingHandoff.toFixed(2)}`);
    if (carryOver > 0) warnings.push(`Avansi kalon rrogën, bartet: €${carryOver.toFixed(2)}`);
    if (baseSalary <= 0) warnings.push('Mungon rroga bazë');

    let statusKind = 'ok';
    let statusLabel = 'OK PËR PAGESË';
    if (salaryPaidRows.length > 0) {
      statusKind = 'paid';
      statusLabel = 'PAGUAR';
    } else if (openCash > 0 || pendingHandoff > 0) {
      statusKind = 'blocked';
      statusLabel = 'BLLOKUAR';
    } else if (warnings.length > 0) {
      statusKind = 'review';
      statusLabel = 'KONTROLLO';
    }

    return {
      ...worker,
      key: clean(worker?.id) || clean(worker?.pin) || `${index}`,
      id: worker?.id || null,
      pin: clean(worker?.pin),
      role: clean(worker?.role),
      name: clean(worker?.name) || 'PA EMËR',
      salaryEnabled,
      mealEnabled,
      mealPolicy: mealAllowance.policy,
      transportBonusEnabled,
      commissionEnabled: isHybridTransport,
      cashMode: up(worker?.pay_cash_mode || (isHybridTransport ? 'HYBRID_COMMISSION' : 'FULL_CASH')),
      baseSalary,
      bonusTransport,
      bonusUshqim,
      transportM2,
      transportCommission,
      advancesTotal,
      mealTotal,
      debtTotal,
      openCash,
      pendingHandoff,
      salaryPaidAmount,
      salaryPaidAt,
      gross,
      deductions,
      net: statusKind === 'paid' ? 0 : net,
      carryOver,
      warnings,
      statusKind,
      statusLabel,
      blocked: statusKind === 'blocked',
      paid: statusKind === 'paid',
    };
  });
}
