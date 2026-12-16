import { and, eq, ne } from 'drizzle-orm';
import { v4 as uuid } from 'uuid';
import { eodReports, ownerMoneyEntries, users } from '@mama-babi/db-pg';
import type { PostgresClient } from '@mama-babi/db-pg';
import { coerceReportDateRange, localCalendarDate } from '../lib/reportDateRange';
import {
  buildOwnerMoneySummary,
  currentOpenings,
  validateMoneyEntry,
  validateOpenings,
  type DayCloseReport,
  type MoneyEntryInput,
  type MoneyEntryRow,
} from '../lib/ownerMoneyLedger';

// The owner's cash-in-hand and bank ledger (portal Money tab), for local dev. In
// production the portal is served by apps/owner-portal/api/_lib/ownerMoney.ts; the
// rules live in lib/ownerMoneyLedger.ts, an identical copy of the portal's.

async function loadEntries(db: PostgresClient): Promise<MoneyEntryRow[]> {
  // The whole ledger: a balance depends on every entry since the starting balance.
  const rows = await db
    .select({ entry: ownerMoneyEntries, createdByName: users.name })
    .from(ownerMoneyEntries)
    .leftJoin(users, eq(users.id, ownerMoneyEntries.createdBy))
    .where(eq(ownerMoneyEntries.isDeleted, false));
  return rows.map(({ entry: e, createdByName }) => ({
    id: e.id,
    kind: e.kind,
    account: e.account,
    toAccount: e.toAccount,
    amount: e.amount,
    category: e.category,
    payee: e.payee,
    notes: e.notes,
    entryDate: e.entryDate,
    createdByName: createdByName ?? 'Unknown',
    createdAt: e.createdAt,
  }));
}

async function loadDayCloses(db: PostgresClient): Promise<DayCloseReport[]> {
  // One live EOD per day (createEodReport soft-deletes the one it replaces). Every
  // day, not just the period: the drawer's change is measured against the close before.
  const rows = await db
    .select({
      id: eodReports.id,
      reportDate: eodReports.reportDate,
      cashierName: eodReports.cashierName,
      createdAt: eodReports.createdAt,
      openingCash: eodReports.openingCash,
      cashCounted: eodReports.totalCashCount,
      expenses: eodReports.totalExpenses,
      cashToOwner: eodReports.cashToOwner,
      card: eodReports.cardPayments,
      online: eodReports.onlinePayments,
    })
    .from(eodReports)
    .where(eq(eodReports.isDeleted, false));
  return rows.map((r) => ({
    ...r,
    openingCash: Number(r.openingCash ?? 0),
    cashCounted: Number(r.cashCounted ?? 0),
    expenses: Number(r.expenses ?? 0),
    cashToOwner: Number(r.cashToOwner ?? 0),
    card: Number(r.card ?? 0),
    online: Number(r.online ?? 0),
  }));
}

export async function getOwnerMoney(db: PostgresClient, params: { startDate?: string; endDate?: string; today?: string }) {
  const range = coerceReportDateRange(params);
  const today = params.today && /^\d{4}-\d{2}-\d{2}$/.test(params.today) ? params.today : localCalendarDate();
  const [entries, reports] = await Promise.all([loadEntries(db), loadDayCloses(db)]);
  return { success: true as const, data: buildOwnerMoneySummary(entries, reports, range, today) };
}

export async function setOwnerMoneyOpenings(
  db: PostgresClient,
  user: { id: string },
  input: { cash?: unknown; bank?: unknown; date?: unknown },
) {
  const clean = validateOpenings(input);
  if ('error' in clean) return { success: false as const, error: clean.error };
  const now = new Date().toISOString();
  await db.transaction(async (tx) => {
    await tx
      .update(ownerMoneyEntries)
      .set({ isDeleted: true, updatedAt: now })
      .where(and(eq(ownerMoneyEntries.kind, 'opening'), eq(ownerMoneyEntries.isDeleted, false)));
    await tx.insert(ownerMoneyEntries).values(
      (['cash', 'bank'] as const).map((account) => ({
        id: uuid(),
        kind: 'opening' as const,
        account,
        amount: clean[account],
        entryDate: clean.date,
        createdBy: user.id,
        createdAt: now,
        updatedAt: now,
      })),
    );
  });
  return { success: true as const, data: { date: clean.date } };
}

export async function createOwnerMoneyEntry(db: PostgresClient, user: { id: string }, input: Partial<MoneyEntryInput>) {
  const clean = validateMoneyEntry(input, currentOpenings(await loadEntries(db)));
  if ('error' in clean) return { success: false as const, error: clean.error };
  const id = uuid();
  const now = new Date().toISOString();
  await db.insert(ownerMoneyEntries).values({ id, ...clean, createdBy: user.id, createdAt: now, updatedAt: now });
  return { success: true as const, data: { id } };
}

export async function updateOwnerMoneyEntry(db: PostgresClient, id: string, input: Partial<MoneyEntryInput>) {
  const entries = await loadEntries(db);
  const existing = entries.find((e) => e.id === id);
  if (!existing || existing.kind === 'opening') return { success: false as const, error: 'Entry not found' };
  const clean = validateMoneyEntry(
    {
      kind: input.kind ?? existing.kind,
      account: input.account ?? existing.account,
      amount: input.amount ?? existing.amount,
      category: input.category !== undefined ? input.category : existing.category,
      payee: input.payee !== undefined ? input.payee : existing.payee,
      notes: input.notes !== undefined ? input.notes : existing.notes,
      entryDate: input.entryDate ?? existing.entryDate,
    },
    currentOpenings(entries),
  );
  if ('error' in clean) return { success: false as const, error: clean.error };
  await db
    .update(ownerMoneyEntries)
    .set({ ...clean, updatedAt: new Date().toISOString() })
    .where(and(eq(ownerMoneyEntries.id, id), eq(ownerMoneyEntries.isDeleted, false)));
  return { success: true as const, data: { id } };
}

export async function deleteOwnerMoneyEntry(db: PostgresClient, id: string) {
  const rows = await db
    .update(ownerMoneyEntries)
    .set({ isDeleted: true, updatedAt: new Date().toISOString() })
    .where(and(eq(ownerMoneyEntries.id, id), ne(ownerMoneyEntries.kind, 'opening'), eq(ownerMoneyEntries.isDeleted, false)))
    .returning({ id: ownerMoneyEntries.id });
  if (!rows.length) return { success: false as const, error: 'Entry not found' };
  return { success: true as const, data: { id } };
}
