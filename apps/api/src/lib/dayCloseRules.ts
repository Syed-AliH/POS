// KEEP IN SYNC: an identical copy lives at apps/api/src/lib/dayCloseRules.ts (the
// Fastify API serves the portal in local dev). Pure — no imports, no I/O — like
// ownerMoneyLedger.ts, and duplicated for the same reason: the portal builds alone.

/**
 * Rules for the owner's Day Close changes on the portal: entering a close the cashier
 * missed, and moving a close to the day it belongs to (a close done after midnight is
 * filed under the new day by older tills).
 */

/** device_id of a Day Close entered on the portal rather than submitted by a till. */
export const PORTAL_DEVICE_ID = 'owner-portal';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The till's own formula. Cash sales are solved from the count — opening + cash
 * sales − expenses − cash to owner = counted — and card and online are added on top.
 */
export function dayCloseSales(f: {
  openingCash: number;
  cashCounted: number;
  expenses: number;
  cashToOwner: number;
  card: number;
  online: number;
}): number {
  return f.cashCounted - f.openingCash + f.expenses + f.cashToOwner + f.card + f.online;
}

/**
 * A Day Close date: a real calendar day, not after the owner's today (one day of slack
 * for the server's UTC clock, as the Money tab allows), and not years back.
 */
export function checkDayCloseDate(date: unknown, now = new Date()): string | null {
  const d = String(date ?? '');
  if (!DATE_RE.test(d) || Number.isNaN(Date.parse(`${d}T12:00:00Z`))) return 'Choose a valid date';
  const days = (Date.parse(`${d}T12:00:00Z`) - now.getTime()) / 86_400_000;
  if (days > 1) return 'A Day Close can’t be for a day that hasn’t happened yet';
  if (days < -400) return 'That date is too far back';
  return null;
}

export interface DayCloseInput {
  reportDate: string;
  openingCash: number;
  cashCounted: number;
  card: number;
  online: number;
  cashToOwner: number;
}

function amount(value: unknown, label: string): number | { error: string } {
  if (value === '' || value == null) return 0;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return { error: `${label} can’t be negative` };
  if (n > 100_000_000) return { error: `${label} looks too large` };
  return Math.round(n * 100) / 100;
}

export function validateDayCloseInput(
  input: Partial<Record<keyof DayCloseInput, unknown>>,
  now = new Date(),
): DayCloseInput | { error: string } {
  const dateError = checkDayCloseDate(input.reportDate, now);
  if (dateError) return { error: dateError };
  const fields: Array<[keyof Omit<DayCloseInput, 'reportDate'>, string]> = [
    ['openingCash', 'Opening cash'],
    ['cashCounted', 'Cash counted'],
    ['card', 'Card'],
    ['online', 'Online'],
    ['cashToOwner', 'Cash to owner'],
  ];
  const out = { reportDate: String(input.reportDate) } as DayCloseInput;
  for (const [key, label] of fields) {
    const v = amount(input[key], label);
    if (typeof v !== 'number') return v;
    out[key] = v;
  }
  return out;
}

/** "Fri, Dec 12" in error messages, whatever the server's locale. */
export function dayLabel(date: string): string {
  return new Date(`${date}T12:00:00Z`).toLocaleDateString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });
}
