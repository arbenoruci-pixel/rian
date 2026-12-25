"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import Link from "@/lib/routerCompat.jsx";
import { supabase } from "@/lib/supabaseClient";
import { getActor } from "@/lib/actorSession";
import { buildMonthlyPayrollPreview, getMonthWindow } from "@/lib/payrollMonthClose";
import { fetchMealPolicy } from "@/lib/mealPolicyClient";
import { requestHandoffReceipts } from "@/lib/handoffReceiptClient";

const RESERVE_AMOUNT = 1000;
const OWNER_REPAYMENT_PERCENT = 30;
const PROFIT_SPLIT_PERCENT = 70;
const OWNER_PROFIT_SHARE = 50;
const DB_TIMEOUT_MS = 4500;
const OPEN_CASH_STATUSES = ["PENDING", "COLLECTED"];
const OPEN_CASH_EXCLUDED_TYPES = new Set([
  "EXPENSE",
  "TIMA",
  "MEAL_PAYMENT",
  "MEAL_COVERED",
  "ADVANCE",
  "SALARY_PAYMENT",
]);

function n(value) {
  const parsed = Number(value || 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

function upper(value) {
  return String(value || "").trim().toUpperCase();
}

function parseMoneyInput(value) {
  const raw = String(value ?? "").trim().replace(/\s/g, "").replace(",", ".");
  if (!raw || !/^[+-]?(?:\d+(?:\.\d{1,2})?|\.\d{1,2})$/.test(raw)) return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

function isKapakuManager(actor) {
  const role = upper(actor?.role);
  const pin = String(actor?.pin || "").trim();
  return pin === "2380" || ["MASTER", "ADMIN", "ADMIN_MASTER", "SUPERADMIN", "DISPATCH"].includes(role);
}

function budgetCategoryLabel(value) {
  const key = upper(value);
  if (key === "WORKER_TO_DISPATCH") return "PRANIM NGA DISPATCH";
  if (key === "MASTER_CASH_RECONCILE") return "RREGULLIM MASTER CASH";
  if (key === "PAYROLL_MONTH_CLOSE") return "MBYLLJE RROGASH";
  if (key === "MANUAL_BUDGET_ADJUSTMENT") return "RREGULLIM MANUAL BUXHETI";
  if (key === "OWNER_CAPITAL_IN") return "KAPITAL PRONARI";
  if (key === "OWNER_LOAN_IN") return "BORXH PRONARI";
  if (key === "OWNER_REPAYMENT_OUT") return "KTHIM PRONARI";
  if (key === "OWNER_PROFIT_DISTRIBUTION_OUT") return "NDARJE PROFITI";
  return value || "LËVIZJE";
}

function ownerEntryTypeLabel(value) {
  const key = upper(value);
  if (key === "CAPITAL_LONG_TERM") return "AFATGJATË";
  if (key === "LOAN_SHORT_TERM") return "AFATSHKURT";
  if (key === "REPAYMENT") return "KTHIM";
  if (key === "CORRECTION") return "KORRIGJIM";
  if (key === "WRITE_OFF") return "SHLYERJE";
  return value || "—";
}

function actionTitle(mode) {
  if (mode === "ADD_BUDGET") return "SHTO BUXHET";
  if (mode === "REMOVE_BUDGET") return "SHPENZIM — HEK NGA BUXHETI";
  if (mode === "ALIGN_BALANCE") return "KORRIGJO BILANCIN E NUMËRUAR";
  return "RREGULLIM BUXHETI";
}

function money(value) {
  return `€${n(value).toLocaleString("de-DE", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function signedMoney(value) {
  const amount = n(value);
  const sign = amount > 0 ? "+" : amount < 0 ? "-" : "";
  return `${sign}${money(Math.abs(amount))}`;
}

function fmtDateTime(value) {
  if (!value) return "—";
  try {
    return new Date(value).toLocaleString("sq-AL", {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "—";
  }
}

function compactError(error) {
  const msg = String(error?.message || error?.details || error?.hint || error || "").trim();
  if (!msg) return "Nuk u lexua";
  if (msg.length > 120) return `${msg.slice(0, 120)}...`;
  return msg;
}

function withTimeout(promise, ms = DB_TIMEOUT_MS, label = "Kërkesa mori shumë kohë") {
  let timer = null;
  return Promise.race([
    Promise.resolve(promise),
    new Promise((_, reject) => {
      timer = window.setTimeout(() => reject(new Error(label)), ms);
    }),
  ]).finally(() => {
    try {
      if (timer) window.clearTimeout(timer);
    } catch {}
  });
}

function startOfCurrentMonthIso() {
  const d = new Date();
  return new Date(d.getFullYear(), d.getMonth(), 1, 0, 0, 0).toISOString();
}

function isOpenCashRow(row) {
  const status = upper(row?.status);
  const type = upper(row?.type);
  if (!OPEN_CASH_STATUSES.includes(status)) return false;
  if (OPEN_CASH_EXCLUDED_TYPES.has(type)) return false;
  return true;
}

function ownerBucket(entries = [], ownerId, entryType) {
  return entries
    .filter((entry) => String(entry?.owner_id) === String(ownerId))
    .filter((entry) => upper(entry?.status || "ACTIVE") === "ACTIVE")
    .filter((entry) => upper(entry?.entry_type) === entryType)
    .reduce((sum, entry) => sum + n(entry?.remaining_amount), 0);
}

function ownerTotal(entries = [], ownerId) {
  return entries
    .filter((entry) => String(entry?.owner_id) === String(ownerId))
    .filter((entry) => upper(entry?.status || "ACTIVE") === "ACTIVE")
    .reduce((sum, entry) => sum + n(entry?.remaining_amount), 0);
}

function sourceLabel(row) {
  const src = String(row?.source_type || row?.source || "").trim();
  const id = row?.source_id || row?.sourceId || "";
  if (src && id) return `${budgetCategoryLabel(src)} #${id}`;
  return src ? budgetCategoryLabel(src) : (id ? `#${id}` : "—");
}

function ledgerDescription(row) {
  return String(row?.description || row?.note || row?.memo || row?.category || "—").trim() || "—";
}

function normalizeRpcArray(value) {
  return Array.isArray(value) ? value : [];
}

function normalizeRpcObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

const sessionId = (value) => String(value?.id || value?.user_id || "");

function emptyFinanceState(error = "") {
  return { summary:null, ledger:[], owners:[], ownerEntries:[], fixedExpenses:[], users:[], monthPayments:[], openPayments:[], handoffs:[], payrollRows:[], mealPolicy:null, receiptSummary:null, actorId:"", month:"", errors:error ? { preview:error } : {} };
}

async function readKapakuPreview({ startIso, endIso }) {
  const res = await withTimeout(
    supabase.rpc("get_arka_kapaku_preview", {
      p_month_start: startIso,
      p_month_end: endIso,
    }),
    DB_TIMEOUT_MS,
    "Kapaku preview: Nuk u lexua"
  );
  if (res?.error) throw res.error;
  return res?.data || {};
}

function MiniStat({ label, value, tone = "neutral", sub = "" }) {
  return (
    <div className={`arkaMiniStat ${tone}`}>
      <div className="arkaMiniStatLabel">{label}</div>
      <div className="arkaMiniStatValue">{value}</div>
      {sub ? <div className="arkaMiniStatSub">{sub}</div> : null}
    </div>
  );
}

function RowLine({ label, value, strong = false, tone = "" }) {
  return (
    <div style={styles.rowLine}>
      <span style={styles.rowLabel}>{label}</span>
      <strong style={{ ...styles.rowValue, ...(strong ? styles.rowValueStrong : null), ...(tone === "bad" ? styles.badText : null), ...(tone === "ok" ? styles.okText : null) }}>{value}</strong>
    </div>
  );
}

function ReadError({ label, error }) {
  if (!error) return null;
  return (
    <div style={styles.errorBox}>
      {label}: {error || "Nuk u lexua"}
    </div>
  );
}

function KapakuPage() {
  const [loading, setLoading] = useState(true);
  const [actor, setActor] = useState(null);
  const [actionMode, setActionMode] = useState(null);
  const [form, setForm] = useState({ amount: "", targetBalance: "", reason: "", note: "", alignConfirmed: false });
  const [submitting, setSubmitting] = useState(false);
  const [actionError, setActionError] = useState("");
  const [actionMessage, setActionMessage] = useState("");
  const [state, setState] = useState(() => emptyFinanceState());
  const loadVersion = useRef(0);

  async function reload() {
    const version = ++loadVersion.current;
    const actorId = sessionId(getActor());
    setLoading(true);
    try {
      if (!actorId) throw new Error("Hyr përsëri për ta lexuar kapakun e arkës.");
      const mealPolicy = await fetchMealPolicy({ scope:"team", force:true });
      if (mealPolicy?.actorId !== actorId || !/^\d{4}-(0[1-9]|1[0-2])-\d{2}$/.test(mealPolicy?.businessDate || "") || !Array.isArray(mealPolicy?.settings) || !Array.isArray(mealPolicy?.policies)) throw new Error("Rregulli i ushqimit nuk u verifikua. Rifresko përpara llogaritjes së profitit.");
      const month = mealPolicy.businessDate.slice(0, 7);
      const { startIso, endIso } = getMonthWindow(month);
      const [data, receipts] = await Promise.all([
        readKapakuPreview({ startIso, endIso }),
        requestHandoffReceipts({ action:"list" }),
      ]);
      if (version !== loadVersion.current || actorId !== sessionId(getActor())) return;
      if (!normalizeRpcObject(data?.summary) || data.summary.current_balance == null || !Number.isFinite(Number(data.summary.current_balance)) || !["users","monthPayments","openPayments","fixedExpenses"].every(key => Array.isArray(data?.[key]))) throw new Error("Shumat e arkës dhe rrogave nuk u ngarkuan plotësisht.");
      if (receipts?.actorId !== actorId || receipts?.manager !== true || !Array.isArray(receipts?.handoffs) || receipts?.summary?.outstandingTotal == null || !Number.isFinite(Number(receipts.summary.outstandingTotal)) || Number(receipts.summary.outstandingTotal) < 0) throw new Error("Dorëzimet në pritje nuk u verifikuan. Rifresko përpara llogaritjes së profitit.");
      if (receipts.handoffs.some(row => row.receipt_tracking === true && upper(row.status) === "PENDING_DISPATCH_APPROVAL" && (!Array.isArray(row.pending_payment_ids) || row.pending_payment_ids.length === 0))) throw new Error("Lidhja e dorëzimeve me pagesat nuk u verifikua. Provo përsëri.");
      const payrollRows = buildMonthlyPayrollPreview({ workers:data.users, paymentRows:data.monthPayments, month, mealPolicy, handoffs:receipts.handoffs });
      setState({
        summary: normalizeRpcObject(data?.summary),
        ledger: normalizeRpcArray(data?.ledger),
        owners: normalizeRpcArray(data?.owners),
        ownerEntries: normalizeRpcArray(data?.ownerEntries),
        fixedExpenses: normalizeRpcArray(data?.fixedExpenses),
        users: normalizeRpcArray(data?.users),
        monthPayments: normalizeRpcArray(data?.monthPayments),
        openPayments: normalizeRpcArray(data?.openPayments),
        handoffs: receipts.handoffs,
        receiptSummary: receipts.summary,
        mealPolicy,
        actorId,
        month,
        payrollRows,
        errors: {},
      });
    } catch (error) {
      if (version === loadVersion.current) setState(emptyFinanceState(compactError(error) || "Nuk u lexua"));
    } finally {
      if (version === loadVersion.current) setLoading(false);
    }
  }

  useEffect(() => {
    const changed = () => {
      loadVersion.current++;
      setActor(getActor()); setState(emptyFinanceState()); setActionMode(null); setActionError("");
      void reload();
    };
    const refresh = () => { if (document.visibilityState !== "hidden") void reload(); };
    setActor(getActor());
    const t = window.setTimeout(() => {
      void reload();
    }, 80);
    window.addEventListener("tepiha:session-changed", changed);
    window.addEventListener("tepiha:meal-policy-updated", refresh);
    window.addEventListener("arka:refresh", refresh);
    window.addEventListener("focus", refresh);
    window.addEventListener("online", refresh);
    return () => {
      loadVersion.current++;
      window.clearTimeout(t);
      window.removeEventListener("tepiha:session-changed", changed);
      window.removeEventListener("tepiha:meal-policy-updated", refresh);
      window.removeEventListener("arka:refresh", refresh);
      window.removeEventListener("focus", refresh);
      window.removeEventListener("online", refresh);
    };
  }, []);

  const computed = useMemo(() => {
    const companyCash = n(state.summary?.current_balance);
    const totalIn = n(state.summary?.total_in);
    const totalOut = n(state.summary?.total_out);

    const activeOwners = (state.owners || []).filter((owner) => owner?.is_active !== false);
    const ownerCards = activeOwners.map((owner) => ({
      ...owner,
      totalRemaining: ownerTotal(state.ownerEntries, owner?.id),
      shortTermRemaining: ownerBucket(state.ownerEntries, owner?.id, "LOAN_SHORT_TERM"),
      longTermRemaining: ownerBucket(state.ownerEntries, owner?.id, "CAPITAL_LONG_TERM"),
    }));
    const totalOwnerBalance = ownerCards.reduce((sum, owner) => sum + n(owner.totalRemaining), 0);

    const fixedRows = (state.fixedExpenses || []).filter((row) => row && row.active !== false);
    const essentialObligations = fixedRows
      .filter((row) => row?.essential !== false)
      .reduce((sum, row) => sum + n(row?.amount), 0);

    const payrollRows = state.payrollRows || [];
    const payrollNet = payrollRows.reduce((sum, row) => sum + n(row?.net), 0);

    const openCashRows = (state.openPayments || []).filter(isOpenCashRow);
    const masterCashRows = openCashRows.filter((row) => String(row?.created_by_pin || "").trim() === "2380");
    const workerCashRows = openCashRows.filter((row) => String(row?.created_by_pin || "").trim() !== "2380");
    const masterCash = masterCashRows.reduce((sum, row) => sum + n(row?.amount), 0);
    const workerCash = workerCashRows.reduce((sum, row) => sum + n(row?.amount), 0);
    const openCashBlockers = masterCash + workerCash;

    const pendingDispatch = n(state.receiptSummary?.outstandingTotal);

    const distributableProfit = +(
      companyCash
      - RESERVE_AMOUNT
      - essentialObligations
      - payrollNet
      - openCashBlockers
      - pendingDispatch
    ).toFixed(2);

    const positiveProfit = Math.max(0, distributableProfit);
    const ownerRepaymentPool = +(positiveProfit * (OWNER_REPAYMENT_PERCENT / 100)).toFixed(2);
    const profitSplitPool = +(positiveProfit - ownerRepaymentPool).toFixed(2);
    const arbenProfit = +(profitSplitPool * (OWNER_PROFIT_SHARE / 100)).toFixed(2);
    const fitimProfit = +(profitSplitPool * (OWNER_PROFIT_SHARE / 100)).toFixed(2);

    return {
      companyCash,
      totalIn,
      totalOut,
      ownerCards,
      totalOwnerBalance,
      essentialObligations,
      payrollRows,
      payrollNet,
      workerCash,
      masterCash,
      openCashBlockers,
      pendingDispatch,
      distributableProfit,
      ownerRepaymentPool,
      profitSplitPool,
      arbenProfit,
      fitimProfit,
    };
  }, [state]);

  const canManageKapaku = isKapakuManager(actor);
  const financeReady = !loading && Boolean(state.mealPolicy && state.receiptSummary && state.summary && state.actorId === sessionId(actor) && state.actorId === sessionId(getActor()) && !state.errors.preview);
  const verifiedMoney = value => financeReady ? money(value) : "—";
  const formAmount = parseMoneyInput(form.amount);
  const formTargetBalance = parseMoneyInput(form.targetBalance);
  const validAmount = formAmount !== null && formAmount > 0;
  const validTarget = formTargetBalance !== null && formTargetBalance >= 0;
  const previewAfter = actionMode === "ADD_BUDGET"
    ? +(computed.companyCash + formAmount).toFixed(2)
    : actionMode === "REMOVE_BUDGET"
      ? +(computed.companyCash - formAmount).toFixed(2)
      : actionMode === "ALIGN_BALANCE"
        ? (validTarget ? +formTargetBalance.toFixed(2) : computed.companyCash)
        : computed.companyCash;
  const previewDelta = +(previewAfter - computed.companyCash).toFixed(2);
  const validAction = actionMode === "ALIGN_BALANCE"
    ? validTarget && form.alignConfirmed
    : validAmount && (actionMode !== "REMOVE_BUDGET" || previewAfter >= 0);

  function openBudgetAction(mode) {
    if (!financeReady) { setActionError("Prit verifikimin e arkës, rrogave dhe dorëzimeve përpara rregullimit."); return; }
    setActionMode(mode);
    setForm({ amount: "", targetBalance: "", reason: "", note: "", alignConfirmed: false });
    setActionError("");
    setActionMessage("");
  }

  function closeBudgetAction() {
    if (submitting) return;
    setActionMode(null);
    setActionError("");
  }

  function updateForm(key, value) {
    setForm((prev) => ({ ...prev, [key]: value, ...(key === "alignConfirmed" ? {} : { alignConfirmed: false }) }));
    setActionError("");
  }

  async function confirmBudgetAction() {
    if (!actionMode || submitting) return;
    const pin = String(actor?.pin || "").trim();
    const name = String(actor?.name || actor?.full_name || pin || "").trim();
    const reason = String(form.reason || "").trim();
    const note = String(form.note || "").trim();

    if (!canManageKapaku) {
      setActionError("Nuk ke qasje për këtë veprim.");
      return;
    }
    if (!financeReady) {
      setActionError("Arka, rrogat dhe dorëzimet duhet të verifikohen para konfirmimit. Rifresko dhe provo përsëri.");
      return;
    }
    if (!pin) {
      setActionError("Mungon PIN-i i përdoruesit.");
      return;
    }
    if (!reason) {
      setActionError("Shkruaj arsyen e rregullimit.");
      return;
    }
    if ((actionMode === "ADD_BUDGET" || actionMode === "REMOVE_BUDGET") && !validAmount) {
      setActionError("Shuma duhet të jetë më e madhe se 0.");
      return;
    }
    if (actionMode === "REMOVE_BUDGET" && previewAfter < 0) {
      setActionError("Shpenzimi tejkalon buxhetin aktual.");
      return;
    }
    if (actionMode === "ALIGN_BALANCE" && (!validTarget || !form.alignConfirmed)) {
      setActionError("Shkruaj bilancin e plotë të numëruar dhe konfirmo korrigjimin.");
      return;
    }

    setSubmitting(true);
    setActionError("");
    setActionMessage("");
    try {
      const currentPolicy = await fetchMealPolicy({ scope:"team", force:true });
      if (currentPolicy?.actorId !== state.actorId || sessionId(getActor()) !== state.actorId) throw new Error("Llogaria ka ndryshuar. Hape përsëri kapakun e arkës.");
      if (currentPolicy.businessDate?.slice(0,7) !== state.month || JSON.stringify(currentPolicy.settings) !== JSON.stringify(state.mealPolicy.settings) || JSON.stringify(currentPolicy.policies) !== JSON.stringify(state.mealPolicy.policies)) {
        await reload();
        throw new Error("Rrogat ose rregulli i ushqimit kanë ndryshuar. Kontrollo llogaritjen dhe konfirmo përsëri.");
      }
      const { error } = await supabase.rpc("post_manual_budget_adjustment", {
        p_adjustment_type: actionMode,
        p_amount: actionMode === "ALIGN_BALANCE" ? null : formAmount,
        p_target_balance: actionMode === "ALIGN_BALANCE" ? formTargetBalance : null,
        p_reason: reason,
        p_note: note || null,
        p_actor_pin: pin,
        p_actor_name: name || null,
      });
      if (error) throw error;
      setActionMode(null);
      setActionMessage(actionMode === "REMOVE_BUDGET" ? `Shpenzimi ${money(formAmount)} u zbrit nga buxheti.` : "Buxheti u përditësua.");
      await reload();
    } catch (error) {
      setActionError(compactError(error) || "Buxheti nuk u përditësua.");
    } finally {
      setSubmitting(false);
    }
  }


  return (
    <div className="arkaSimplePage">
      <div className="arkaSimpleTop">
        <div>
          <div className="arkaSimpleEyebrow">KAPAKU I ARKËS</div>
          <h1 className="arkaSimpleTitle">KAPAKU I ARKËS</h1>
          <div className="arkaSimpleSub">KAPAKU • PREVIEW • RREGULLIME TË AUDITUARA</div>
        </div>
        <div className="arkaSimpleNav">
          <button className="arkaTopBtn" type="button" onClick={reload} disabled={loading}>{loading ? "DUKE LEXUAR" : "RIFRESKO"}</button>
          <Link className="arkaTopBtn" to="/arka">ARKA</Link>
        </div>
      </div>

      {loading ? <div className="arkaLoaderCard">DUKE LEXUAR KAPAKUN E ARKËS...</div> : null}
      {actionMessage ? <div style={styles.successBox}>{actionMessage}</div> : null}
      {actionError && !actionMode ? <div style={styles.errorBox}>BUXHETI: {actionError}</div> : null}
      <ReadError label="Kapaku preview RPC" error={state.errors.preview} />

      <section className="arkaHeroSingle arkaHeroMainDue">
        <div>
          <div className="arkaSectionTitle">BUXHETI AKTUAL</div>
          <div className="arkaSectionSub">COMPANY_BUDGET_SUMMARY ID=1</div>
        </div>
        <div className="arkaHeroDueHuge">{verifiedMoney(computed.companyCash)}</div>
      </section>

      <section className="arkaSectionCard">
        <div className="arkaSectionHeadCompact">
          <div>
            <div className="arkaSectionTitle">BUXHETI AKTUAL</div>
            <div className="arkaSectionSub">Cash në kompani / hyrje / dalje</div>
          </div>
          {canManageKapaku ? (
            <div style={styles.actionBtnWrap}>
              <button className="arkaPrimaryBtn" type="button" disabled={!financeReady || submitting} onClick={() => openBudgetAction("REMOVE_BUDGET")}>SHPENZIM • HEK NGA BUXHETI</button>
              <button className="arkaTopBtn" type="button" disabled={!financeReady || submitting} onClick={() => openBudgetAction("ADD_BUDGET")}>SHTO BUXHET</button>
              <details style={{ width: "100%", textAlign: "right" }}>
                <summary style={{ cursor: "pointer", fontSize: 12, padding: "8px 0" }}>Korrigjim i veçantë i bilancit</summary>
                <button className="arkaTopBtn" type="button" disabled={!financeReady || submitting} onClick={() => openBudgetAction("ALIGN_BALANCE")}>KORRIGJO BILANCIN E NUMËRUAR</button>
              </details>
            </div>
          ) : null}
        </div>
        <div className="arkaOwnerFormulaGrid compactStats">
          <MiniStat label="Cash në kompani" value={verifiedMoney(computed.companyCash)} tone="ok" />
          <MiniStat label="Total hyrje" value={verifiedMoney(computed.totalIn)} tone="info" />
          <MiniStat label="Total dalje" value={verifiedMoney(computed.totalOut)} tone="warn" />
          <MiniStat label="Përditësuar" value={fmtDateTime(state.summary?.updated_at)} tone="muted" />
        </div>
        <ReadError label="Buxheti aktual" error={state.errors.summary} />
      </section>

      <section className="arkaSectionCard">
        <div className="arkaSectionHeadCompact">
          <div>
            <div className="arkaSectionTitle">BORXHET NDAJ PRONARËVE</div>
            <div className="arkaSectionSub">Borxhe / investime • balancë historike</div>
          </div>
          <div className="arkaCashTotalPill">TOTAL {verifiedMoney(computed.totalOwnerBalance)}</div>
        </div>

        <div className="arkaSplitGrid detailPage">
          {computed.ownerCards.length ? computed.ownerCards.map((owner) => (
            <div key={owner.id || owner.owner_key} className="arkaWorkerCard">
              <div className="arkaWorkerTop">
                <div>
                  <div className="arkaWorkerName">{owner.display_name || owner.owner_key}</div>
                  <div className="arkaWorkerMeta">{owner.owner_key} • PROFIT {n(owner.profit_share_percent).toFixed(0)}%</div>
                </div>
                <div className="arkaCashTotalPill">{money(owner.totalRemaining)}</div>
              </div>
              <div style={styles.cleanBox}>
                <RowLine label="Afatshkurt" value={money(owner.shortTermRemaining)} />
                <RowLine label="Afatgjatë" value={money(owner.longTermRemaining)} />
                <RowLine label="Total i mbetur" value={money(owner.totalRemaining)} strong />
              </div>
            </div>
          )) : (
            <div className="arkaEmpty">Nuk u lexuan pronarët ose nuk ka rreshta.</div>
          )}
        </div>
        <ReadError label="Owner accounts" error={state.errors.owners} />
        <ReadError label="Owner capital entries" error={state.errors.ownerEntries} />
      </section>

      <section className="arkaSectionCard">
        <div className="arkaSectionHeadCompact">
          <div>
            <div className="arkaSectionTitle">OBLIGIME / RROGA / BLOCKERS</div>
            <div className="arkaSectionSub">Preview për waterfall</div>
          </div>
        </div>
        <div className="arkaOwnerFormulaGrid compactStats">
          <MiniStat label="Obligime" value={verifiedMoney(computed.essentialObligations)} tone="warn" />
          <MiniStat label="Rroga neto" value={verifiedMoney(computed.payrollNet)} tone="warn" />
          <MiniStat label="Cash i hapur workers" value={verifiedMoney(computed.workerCash)} tone={computed.workerCash > 0 ? "warn" : "ok"} />
          <MiniStat label="Master cash" value={verifiedMoney(computed.masterCash)} tone={computed.masterCash > 0 ? "warn" : "ok"} />
          <MiniStat label="Në pritje dispatch" value={verifiedMoney(computed.pendingDispatch)} tone={computed.pendingDispatch > 0 ? "warn" : "ok"} />
        </div>
        <ReadError label="Obligime" error={state.errors.fixedExpenses} />
        <ReadError label="Payroll users" error={state.errors.users} />
        <ReadError label="Payroll payments" error={state.errors.monthPayments} />
        <ReadError label="Cash i hapur" error={state.errors.openPayments} />
        <ReadError label="Në pritje dispatch" error={state.errors.handoffs} />
      </section>

      <section className="arkaSectionCard ownerFormulaBox">
        <div className="arkaSectionHeadCompact">
          <div>
            <div className="arkaSectionTitle">WATERFALL</div>
            <div className="arkaSectionSub">Preview vetëm • nuk krijon shpërndarje</div>
          </div>
          <div className="arkaCashTotalPill">{!financeReady ? "PRET VERIFIKIMIN" : computed.distributableProfit > 0 ? "KA PROFIT" : "NUK KA PROFIT"}</div>
        </div>

        <div style={styles.cleanBox}>
          <RowLine label="Cash në kompani" value={verifiedMoney(computed.companyCash)} strong />
          <RowLine label="- Rezervë" value={money(RESERVE_AMOUNT)} />
          <RowLine label="- Obligime" value={verifiedMoney(computed.essentialObligations)} />
          <RowLine label="- Rroga neto" value={verifiedMoney(computed.payrollNet)} />
          <RowLine label="- Cash i hapur" value={verifiedMoney(computed.openCashBlockers)} />
          <RowLine label="- Në pritje dispatch" value={verifiedMoney(computed.pendingDispatch)} />
          <RowLine
            label="= Profit i disponueshëm"
            value={verifiedMoney(computed.distributableProfit)}
            strong
            tone={computed.distributableProfit > 0 ? "ok" : "bad"}
          />
        </div>

        {!financeReady ? (
          <div style={styles.blockedBox} role="status">Llogaritja e profitit dhe rregullimet presin verifikimin e arkës, rrogave dhe dorëzimeve.</div>
        ) : computed.distributableProfit <= 0 ? (
          <div style={styles.blockedBox}>NUK KA PROFIT TË DISPONUESHËM</div>
        ) : (
          <div className="arkaOwnerFormulaGrid compactStats" style={{ marginTop: 12 }}>
            <MiniStat label="Kthim borxhi 30%" value={verifiedMoney(computed.ownerRepaymentPool)} tone="info" />
            <MiniStat label="Ndarje profiti 70%" value={verifiedMoney(computed.profitSplitPool)} tone="ok" />
            <MiniStat label="Arben 50%" value={verifiedMoney(computed.arbenProfit)} tone="strong" />
            <MiniStat label="Fitim 50%" value={verifiedMoney(computed.fitimProfit)} tone="strong" />
          </div>
        )}
      </section>

      <section className="arkaSectionCard">
        <div className="arkaSectionHeadCompact">
          <div>
            <div className="arkaSectionTitle">PARASHIKIM PROFITI</div>
            <div className="arkaSectionSub">Default: rezervë {money(RESERVE_AMOUNT)} • kthim borxhi {OWNER_REPAYMENT_PERCENT}% • ndarje profiti {PROFIT_SPLIT_PERCENT}%</div>
          </div>
        </div>
        <div style={styles.cleanBox}>
          <RowLine label="Kthim borxhi/investimi" value={`${OWNER_REPAYMENT_PERCENT}% • ${verifiedMoney(computed.ownerRepaymentPool)}`} />
          <RowLine label="Ndarje profiti 70%" value={`${PROFIT_SPLIT_PERCENT}% • ${verifiedMoney(computed.profitSplitPool)}`} />
          <RowLine label="Arben 50%" value={verifiedMoney(computed.arbenProfit)} />
          <RowLine label="Fitim 50%" value={verifiedMoney(computed.fitimProfit)} />
        </div>
      </section>

      <section className="arkaSectionCard">
        <div className="arkaSectionHeadCompact">
          <div>
            <div className="arkaSectionTitle">LËVIZJET E FUNDIT</div>
            <div className="arkaSectionSub">20 rreshtat e fundit nga company_budget_ledger</div>
          </div>
        </div>

        {state.ledger.length ? (
          <div className="arkaCashCompactList">
            {state.ledger.map((row) => (
              <div className="arkaCashCompactRow mini" key={row.id || `${row.created_at}_${row.amount}_${row.category}`}>
                <div className="arkaCashCompactSummary" style={{ cursor: "default" }}>
                  <span className="arkaCashCode">{upper(row.direction) || "—"}</span>
                  <span className="arkaCashNameWrap">
                    <span className="arkaCashName">{budgetCategoryLabel(row.category)}</span>
                    <span className="arkaCashStamp">{fmtDateTime(row.created_at)} • {sourceLabel(row)}</span>
                  </span>
                  <span className="arkaCashAmount">{money(row.amount)}</span>
                </div>
                <div className="arkaCashCompactDetails">
                  <span>{ledgerDescription(row)}</span>
                </div>
              </div>
            ))}
          </div>
        ) : (
          <div className="arkaEmpty">Nuk ka lëvizje të lexuara.</div>
        )}
        <ReadError label="Company budget ledger" error={state.errors.ledger} />
      </section>

      {actionMode ? (
        <div style={styles.modalOverlay}>
          <div style={styles.modalCard}>
            <div className="arkaSectionHeadCompact">
              <div>
                <div className="arkaSectionTitle">{actionTitle(actionMode)}</div>
                <div className="arkaSectionSub">{actionMode === "REMOVE_BUDGET" ? "Shuma që jepet zbritet nga buxheti aktual." : actionMode === "ADD_BUDGET" ? "Shuma që pranohet i shtohet buxhetit aktual." : "Vetëm për korrigjim pas numërimit të krejt cash-it."}</div>
              </div>
              <button className="arkaTopBtn" type="button" onClick={closeBudgetAction} disabled={submitting}>MBYLL</button>
            </div>

            <div style={styles.formGrid}>
              {actionMode === "ALIGN_BALANCE" ? (
                <label style={styles.fieldLabel}>
                  <span>BILANCI I PLOTË I NUMËRUAR (€)</span>
                  <input
                    style={styles.input}
                    inputMode="decimal"
                    value={form.targetBalance}
                    onChange={(e) => updateForm("targetBalance", e.target.value)}
                    placeholder="0.00"
                  />
                </label>
              ) : (
                <label style={styles.fieldLabel}>
                  <span>{actionMode === "REMOVE_BUDGET" ? "SHUMA E SHPENZIMIT (€)" : "SHUMA E HYRJES (€)"}</span>
                  <input
                    style={styles.input}
                    inputMode="decimal"
                    value={form.amount}
                    onChange={(e) => updateForm("amount", e.target.value)}
                    placeholder="0.00"
                  />
                </label>
              )}

              <label style={styles.fieldLabel}>
                <span>ARSYE</span>
                <input
                  style={styles.input}
                  value={form.reason}
                  onChange={(e) => updateForm("reason", e.target.value)}
                  placeholder={actionMode === "REMOVE_BUDGET" ? "P.sh. najllon, naftë, rrogë" : "Shkruaj arsyen"}
                />
              </label>

              <label style={styles.fieldLabel}>
                <span>SHËNIM</span>
                <textarea
                  style={{ ...styles.input, minHeight: 72, resize: "vertical" }}
                  value={form.note}
                  onChange={(e) => updateForm("note", e.target.value)}
                  placeholder="Opsionale"
                />
              </label>
            </div>

            <div style={styles.cleanBox}>
              {actionMode === "ADD_BUDGET" ? (
                <>
                  <RowLine label="Buxheti aktual" value={verifiedMoney(computed.companyCash)} />
                  <RowLine label="Shtohet" value={money(formAmount)} />
                  <RowLine label="Buxheti pas ndryshimit" value={money(previewAfter)} strong tone="ok" />
                </>
              ) : null}
              {actionMode === "REMOVE_BUDGET" ? (
                <>
                  <RowLine label="Buxheti aktual" value={verifiedMoney(computed.companyCash)} />
                  <RowLine label="Shpenzimi që zbritet" value={validAmount ? signedMoney(-formAmount) : "—"} tone="bad" />
                  <RowLine label="Buxheti pas ndryshimit" value={money(previewAfter)} strong tone={previewAfter < 0 ? "bad" : "ok"} />
                </>
              ) : null}
              {actionMode === "ALIGN_BALANCE" ? (
                <>
                  <RowLine label="Buxheti në sistem" value={verifiedMoney(computed.companyCash)} />
                  <RowLine label="Bilanci real i numëruar" value={validTarget ? money(formTargetBalance) : "—"} />
                  <RowLine label="Diferenca" value={validTarget ? signedMoney(previewDelta) : "—"} tone={previewDelta >= 0 ? "ok" : "bad"} />
                  <RowLine label="Buxheti i ri i plotë" value={validTarget ? money(previewAfter) : "—"} strong />
                </>
              ) : null}
            </div>

            {actionMode === "ALIGN_BALANCE" ? (
              <div style={styles.blockedBox}>
                Kujdes: ky veprim e zëvendëson bilancin e plotë. Për shpenzime përdor “HEK NGA BUXHETI”.
                <label style={{ display: "flex", gap: 10, alignItems: "flex-start", marginTop: 10, cursor: "pointer" }}>
                  <input type="checkbox" checked={form.alignConfirmed} disabled={!validTarget || submitting} onChange={(e) => updateForm("alignConfirmed", e.target.checked)} />
                  <span>Konfirmoj se kam numëruar krejt cash-in dhe dua bilancin e ri {validTarget ? money(formTargetBalance) : "—"}.</span>
                </label>
              </div>
            ) : null}

            {actionError ? <div style={styles.errorBox}>{actionError}</div> : null}

            <button
              className="arkaPrimaryBtn"
              type="button"
              onClick={confirmBudgetAction}
              disabled={submitting || !financeReady || !validAction || !String(form.reason || "").trim()}
              style={{ width: "100%", marginTop: 14 }}
            >
              {submitting ? "DUKE KONFIRMUAR..." : actionMode === "ADD_BUDGET" ? "KONFIRMO SHTIMIN" : actionMode === "REMOVE_BUDGET" ? `ZBRIT ${money(formAmount)} NGA BUXHETI` : "KONFIRMO BILANCIN E RI"}
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

const styles = {
  cleanBox: {
    display: "grid",
    gap: 8,
    padding: 12,
    borderRadius: 14,
    border: "1px solid rgba(255,255,255,.08)",
    background: "rgba(0,0,0,.24)",
  },
  rowLine: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
    minHeight: 32,
    borderBottom: "1px solid rgba(255,255,255,.06)",
  },
  rowLabel: {
    fontSize: 10,
    fontWeight: 900,
    letterSpacing: ".13em",
    textTransform: "uppercase",
    color: "rgba(229,231,235,.62)",
  },
  rowValue: {
    fontSize: 13,
    fontWeight: 1000,
    color: "#fff",
    whiteSpace: "nowrap",
  },
  rowValueStrong: {
    fontSize: 16,
    color: "#dcfce7",
  },
  okText: {
    color: "#86efac",
  },
  badText: {
    color: "#fca5a5",
  },
  actionBtnWrap: {
    display: "flex",
    flexWrap: "wrap",
    gap: 8,
    justifyContent: "flex-end",
  },
  modalOverlay: {
    position: "fixed",
    inset: 0,
    zIndex: 1000,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    padding: 18,
    background: "rgba(0,0,0,.72)",
    backdropFilter: "blur(8px)",
  },
  modalCard: {
    width: "min(620px, 100%)",
    maxHeight: "92vh",
    overflow: "auto",
    borderRadius: 22,
    border: "1px solid rgba(255,255,255,.14)",
    background: "#07111f",
    boxShadow: "0 24px 80px rgba(0,0,0,.55)",
    padding: 16,
  },
  formGrid: {
    display: "grid",
    gap: 12,
    margin: "14px 0",
  },
  fieldLabel: {
    display: "grid",
    gap: 6,
    color: "rgba(229,231,235,.72)",
    fontSize: 10,
    fontWeight: 1000,
    letterSpacing: ".13em",
    textTransform: "uppercase",
  },
  input: {
    width: "100%",
    borderRadius: 14,
    border: "1px solid rgba(255,255,255,.14)",
    background: "rgba(0,0,0,.28)",
    color: "#fff",
    padding: "12px 13px",
    fontSize: 15,
    fontWeight: 800,
    outline: "none",
  },
  successBox: {
    marginTop: 10,
    padding: "10px 12px",
    borderRadius: 12,
    border: "1px solid rgba(34,197,94,.28)",
    background: "rgba(34,197,94,.10)",
    color: "#bbf7d0",
    fontSize: 11,
    fontWeight: 1000,
    letterSpacing: ".1em",
    textTransform: "uppercase",
  },
  blockedBox: {
    marginTop: 12,
    padding: "12px 14px",
    borderRadius: 14,
    border: "1px solid rgba(245,158,11,.32)",
    background: "rgba(245,158,11,.12)",
    color: "#fde68a",
    fontSize: 11,
    fontWeight: 1000,
    letterSpacing: ".14em",
    textTransform: "uppercase",
  },
  errorBox: {
    marginTop: 10,
    padding: "9px 10px",
    borderRadius: 12,
    border: "1px solid rgba(245,158,11,.25)",
    background: "rgba(245,158,11,.08)",
    color: "#fde68a",
    fontSize: 10,
    fontWeight: 900,
    letterSpacing: ".08em",
    textTransform: "uppercase",
  },
};

export default KapakuPage;
