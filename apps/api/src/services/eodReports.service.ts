import { and, desc, eq, gte, lte, ne, sql } from 'drizzle-orm';
import { eodReports } from '@mama-babi/db-pg';
import type { PostgresClient } from '@mama-babi/db-pg';
import { v4 as uuid } from 'uuid';
import { listOwnerExpenses } from './expenses.service';
import { coerceReportDateRange } from '../lib/reportDateRange';
import { PORTAL_DEVICE_ID, checkDayCloseDate, dayCloseSales, dayLabel, validateDayCloseInput } from '../lib/dayCloseRules';

export interface CreateEodReportInput {
  reportDate: string;
  storeName?: string;
  cashierName?: string;
  openingCash: number;
  cardPayments: number;
  onlinePayments: number;
  totalCashCount: number;
  totalExpenses: number;
  dailySales: number;
  pdfBase64: string;
  /**
   * The day's expenses as they stood at EOD — a snapshot for the report. The rows
   * themselves are entered on the Expenses tab and already live in `expenses`, so
   * nothing is recorded from here (doing so would count every expense twice).
   */
  expenseLines?: Array<{ amount: number; description?: string }>;
  /** Cash handed to the owner at close. A cash movement — not an expense, not a sale. */
  cashToOwner?: number;
}

export async function createEodReport(
  db: PostgresClient,
  user: { id: string; name: string; role: string },
  input: CreateEodReportInput,
) {
  const now = new Date().toISOString();
  const id = uuid();
  const cashToOwner = Math.max(0, input.cashToOwner ?? 0);
  // One live report per day: submitting again (a correction, or a double click)
  // replaces the earlier one instead of listing the day twice on the portal. The old
  // row is kept, soft-deleted, so nothing is lost.
  await db.transaction(async (tx) => {
    const superseded = await tx
      .update(eodReports)
      .set({ isDeleted: true, updatedAt: now })
      .where(and(eq(eodReports.reportDate, input.reportDate), eq(eodReports.isDeleted, false)))
      .returning({ id: eodReports.id });
    if (superseded.length) {
      console.log('[eod] replaced earlier report(s) for', input.reportDate, superseded.map((r) => r.id));
    }
    await tx.insert(eodReports).values({
      id,
      reportDate: input.reportDate,
      storeName: input.storeName ?? null,
      cashierId: user.id,
      cashierName: input.cashierName ?? user.name,
      openingCash: input.openingCash,
      cardPayments: input.cardPayments,
      onlinePayments: input.onlinePayments,
      totalCashCount: input.totalCashCount,
      totalExpenses: input.totalExpenses,
      dailySales: input.dailySales,
      pdfBase64: input.pdfBase64,
      expenseLinesJson: input.expenseLines?.length ? JSON.stringify(input.expenseLines) : null,
      cashToOwner,
      createdAt: now,
      updatedAt: now,
    });
  });

  return { success: true as const, data: { id } };
}

interface EodExpenseLine {
  amount: number;
  description?: string;
}

function parseExpenseLines(json: string | null): EodExpenseLine[] {
  if (!json) return [];
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export async function listEodReports(
  db: PostgresClient,
  params?: { startDate?: string; endDate?: string; limit?: number },
) {
  const conditions = [eq(eodReports.isDeleted, false)];
  if (params?.startDate) conditions.push(gte(eodReports.reportDate, params.startDate));
  if (params?.endDate) conditions.push(lte(eodReports.reportDate, params.endDate));

  const rows = await db
    .select({
      id: eodReports.id,
      reportDate: eodReports.reportDate,
      storeName: eodReports.storeName,
      cashierName: eodReports.cashierName,
      openingCash: eodReports.openingCash,
      cardPayments: eodReports.cardPayments,
      onlinePayments: eodReports.onlinePayments,
      totalCashCount: eodReports.totalCashCount,
      totalExpenses: eodReports.totalExpenses,
      dailySales: eodReports.dailySales,
      cashToOwner: eodReports.cashToOwner,
      expenseLinesJson: eodReports.expenseLinesJson,
      createdAt: eodReports.createdAt,
      deviceId: eodReports.deviceId,
      hasPdf: sql<boolean>`${eodReports.pdfBase64} <> ''`,
    })
    .from(eodReports)
    .where(and(...conditions))
    .orderBy(desc(eodReports.createdAt))
    .limit(Math.min(params?.limit ?? 100, 500));

  return {
    success: true as const,
    data: rows.map(({ expenseLinesJson, deviceId, hasPdf, ...rest }) => ({
      ...rest,
      expenseLines: parseExpenseLines(expenseLinesJson),
      // Entered by the owner on the portal: no till PDF exists for it.
      enteredOnPortal: deviceId === PORTAL_DEVICE_ID,
      hasPdf: Boolean(hasPdf),
    })),
  };
}

export async function getEodReport(db: PostgresClient, id: string) {
  const [row] = await db.select().from(eodReports).where(eq(eodReports.id, id)).limit(1);
  if (!row || row.isDeleted) return { success: false as const, error: 'Report not found' };
  const { expenseLinesJson, ...rest } = row;
  return { success: true as const, data: { ...rest, expenseLines: parseExpenseLines(expenseLinesJson) } };
}

// ── The owner's Day Close changes (portal) ─────────────────────────────────────
// Local-dev twin of apps/owner-portal/api/_lib/dayCloseEdit.ts; the rules live in
// lib/dayCloseRules.ts, identical in both.

interface DayCloseConflict {
  id: string;
  cashierName: string | null;
  createdAt: string;
}

type EditResult<T> = { success: true; data: T } | { success: false; error: string; conflict?: DayCloseConflict };

/** The day's counted expenses, as the till's Day Close reads them. */
async function dayExpenses(db: PostgresClient, date: string) {
  const r = await listOwnerExpenses(db, { startDate: date, endDate: date, limit: 500 });
  const lines = r.data.map((e) => ({ amount: e.amount, description: e.notes ? `${e.categoryName} — ${e.notes}` : e.categoryName }));
  return { total: lines.reduce((s, l) => s + l.amount, 0), lines };
}

async function liveOn(db: PostgresClient, date: string, exceptId: string | null): Promise<DayCloseConflict | null> {
  const [r] = await db
    .select({ id: eodReports.id, cashierName: eodReports.cashierName, createdAt: eodReports.createdAt })
    .from(eodReports)
    .where(and(eq(eodReports.reportDate, date), eq(eodReports.isDeleted, false), ne(eodReports.id, exceptId ?? '')))
    .orderBy(desc(eodReports.createdAt))
    .limit(1);
  return r ?? null;
}

function conflictError(date: string, c: DayCloseConflict): EditResult<never> {
  return {
    success: false,
    error: `${dayLabel(date)} already has a Day Close${c.cashierName ? ` by ${c.cashierName}` : ''}.`,
    conflict: c,
  };
}

export async function createOwnerDayClose(
  db: PostgresClient,
  user: { id: string; name: string },
  body: Record<string, unknown>,
): Promise<EditResult<{ id: string }>> {
  const clean = validateDayCloseInput(body);
  if ('error' in clean) return { success: false, error: clean.error };
  const existing = await liveOn(db, clean.reportDate, null);
  if (existing && body.replace !== true) return conflictError(clean.reportDate, existing);

  const expenses = await dayExpenses(db, clean.reportDate);
  const id = uuid();
  const now = new Date().toISOString();
  await db.transaction(async (tx) => {
    await tx
      .update(eodReports)
      .set({ isDeleted: true, updatedAt: now })
      .where(and(eq(eodReports.reportDate, clean.reportDate), eq(eodReports.isDeleted, false)));
    await tx.insert(eodReports).values({
      id,
      reportDate: clean.reportDate,
      cashierId: user.id,
      cashierName: user.name,
      openingCash: clean.openingCash,
      cardPayments: clean.card,
      onlinePayments: clean.online,
      totalCashCount: clean.cashCounted,
      totalExpenses: expenses.total,
      dailySales: dayCloseSales({ ...clean, expenses: expenses.total }),
      cashToOwner: clean.cashToOwner,
      expenseLinesJson: expenses.lines.length ? JSON.stringify(expenses.lines) : null,
      pdfBase64: '',
      deviceId: PORTAL_DEVICE_ID,
      createdAt: now,
      updatedAt: now,
    });
  });
  return { success: true, data: { id } };
}

export async function moveDayClose(
  db: PostgresClient,
  id: string,
  body: Record<string, unknown>,
): Promise<EditResult<{ id: string; reportDate: string }>> {
  const dateError = checkDayCloseDate(body.reportDate);
  if (dateError) return { success: false, error: dateError };
  const reportDate = String(body.reportDate);
  const [r] = await db.select().from(eodReports).where(eq(eodReports.id, id)).limit(1);
  if (!r) return { success: false, error: 'Report not found' };
  const existing = await liveOn(db, reportDate, id);
  if (existing && body.replace !== true) return conflictError(reportDate, existing);

  const expenses = await dayExpenses(db, reportDate);
  const dailySales = dayCloseSales({
    openingCash: r.openingCash,
    cashCounted: r.totalCashCount,
    expenses: expenses.total,
    cashToOwner: r.cashToOwner ?? 0,
    card: r.cardPayments,
    online: r.onlinePayments,
  });
  const now = new Date().toISOString();
  await db.transaction(async (tx) => {
    await tx
      .update(eodReports)
      .set({ isDeleted: true, updatedAt: now })
      .where(and(eq(eodReports.reportDate, reportDate), eq(eodReports.isDeleted, false), ne(eodReports.id, id)));
    await tx
      .update(eodReports)
      .set({
        reportDate,
        isDeleted: false,
        totalExpenses: expenses.total,
        expenseLinesJson: expenses.lines.length ? JSON.stringify(expenses.lines) : null,
        dailySales,
        updatedAt: now,
      })
      .where(eq(eodReports.id, id));
  });
  return { success: true, data: { id, reportDate } };
}

export async function listReplacedDayCloses(db: PostgresClient, params: { startDate?: string; endDate?: string }) {
  const range = coerceReportDateRange(params);
  const rows = await db
    .select({
      id: eodReports.id,
      reportDate: eodReports.reportDate,
      cashierName: eodReports.cashierName,
      openingCash: eodReports.openingCash,
      cardPayments: eodReports.cardPayments,
      onlinePayments: eodReports.onlinePayments,
      totalCashCount: eodReports.totalCashCount,
      totalExpenses: eodReports.totalExpenses,
      dailySales: eodReports.dailySales,
      cashToOwner: eodReports.cashToOwner,
      createdAt: eodReports.createdAt,
      replacedAt: eodReports.updatedAt,
    })
    .from(eodReports)
    .where(
      and(
        eq(eodReports.isDeleted, true),
        gte(eodReports.reportDate, range.startDate),
        lte(eodReports.reportDate, range.endDate),
      ),
    )
    .orderBy(desc(eodReports.reportDate), desc(eodReports.createdAt))
    .limit(100);
  return { success: true as const, data: rows.map((r) => ({ ...r, cashToOwner: r.cashToOwner ?? 0 })) };
}
