// KEEP IN SYNC: an identical copy lives at apps/api/src/lib/ownerMoneyLedger.ts (the
// Fastify API serves the portal in local dev). The portal builds standalone on Vercel
// and can't import from the monorepo, so the file is duplicated rather than shared.
// It is pure — no imports, no I/O — so the two backends differ only in their queries.

/**
 * The owner's money: a starting balance per account, then every movement since.
 * Balances are always recomputed from the rows (never stored), so editing or deleting
 * an old entry — or a corrected Day Close — fixes every figure after it.
 */

export type MoneyAccount = 'cash' | 'bank';
export type MoneyEntryKind = 'opening' | 'in' | 'out' | 'transfer';

export const MONEY_ACCOUNTS: readonly MoneyAccount[] = ['cash', 'bank'];

export interface MoneyEntryRow {
  id: string;
  kind: MoneyEntryKind;
  account: MoneyAccount;
  toAccount: MoneyAccount | null;
  amount: number;
  category: string | null;
  payee: string | null;
  notes: string | null;
  entryDate: string;
  createdByName: string;
  createdAt: string;
}

/** One live Day Close (eod_reports row) — the figures the Money tab uses. */
export interface DayCloseReport {
  id: string;
  reportDate: string;
  cashierName: string | null;
  createdAt: string;
  openingCash: number;
  /** Cash counted in the drawer at close, after the owner's handover was taken out. */
  cashCounted: number;
  expenses: number;
  /** Cash handed to the owner at close: comes into cash in hand. */
  cashToOwner: number;
  /** Card and online takings: paid into the shop's bank, so they come into bank. */
  card: number;
  online: number;
}

/** Where a Day Close movement's money came from. */
export type DayCloseChannel = 'cash' | 'card' | 'online';

/** The drawer at one Day Close, with what changed since the one before. */
export interface DrawerDay {
  reportId: string;
  date: string;
  cashierName: string | null;
  openingCash: number;
  /** Worked out from the count, exactly as the till's Day Close does. */
  cashSales: number;
  expenses: number;
  cashToOwner: number;
  card: number;
  online: number;
  cashCounted: number;
  /** cashCounted minus the previous close's count; null for the first close on record. */
  change: number | null;
  /**
   * Opening cash minus the previous close's count. Should be 0: anything else means
   * money was added to or taken from the drawer between closes without a record.
   */
  openingGap: number | null;
}

export interface MoneyMovement {
  id: string;
  /** 'dayclose' rows come from the till's Day Close and can't be edited here. */
  source: 'entry' | 'dayclose';
  /** For a 'dayclose' row: handover cash, card takings or online takings. */
  channel: DayCloseChannel | null;
  kind: 'in' | 'out' | 'transfer';
  account: MoneyAccount;
  toAccount: MoneyAccount | null;
  amount: number;
  category: string | null;
  payee: string | null;
  notes: string | null;
  date: string;
  createdByName: string | null;
  createdAt: string;
  /**
   * False when it is dated before the account's starting balance — it is already
   * inside that balance, so it is listed but not added again.
   */
  counted: boolean;
}

export interface OwnerMoneySummary {
  /** null until the owner has entered a starting balance for that account. */
  openings: Record<MoneyAccount, { id: string; amount: number; date: string } | null>;
  /** Balance now (every counted movement up to today), per account. */
  balances: Record<MoneyAccount, number | null>;
  period: {
    startDate: string;
    endDate: string;
    /** What Day Close brought in over the period: handover cash, card and online. */
    dayClose: Record<DayCloseChannel, number>;
    /** Other money in (anything recorded as 'in'), per account. */
    otherIn: Record<MoneyAccount, number>;
    /** Purchases and payments, per account. */
    out: Record<MoneyAccount, number>;
    /** Where the money went: 'out' grouped by category, largest first. */
    byCategory: Array<{ category: string; cash: number; bank: number; total: number }>;
    /** Who was paid most: 'out' grouped by payee (named payees only), largest first. */
    byPayee: Array<{ payee: string; total: number; count: number }>;
  };
  /** Movements dated inside the period, newest first. */
  movements: MoneyMovement[];
  /** Categories already used for purchases, most used first — for the form's chips. */
  categories: string[];
  drawer: {
    /** The newest Day Close on record (whatever the period): the drawer right now. */
    latest: DrawerDay | null;
    /** Day Closes dated inside the period, newest first. */
    days: DrawerDay[];
  };
}

export const UNCATEGORISED = 'Other';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function emptyByAccount(): Record<MoneyAccount, number> {
  return { cash: 0, bank: 0 };
}

/** The live starting balance per account — the newest, should there ever be two. */
export function currentOpenings(entries: MoneyEntryRow[]): OwnerMoneySummary['openings'] {
  const openings: OwnerMoneySummary['openings'] = { cash: null, bank: null };
  const newest: Record<MoneyAccount, string> = { cash: '', bank: '' };
  for (const e of entries) {
    if (e.kind !== 'opening' || e.createdAt <= newest[e.account]) continue;
    newest[e.account] = e.createdAt;
    openings[e.account] = { id: e.id, amount: e.amount, date: e.entryDate };
  }
  return openings;
}

/** Signed effect of one movement on one account (0 if it doesn't touch it). */
function effectOn(m: Pick<MoneyMovement, 'kind' | 'account' | 'toAccount' | 'amount'>, account: MoneyAccount): number {
  if (m.kind === 'in') return m.account === account ? m.amount : 0;
  if (m.kind === 'out') return m.account === account ? -m.amount : 0;
  // transfer
  if (m.account === account) return -m.amount;
  if (m.toAccount === account) return m.amount;
  return 0;
}

/**
 * A movement counts once every account it touches has a starting balance dated on or
 * before it. Anything earlier is already part of that starting figure.
 */
function isCounted(m: Pick<MoneyMovement, 'account' | 'toAccount' | 'date'>, openings: OwnerMoneySummary['openings']): boolean {
  const touched = m.toAccount ? [m.account, m.toAccount] : [m.account];
  return touched.every((a) => {
    const o = openings[a];
    return o != null && m.date >= o.date;
  });
}

const CHANNEL_CATEGORY: Record<DayCloseChannel, string> = {
  cash: 'Day Close',
  card: 'Card sales',
  online: 'Online sales',
};

/** Every Day Close in date order, each compared with the close before it. */
export function buildDrawerDays(reports: DayCloseReport[]): DrawerDay[] {
  const ordered = [...reports].sort((a, b) => a.reportDate.localeCompare(b.reportDate) || a.createdAt.localeCompare(b.createdAt));
  let previous: number | null = null;
  return ordered.map((r) => {
    const day: DrawerDay = {
      reportId: r.id,
      date: r.reportDate,
      cashierName: r.cashierName,
      openingCash: r.openingCash,
      cashSales: r.cashCounted - r.openingCash + r.expenses + r.cashToOwner,
      expenses: r.expenses,
      cashToOwner: r.cashToOwner,
      card: r.card,
      online: r.online,
      cashCounted: r.cashCounted,
      change: previous == null ? null : r.cashCounted - previous,
      openingGap: previous == null ? null : r.openingCash - previous,
    };
    previous = r.cashCounted;
    return day;
  });
}

export function buildOwnerMoneySummary(
  entries: MoneyEntryRow[],
  reports: DayCloseReport[],
  range: { startDate: string; endDate: string },
  today: string,
): OwnerMoneySummary {
  const openings = currentOpenings(entries);
  // Up to today, like the balances: the drawer "now" is the newest close that happened.
  const drawerDays = buildDrawerDays(reports.filter((r) => r.reportDate <= today));

  const all: MoneyMovement[] = [];
  for (const e of entries) {
    if (e.kind === 'opening') continue;
    all.push({
      id: e.id,
      source: 'entry',
      channel: null,
      kind: e.kind,
      account: e.account,
      toAccount: e.kind === 'transfer' ? e.toAccount : null,
      amount: e.amount,
      category: e.category,
      payee: e.payee,
      notes: e.notes,
      date: e.entryDate,
      createdByName: e.createdByName,
      createdAt: e.createdAt,
      counted: false,
    });
  }
  for (const r of reports) {
    // The handover reaches the owner's cash in hand; card and online takings are
    // settled into the bank. Cash left in the drawer is the shop's float, not yet the
    // owner's, so it is shown separately (drawer) and never added to either balance.
    const parts: Array<[DayCloseChannel, MoneyAccount, number]> = [
      ['cash', 'cash', r.cashToOwner],
      ['card', 'bank', r.card],
      ['online', 'bank', r.online],
    ];
    for (const [channel, account, amount] of parts) {
      if (!(amount > 0)) continue;
      all.push({
        id: `dayclose:${r.id}:${channel}`,
        source: 'dayclose',
        channel,
        kind: 'in',
        account,
        toAccount: null,
        amount,
        category: CHANNEL_CATEGORY[channel],
        payee: null,
        notes: null,
        date: r.reportDate,
        createdByName: r.cashierName,
        createdAt: `${r.reportDate}T23:59:59.999Z`,
        counted: false,
      });
    }
  }
  for (const m of all) m.counted = isCounted(m, openings);

  const balances: OwnerMoneySummary['balances'] = { cash: null, bank: null };
  for (const account of MONEY_ACCOUNTS) {
    const o = openings[account];
    if (!o) continue;
    let balance = o.amount;
    // Up to today only: a mistyped future date shouldn't move today's balance.
    for (const m of all) if (m.counted && m.date <= today) balance += effectOn(m, account);
    balances[account] = balance;
  }

  // Newest first, so a payee typed two ways is shown with its latest spelling.
  const inPeriod = all
    .filter((m) => m.date >= range.startDate && m.date <= range.endDate)
    .sort((a, b) => b.date.localeCompare(a.date) || b.createdAt.localeCompare(a.createdAt));
  const dayClose: Record<DayCloseChannel, number> = { cash: 0, card: 0, online: 0 };
  for (const m of inPeriod) if (m.counted && m.channel) dayClose[m.channel] += m.amount;
  const otherIn = emptyByAccount();
  const out = emptyByAccount();
  const categoryMap = new Map<string, { cash: number; bank: number }>();
  const payeeMap = new Map<string, { label: string; total: number; count: number }>();
  for (const m of inPeriod) {
    if (!m.counted) continue;
    if (m.kind === 'in' && m.source === 'entry') otherIn[m.account] += m.amount;
    if (m.kind !== 'out') continue;
    out[m.account] += m.amount;
    const category = m.category?.trim() || UNCATEGORISED;
    const c = categoryMap.get(category) ?? { cash: 0, bank: 0 };
    c[m.account] += m.amount;
    categoryMap.set(category, c);
    const payee = m.payee?.trim();
    if (payee) {
      // "Ali Traders" and "ali traders " are the same supplier.
      const key = payee.toLowerCase();
      const p = payeeMap.get(key) ?? { label: payee, total: 0, count: 0 };
      p.total += m.amount;
      p.count += 1;
      payeeMap.set(key, p);
    }
  }

  const usage = new Map<string, number>();
  for (const e of entries) {
    if (e.kind !== 'out' || !e.category?.trim()) continue;
    usage.set(e.category.trim(), (usage.get(e.category.trim()) ?? 0) + 1);
  }

  return {
    openings,
    balances,
    period: {
      startDate: range.startDate,
      endDate: range.endDate,
      dayClose,
      otherIn,
      out,
      byCategory: [...categoryMap.entries()]
        .map(([category, v]) => ({ category, cash: v.cash, bank: v.bank, total: v.cash + v.bank }))
        .sort((a, b) => b.total - a.total || a.category.localeCompare(b.category)),
      byPayee: [...payeeMap.values()]
        .map((p) => ({ payee: p.label, total: p.total, count: p.count }))
        .sort((a, b) => b.total - a.total)
        .slice(0, 10),
    },
    movements: inPeriod,
    categories: [...usage.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([c]) => c),
    drawer: {
      latest: drawerDays.at(-1) ?? null,
      days: drawerDays.filter((d) => d.date >= range.startDate && d.date <= range.endDate).reverse(),
    },
  };
}

// ── Validation (shared by create and update) ───────────────────────────────────

export interface MoneyEntryInput {
  kind: 'in' | 'out' | 'transfer';
  account: MoneyAccount;
  amount: number;
  category?: string | null;
  payee?: string | null;
  notes?: string | null;
  entryDate: string;
}

export interface CleanMoneyEntry {
  kind: 'in' | 'out' | 'transfer';
  account: MoneyAccount;
  toAccount: MoneyAccount | null;
  amount: number;
  category: string | null;
  payee: string | null;
  notes: string | null;
  entryDate: string;
}

function clip(value: string | null | undefined, max: number): string | null {
  const v = value?.trim();
  return v ? v.slice(0, max) : null;
}

/**
 * The server's "today" is UTC; the shop is ahead of UTC, so the owner's today can be
 * the server's tomorrow. One day of slack, as expenseTimestamp allows.
 */
function checkDate(date: string, now: Date): string | null {
  if (!DATE_RE.test(date) || Number.isNaN(Date.parse(`${date}T12:00:00Z`))) return 'Invalid date';
  const days = (Date.parse(`${date}T12:00:00Z`) - now.getTime()) / 86_400_000;
  if (days > 1) return 'The date can’t be in the future';
  if (days < -3660) return 'That date is too far back';
  return null;
}

export function validateMoneyEntry(
  input: Partial<MoneyEntryInput>,
  openings: OwnerMoneySummary['openings'],
  now = new Date(),
): CleanMoneyEntry | { error: string } {
  const kind = input.kind;
  if (kind !== 'in' && kind !== 'out' && kind !== 'transfer') return { error: 'Choose money in, money out or a transfer' };
  const account = input.account;
  if (account !== 'cash' && account !== 'bank') return { error: 'Choose cash or bank' };
  const amount = Number(input.amount);
  if (!Number.isFinite(amount) || amount <= 0) return { error: 'Amount must be greater than 0' };
  const entryDate = String(input.entryDate ?? '');
  const dateError = checkDate(entryDate, now);
  if (dateError) return { error: dateError };

  const toAccount: MoneyAccount | null = kind === 'transfer' ? (account === 'cash' ? 'bank' : 'cash') : null;
  for (const a of toAccount ? [account, toAccount] : [account]) {
    const o = openings[a];
    if (!o) return { error: 'Enter your starting cash and bank balances first' };
    if (entryDate < o.date) {
      return { error: `That’s before your starting ${a === 'cash' ? 'cash' : 'bank'} balance (${o.date}) — it’s already included in it` };
    }
  }

  return {
    kind,
    account,
    toAccount,
    amount,
    // A purchase always gets a category so "where did the money go" adds up to 100%.
    category: kind === 'transfer' ? null : clip(input.category, 60) ?? (kind === 'out' ? UNCATEGORISED : null),
    payee: kind === 'out' ? clip(input.payee, 80) : null,
    notes: clip(input.notes, 200),
    entryDate,
  };
}

export function validateOpenings(
  input: { cash?: unknown; bank?: unknown; date?: unknown },
  now = new Date(),
): { cash: number; bank: number; date: string } | { error: string } {
  const cash = Number(input.cash);
  const bank = Number(input.bank);
  if (!Number.isFinite(cash) || cash < 0) return { error: 'Enter the cash in hand (0 if none)' };
  if (!Number.isFinite(bank) || bank < 0) return { error: 'Enter the bank balance (0 if none)' };
  const date = String(input.date ?? '');
  const dateError = checkDate(date, now);
  if (dateError) return { error: dateError };
  return { cash, bank, date };
}
