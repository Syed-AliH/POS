import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Button } from '@mama-babi/ui';
import { getApi } from '@renderer/lib/api';
import { useToday } from '@renderer/hooks/useToday';
import { toast } from '@renderer/stores/toastStore';
import { formatTimeOnly } from '@shared/datetime';
import type { ExpenseSummary } from '@shared/types';

const api = getApi();

const DENOMINATIONS = [5000, 1000, 500, 100, 50, 20, 10];

function money(n: number): string {
  return `PKR ${n.toFixed(2)}`;
}

/**
 * Before this hour, a Day Close is for the day that just ended. The shop closes near
 * midnight; a close at 00:27 used to be filed under the new day, and that evening's
 * own close then replaced it (one report per day) — losing a whole day's figures.
 */
const LATE_CLOSE_UNTIL_HOUR = 5;

function previousDay(date: string): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

function dayLabel(date: string): string {
  return new Date(`${date}T12:00:00Z`).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
}

/** True between midnight and LATE_CLOSE_UNTIL_HOUR, re-checked each minute. */
function useAfterMidnight(): boolean {
  const check = () => new Date().getHours() < LATE_CLOSE_UNTIL_HOUR;
  const [value, setValue] = useState(check);
  useEffect(() => {
    const id = window.setInterval(() => setValue(check()), 60_000);
    return () => window.clearInterval(id);
  }, []);
  return value;
}

export function EodReportForm() {
  const [openingCash, setOpeningCash] = useState('');
  const [cardPayments, setCardPayments] = useState('');
  const [onlinePayments, setOnlinePayments] = useState('');
  const [counts, setCounts] = useState<Record<number, string>>({});
  const [cashToOwnerInput, setCashToOwnerInput] = useState('');
  const [storeName, setStoreName] = useState('Store');
  const navigate = useNavigate();
  const today = useToday();
  const afterMidnight = useAfterMidnight();
  // null = follow the clock; set once the cashier picks a day themselves.
  const [dayChoice, setDayChoice] = useState<'today' | 'yesterday' | null>(null);
  const closingDay = dayChoice ?? (afterMidnight ? 'yesterday' : 'today');
  const reportDate = closingDay === 'yesterday' ? previousDay(today) : today;

  // The day's expenses come from the Expenses tab — entered once, when they happen —
  // instead of being typed in again here. Re-read whenever this screen is shown
  // (its effects re-run on return) and when the date rolls over.
  const [expenses, setExpenses] = useState<ExpenseSummary[]>([]);
  const [expensesLoaded, setExpensesLoaded] = useState(false);
  const [expensesError, setExpensesError] = useState<string | null>(null);
  const loadExpenses = async () => {
    const result = await api.expenses.list({ startDate: reportDate, endDate: reportDate, limit: 500 });
    setExpensesLoaded(true);
    if (result.success) {
      // Same counting rule as the Expenses tab, reports and the owner portal.
      setExpenses((result.data ?? []).filter((x) => x.status !== 'rejected'));
      setExpensesError(null);
    } else {
      setExpensesError(result.error ?? 'Could not load the day’s expenses');
    }
  };
  useEffect(() => { void loadExpenses(); }, [reportDate]);

  useEffect(() => {
    api.settings.getAll().then((r) => {
      if (r.success && r.data) {
        setStoreName(r.data.store_name || 'Store');
      }
    });
  }, []);

  const num = (v: string) => {
    const n = parseFloat(v);
    return Number.isFinite(n) ? n : 0;
  };

  const denomTotals = useMemo(
    () => DENOMINATIONS.map((d) => ({ denom: d, qty: parseInt(counts[d] ?? '', 10) || 0, total: d * (parseInt(counts[d] ?? '', 10) || 0) })),
    [counts],
  );
  const totalCashCount = denomTotals.reduce((sum, r) => sum + r.total, 0);
  const totalExpenses = expenses.reduce((sum, e) => sum + e.amount, 0);
  const opening = num(openingCash);
  const card = num(cardPayments);
  const online = num(onlinePayments);
  // Optional — empty means nothing was handed over.
  const cashToOwner = Math.max(0, num(cashToOwnerInput));

  // The drawer over the day: Opening + Cash sales − Expenses − Cash to owner = Counted.
  // Cash sales is the one unknown, so it is solved from the count. Expenses and the
  // owner's cash left the drawer, which is why they come out of the drawer here — the
  // money itself was still taken in as sales. They are kept apart: the owner's cash is
  // a movement of money, not a cost, and never enters the expense total.
  const cashSales = totalCashCount - opening + totalExpenses + cashToOwner;
  const dailySales = cashSales + card + online;

  const updateCount = (denom: number, value: string) => {
    setCounts((prev) => ({ ...prev, [denom]: value.replace(/[^0-9]/g, '') }));
  };

  const expenseDescription = (x: ExpenseSummary) => (x.notes ? `${x.categoryName} — ${x.notes}` : x.categoryName);

  const [submitting, setSubmitting] = useState(false);

  const escapeHtml = (s: string) =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  const buildReportHtml = (): string => {
    const now = new Date();

    const denomRows = denomTotals
      .map(
        (r) => `<tr><td>${r.denom}</td><td class="num">${r.qty}</td><td class="num">${money(r.total)}</td></tr>`,
      )
      .join('');
    const expenseRows = expenses.length
      ? expenses
          .map((e) => `<tr><td class="num">${money(e.amount)}</td><td>${escapeHtml(expenseDescription(e))}</td></tr>`)
          .join('')
      : `<tr><td colspan="2" class="muted">No expenses recorded</td></tr>`;

    return `<!doctype html><html><head><meta charset="utf-8"><style>
      * { box-sizing: border-box; }
      body { font-family: 'Segoe UI', Arial, sans-serif; color: #0f172a; margin: 0; padding: 32px; font-size: 13px; }
      .head { text-align: center; border-bottom: 3px solid #0d9488; padding-bottom: 16px; margin-bottom: 24px; }
      .head h1 { margin: 0; font-size: 20px; letter-spacing: 0.5px; }
      .head .store { font-size: 16px; font-weight: 600; color: #0d9488; margin-top: 4px; }
      .head .meta { font-size: 11px; color: #64748b; margin-top: 4px; }
      h2 { font-size: 13px; text-transform: uppercase; letter-spacing: 0.6px; color: #0d9488; border-bottom: 1px solid #e2e8f0; padding-bottom: 4px; margin: 24px 0 10px; }
      .cards { display: flex; gap: 12px; }
      .card { flex: 1; border: 1px solid #e2e8f0; border-radius: 8px; padding: 12px; }
      .card .label { font-size: 11px; color: #64748b; }
      .card .value { font-size: 16px; font-weight: 700; margin-top: 2px; }
      table { width: 100%; border-collapse: collapse; }
      th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid #eef2f6; }
      th { font-size: 11px; text-transform: uppercase; color: #64748b; }
      td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
      tr.total td { font-weight: 700; border-top: 2px solid #cbd5e1; border-bottom: none; }
      .muted { color: #94a3b8; }
      .calc { background: #f0fdfa; border: 1px solid #99f6e4; border-radius: 8px; padding: 16px; margin-top: 8px; }
      .calc .row { display: flex; justify-content: space-between; padding: 3px 0; }
      .calc .formula { font-size: 11px; color: #64748b; margin-bottom: 8px; }
      .calc .grand { display: flex; justify-content: space-between; border-top: 2px solid #0d9488; margin-top: 8px; padding-top: 10px; font-size: 18px; font-weight: 800; color: #0f766e; }
      .foot { margin-top: 28px; text-align: center; font-size: 10px; color: #94a3b8; }
    </style></head><body>
      <div class="head">
        <h1>End of Day (EOD) Sales Report</h1>
        <div class="store">${escapeHtml(storeName)}</div>
        <div class="meta">Generated ${escapeHtml(now.toLocaleString())}</div>
      </div>

      <div class="cards">
        <div class="card"><div class="label">Opening Cash</div><div class="value">${money(opening)}</div></div>
        <div class="card"><div class="label">Card (Credit/Debit)</div><div class="value">${money(card)}</div></div>
        <div class="card"><div class="label">Online Payments</div><div class="value">${money(online)}</div></div>
      </div>

      <h2>Cash Count</h2>
      <table>
        <thead><tr><th>Denomination</th><th class="num">Quantity</th><th class="num">Total</th></tr></thead>
        <tbody>
          ${denomRows}
          <tr class="total"><td colspan="2">Total Cash Count</td><td class="num">${money(totalCashCount)}</td></tr>
        </tbody>
      </table>

      <h2>Day Expenses</h2>
      <table>
        <thead><tr><th class="num">Amount</th><th>Description</th></tr></thead>
        <tbody>
          ${expenseRows}
          <tr class="total"><td class="num">${money(totalExpenses)}</td><td>Total Expenses</td></tr>
        </tbody>
      </table>

      <h2>Cash Given to Owner</h2>
      <table>
        <tbody>
          <tr><td>Handed over at close (cash movement — not an expense)</td><td class="num">${money(cashToOwner)}</td></tr>
        </tbody>
      </table>

      <h2>Cash in the Drawer</h2>
      <div class="calc">
        <div class="formula">Opening Cash + Cash Sales − Expenses − Cash Given to Owner = Cash Counted. Cash Sales is worked out from the count.</div>
        <div class="row"><span>Opening Cash</span><span>${money(opening)}</span></div>
        <div class="row"><span>+ Cash Sales</span><span>${money(cashSales)}</span></div>
        <div class="row"><span>− Expenses paid from the drawer</span><span>− ${money(totalExpenses)}</span></div>
        <div class="row"><span>− Cash Given to Owner</span><span>− ${money(cashToOwner)}</span></div>
        <div class="grand"><span>Cash Counted at Close</span><span>${money(totalCashCount)}</span></div>
      </div>

      <h2>Daily Sales</h2>
      <div class="calc">
        <div class="row"><span>Cash Sales</span><span>${money(cashSales)}</span></div>
        <div class="row"><span>+ Card (Credit/Debit)</span><span>${money(card)}</span></div>
        <div class="row"><span>+ Online Payments</span><span>${money(online)}</span></div>
        <div class="grand"><span>Daily Sales</span><span>${money(dailySales)}</span></div>
      </div>

      <div class="foot">Generated by the POS system and submitted to the Mamababi portal for admin review.</div>
    </body></html>`;
  };

  const handleSubmit = async () => {
    if (expensesError) {
      toast.error('The day’s expenses could not be loaded — retry before submitting so the report is complete.');
      return;
    }
    setSubmitting(true);
    // The shop's own calendar day, not UTC — after midnight UTC this used to file the
    // report under the wrong date. Just after midnight it is the day that ended.
    const dateStr = reportDate;
    // A snapshot for the report; the expenses themselves already live in the
    // expenses table (entered on the Expenses tab), so nothing is recorded twice.
    const expenseLines = expenses.map((e) => ({ amount: e.amount, description: expenseDescription(e) }));
    const result = await api.eod.submitReport({
      html: buildReportHtml(),
      fileName: `EOD-Report-${dateStr}.pdf`,
      reportDate: dateStr,
      storeName,
      openingCash: opening,
      cardPayments: card,
      onlinePayments: online,
      totalCashCount,
      totalExpenses,
      dailySales,
      expenseLines,
      cashToOwner,
    });
    setSubmitting(false);

    if (!result.success || !result.data) {
      toast.error(result.error ?? 'Could not submit report');
      return;
    }
    toast.success(`EOD report for ${dayLabel(dateStr)} submitted. An admin can now view it on the Mamababi portal. Submitting again for the same day replaces it.`);
  };

  return (
    <div className="panel p-4 space-y-5">
      <div className="flex items-center justify-between">
        <h3 className="font-semibold">End of Day (EOD) Sales Report</h3>
        <span className="text-xs text-slate-400">Submitted to the Mamababi portal for admin review</span>
      </div>

      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="text-slate-500">Closing day</span>
        {(['today', 'yesterday'] as const).map((choice) => {
          const date = choice === 'today' ? today : previousDay(today);
          return (
            <button
              key={choice}
              type="button"
              onClick={() => setDayChoice(choice)}
              aria-pressed={closingDay === choice}
              className={`min-h-[40px] rounded-lg border px-3 ${
                closingDay === choice
                  ? 'border-teal-600 bg-teal-50 font-semibold text-teal-800 dark:bg-teal-950 dark:text-teal-200'
                  : 'border-slate-200 text-slate-600 dark:border-slate-700 dark:text-slate-300'
              }`}
            >
              {choice === 'today' ? 'Today' : 'Yesterday'} · {dayLabel(date)}
            </button>
          );
        })}
        {afterMidnight && closingDay === 'yesterday' && (
          <span className="text-xs text-slate-500">It’s after midnight, so this closes yesterday.</span>
        )}
      </div>

      {/* Top payment inputs */}
      <div className="grid grid-cols-3 gap-3">
        <label className="text-sm">
          <span className="text-xs text-slate-500">Opening Cash</span>
          <input type="number" value={openingCash} onChange={(e) => setOpeningCash(e.target.value)} placeholder="0" className="w-full mt-1 px-3 py-2 border rounded-lg" />
        </label>
        <label className="text-sm">
          <span className="text-xs text-slate-500">Card (Credit/Debit) — POS Machine</span>
          <input type="number" value={cardPayments} onChange={(e) => setCardPayments(e.target.value)} placeholder="0" className="w-full mt-1 px-3 py-2 border rounded-lg" />
        </label>
        <label className="text-sm">
          <span className="text-xs text-slate-500">Online (QR / bank transfer)</span>
          <input type="number" value={onlinePayments} onChange={(e) => setOnlinePayments(e.target.value)} placeholder="0" className="w-full mt-1 px-3 py-2 border rounded-lg" />
        </label>
      </div>

      {/* Cash count */}
      <div>
        <h4 className="font-medium text-sm mb-2">Cash Count</h4>
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-slate-500">
              <th className="py-1 pr-2">Denomination</th>
              <th className="py-1 px-2 w-28">Quantity</th>
              <th className="py-1 pl-2 text-right">Total</th>
            </tr>
          </thead>
          <tbody>
            {denomTotals.map((r) => (
              <tr key={r.denom} className="border-t border-slate-100 dark:border-slate-800">
                <td className="py-1 pr-2 font-medium">{r.denom}</td>
                <td className="py-1 px-2">
                  <input
                    type="number"
                    min={0}
                    value={counts[r.denom] ?? ''}
                    onChange={(e) => updateCount(r.denom, e.target.value)}
                    placeholder="0"
                    className="w-24 px-2 py-1 border rounded text-right"
                  />
                </td>
                <td className="py-1 pl-2 text-right tabular-nums">{money(r.total)}</td>
              </tr>
            ))}
            <tr className="border-t-2 border-slate-200 dark:border-slate-700 font-semibold">
              <td className="py-2 pr-2" colSpan={2}>Total Cash Count</td>
              <td className="py-2 pl-2 text-right tabular-nums">{money(totalCashCount)}</td>
            </tr>
          </tbody>
        </table>
      </div>

      {/* Day expenses — read from the Expenses tab */}
      <div>
        <div className="flex items-center justify-between mb-2">
          <h4 className="font-medium text-sm">Expenses · {dayLabel(reportDate)}</h4>
          <div className="flex gap-2">
            <Button size="sm" variant="ghost" onClick={() => void loadExpenses()}>Refresh</Button>
            <Button size="sm" variant="secondary" onClick={() => navigate('/expenses')}>Add or edit expenses</Button>
          </div>
        </div>
        {expensesError ? (
          <p className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700 dark:border-red-900 dark:bg-red-950 dark:text-red-300">
            {expensesError}
          </p>
        ) : !expensesLoaded ? (
          <p className="text-sm text-slate-400">Loading…</p>
        ) : expenses.length === 0 ? (
          <p className="text-sm text-slate-400">No expenses recorded for this day. Record them on the Expenses tab as they happen.</p>
        ) : (
          <table className="w-full text-sm">
            <tbody>
              {expenses.map((x) => (
                <tr key={x.id} className="border-t border-slate-100 dark:border-slate-800">
                  <td className="py-1 pr-2 text-xs text-slate-400 w-20">{formatTimeOnly(x.createdAt)}</td>
                  <td className="py-1 pr-2">{expenseDescription(x)}</td>
                  <td className="py-1 pl-2 text-right tabular-nums">{money(x.amount)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <div className="flex justify-between text-sm font-semibold mt-2 pt-2 border-t border-slate-200 dark:border-slate-700">
          <span>Total Expenses</span>
          <span className="tabular-nums">{money(totalExpenses)}</span>
        </div>
      </div>

      {/* Cash given to owner — optional, a cash movement rather than an expense */}
      <label className="block text-sm">
        <span className="text-xs text-slate-500">Cash given to owner (optional)</span>
        <input
          type="number"
          min={0}
          value={cashToOwnerInput}
          onChange={(e) => setCashToOwnerInput(e.target.value)}
          placeholder="0"
          className="w-full mt-1 px-3 py-2 border rounded-lg sm:w-60"
        />
        <span className="mt-1 block text-xs text-slate-400">
          Cash taken out of the drawer for the owner. It is subtracted from the drawer, not from sales — and it is not an expense. Count the drawer after handing it over.
        </span>
      </label>

      <div className="grid gap-3 md:grid-cols-2">
        {/* The drawer over the day — what came in and what went out */}
        <div className="rounded-lg bg-slate-50 dark:bg-slate-800/60 p-4 space-y-1 text-sm">
          <h4 className="font-medium mb-2">Cash in the Drawer</h4>
          <div className="flex justify-between"><span>Opening Cash</span><span className="tabular-nums">{money(opening)}</span></div>
          <div className="flex justify-between"><span>+ Cash Sales</span><span className="tabular-nums">{money(cashSales)}</span></div>
          <div className="flex justify-between"><span>− Expenses paid from the drawer</span><span className="tabular-nums">− {money(totalExpenses)}</span></div>
          <div className="flex justify-between"><span>− Cash Given to Owner</span><span className="tabular-nums">− {money(cashToOwner)}</span></div>
          <div className="flex justify-between border-t border-slate-300 dark:border-slate-600 pt-2 mt-1 font-semibold">
            <span>Cash Counted at Close</span><span className="tabular-nums">{money(totalCashCount)}</span>
          </div>
          <p className="pt-1 text-xs text-slate-400">Cash Sales is worked out from the count.</p>
        </div>

        {/* Daily sales — every way the customers paid */}
        <div className="rounded-lg bg-slate-50 dark:bg-slate-800/60 p-4 space-y-1 text-sm">
          <h4 className="font-medium mb-2">Daily Sales</h4>
          <div className="flex justify-between"><span>Cash Sales</span><span className="tabular-nums">{money(cashSales)}</span></div>
          <div className="flex justify-between"><span>+ Card (Credit/Debit)</span><span className="tabular-nums">{money(card)}</span></div>
          <div className="flex justify-between"><span>+ Online Payments</span><span className="tabular-nums">{money(online)}</span></div>
          <div className="flex justify-between border-t border-slate-300 dark:border-slate-600 pt-2 mt-1 text-lg font-bold text-primary-700 dark:text-primary-400">
            <span>Daily Sales</span><span className="tabular-nums">{money(dailySales)}</span>
          </div>
        </div>
      </div>

      <div className="flex items-center justify-between">
        <p className="text-xs text-slate-400">
          A PDF is generated and uploaded — visible to admins on the Mamababi portal.
        </p>
        <Button onClick={handleSubmit} disabled={submitting}>
          {submitting ? 'Submitting…' : 'Submit EOD Report'}
        </Button>
      </div>
    </div>
  );
}
