import { and, eq, inArray } from 'drizzle-orm';
import { v4 as uuid } from 'uuid';
import { basketItems, baskets, products } from '@mama-babi/db-schema';
import type { ApiResult, Basket, BasketInput } from '@shared/types';
import { getDb } from '../db';
import { requireSession } from '../session';
import { logAudit } from '../services/audit';

// Offline-mode copy of apps/api/src/services/baskets.service.ts — in cloud mode
// withCloud forwards these channels there and this never runs. Keep the rules (what a
// valid basket is, how it's priced, the BK barcode) in step with it.

type BasketRow = typeof baskets.$inferSelect;

/** A product's selling price now — the same rule the cart uses when it's scanned. */
function sellingPrice(p: { salePrice: number | null; retailPrice: number }): number {
  return p.salePrice ?? p.retailPrice;
}

function toBasket(row: BasketRow): Basket {
  const db = getDb();
  const lines = db
    .select()
    .from(basketItems)
    .where(and(eq(basketItems.basketId, row.id), eq(basketItems.isDeleted, false)))
    .all();
  const productRows = lines.length
    ? db.select().from(products).where(inArray(products.id, lines.map((l) => l.productId))).all()
    : [];
  const byId = new Map(productRows.map((p) => [p.id, p]));
  const items = lines.map((l) => {
    const p = byId.get(l.productId);
    const live = p != null && !p.isDeleted;
    return {
      productId: l.productId,
      productName: p?.name ?? 'Deleted product',
      sku: p?.sku ?? '',
      barcode: p?.barcode ?? null,
      quantity: l.quantity,
      unitPrice: live ? sellingPrice(p) : 0,
      available: live,
    };
  });
  // Deleted products can't be sold, so they don't count toward the price either.
  const itemsTotal = items.reduce((s, i) => s + (i.available ? i.unitPrice * i.quantity : 0), 0);
  return {
    id: row.id,
    name: row.name,
    barcode: row.barcode,
    packingCharge: row.packingCharge,
    status: row.status === 'draft' ? 'draft' : 'ready',
    items,
    itemsTotal,
    total: itemsTotal + row.packingCharge,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/**
 * "BK" + 9 digits. The letters keep it apart from every numeric product barcode. The
 * digit count matters: the label printer picks a format from the digits alone
 * (resolveBarcodePrintFormat), and 7, 8, 11, 12 or 13 digits can come out as an
 * EAN/UPC code that silently drops the "BK" — 9 always prints as CODE128, letters kept.
 */
function newBasketBarcode(): string {
  const db = getDb();
  for (let i = 0; i < 20; i++) {
    const code = `BK${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`;
    const taken =
      db.select({ id: baskets.id }).from(baskets).where(eq(baskets.barcode, code)).get() ??
      db.select({ id: products.id }).from(products).where(eq(products.barcode, code)).get();
    if (!taken) return code;
  }
  throw new Error('Could not create a basket code — try again');
}

/**
 * Checks and tidies a basket before it's saved. Same rules as validateBasketInput in
 * apps/api. A draft only needs well-formed lines; a finished basket also needs a name,
 * at least one item, and a name no other finished basket uses.
 */
function validate(input: BasketInput, exceptId?: string): { name: string; packingCharge: number; items: Array<{ productId: string; quantity: number }> } | { error: string } {
  const draft = input?.draft === true;
  const name = String(input?.name ?? '').trim().slice(0, 60);
  if (!name && !draft) return { error: 'Give the basket a name' };
  const packingCharge = Number(input?.packingCharge ?? 0);
  if (!Number.isFinite(packingCharge) || packingCharge < 0) return { error: 'Basket price can’t be negative' };

  // The same product scanned twice is one line with a bigger quantity.
  const merged = new Map<string, number>();
  for (const item of input?.items ?? []) {
    const qty = Number(item.quantity);
    if (!item.productId || !Number.isInteger(qty) || qty < 1) return { error: 'Every item needs a quantity of 1 or more' };
    merged.set(item.productId, (merged.get(item.productId) ?? 0) + qty);
  }
  if (!merged.size && !draft) return { error: 'Scan at least one item into the basket' };

  const db = getDb();
  const found = !merged.size ? [] : db
    .select({ id: products.id })
    .from(products)
    .where(and(inArray(products.id, [...merged.keys()]), eq(products.isDeleted, false)))
    .all();
  if (found.length !== merged.size) return { error: 'An item in the basket no longer exists — remove it and try again' };

  // Only finished baskets must have distinct names: two half-built drafts may share one.
  const clash = draft ? undefined : db
    .select({ id: baskets.id, name: baskets.name, status: baskets.status })
    .from(baskets)
    .where(eq(baskets.isDeleted, false))
    .all()
    .find((b) => b.id !== exceptId && b.status !== 'draft' && b.name.trim().toLowerCase() === name.toLowerCase());
  if (clash) return { error: `A basket called “${clash.name}” already exists` };

  return { name, packingCharge, items: [...merged].map(([productId, quantity]) => ({ productId, quantity })) };
}

export function handleBasketList(): ApiResult<Basket[]> {
  try {
    requireSession();
    const rows = getDb().select().from(baskets).where(eq(baskets.isDeleted, false)).all();
    return { success: true, data: rows.sort((a, b) => a.name.localeCompare(b.name)).map(toBasket) };
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : 'Could not load baskets' };
  }
}

export function handleBasketGet(id: string): ApiResult<Basket> {
  try {
    requireSession();
    const row = getDb().select().from(baskets).where(and(eq(baskets.id, id), eq(baskets.isDeleted, false))).get();
    if (!row) return { success: false, error: 'Basket not found' };
    return { success: true, data: toBasket(row) };
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : 'Could not load basket' };
  }
}

/** The scan path: a basket label's code. Case-insensitive, as scanners differ. */
export function handleBasketLookup(code: string): ApiResult<Basket | null> {
  try {
    requireSession();
    const wanted = String(code ?? '').trim().toUpperCase();
    const row = getDb().select().from(baskets).where(and(eq(baskets.barcode, wanted), eq(baskets.isDeleted, false))).get();
    return { success: true, data: row ? toBasket(row) : null };
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : 'Lookup failed' };
  }
}

function writeItems(basketId: string, items: Array<{ productId: string; quantity: number }>, now: string) {
  const db = getDb();
  db.delete(basketItems).where(eq(basketItems.basketId, basketId)).run();
  for (const item of items) {
    db.insert(basketItems).values({ id: uuid(), basketId, productId: item.productId, quantity: item.quantity, createdAt: now, updatedAt: now }).run();
  }
}

export function handleBasketCreate(input: BasketInput): ApiResult<Basket> {
  try {
    const session = requireSession();
    const clean = validate(input);
    if ('error' in clean) return { success: false, error: clean.error };
    const db = getDb();
    const id = uuid();
    const now = new Date().toISOString();
    const barcode = newBasketBarcode();
    db.transaction(() => {
      db.insert(baskets).values({ id, name: clean.name, barcode, packingCharge: clean.packingCharge, status: input.draft ? 'draft' : 'ready', createdBy: session.id, createdAt: now, updatedAt: now }).run();
      writeItems(id, clean.items, now);
    });
    logAudit('baskets', 'create', id, undefined, { name: clean.name, items: clean.items.length, draft: !!input.draft });
    return handleBasketGet(id);
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : 'Could not save basket' };
  }
}

/** Keeps the basket's barcode, so labels already stuck on baskets keep working. */
export function handleBasketUpdate(id: string, input: BasketInput): ApiResult<Basket> {
  try {
    requireSession();
    const db = getDb();
    const row = db.select().from(baskets).where(and(eq(baskets.id, id), eq(baskets.isDeleted, false))).get();
    if (!row) return { success: false, error: 'Basket not found' };
    if (input?.draft && row.status !== 'draft') {
      return { success: false, error: 'A finished basket can’t go back to draft — its labels may already be on baskets' };
    }
    const clean = validate(input, id);
    if ('error' in clean) return { success: false, error: clean.error };
    const now = new Date().toISOString();
    db.transaction(() => {
      db.update(baskets).set({ name: clean.name, packingCharge: clean.packingCharge, status: input?.draft ? 'draft' : 'ready', updatedAt: now }).where(eq(baskets.id, id)).run();
      writeItems(id, clean.items, now);
    });
    logAudit('baskets', 'update', id, undefined, { name: clean.name, items: clean.items.length });
    return handleBasketGet(id);
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : 'Could not save basket' };
  }
}

export function handleBasketDelete(id: string): ApiResult<{ id: string }> {
  try {
    requireSession();
    const now = new Date().toISOString();
    const db = getDb();
    const row = db.select().from(baskets).where(and(eq(baskets.id, id), eq(baskets.isDeleted, false))).get();
    if (!row) return { success: false, error: 'Basket not found' };
    db.update(baskets).set({ isDeleted: true, updatedAt: now }).where(eq(baskets.id, id)).run();
    logAudit('baskets', 'delete', id, undefined, { name: row.name });
    return { success: true, data: { id } };
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : 'Could not delete basket' };
  }
}
