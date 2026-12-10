import { and, eq, inArray } from 'drizzle-orm';
import { v4 as uuid } from 'uuid';
import { basketItems, baskets, products } from '@mama-babi/db-pg';
import type { PostgresClient } from '@mama-babi/db-pg';

// Basket designs for the till in cloud mode. The offline twin is
// apps/desktop/src/main/ipc/baskets.ts — keep the rules (validation, pricing, the BK
// barcode) the same in both.

export interface BasketInput {
  name: string;
  packingCharge: number;
  items: Array<{ productId: string; quantity: number }>;
  /** Save unfinished — see the desktop BasketInput. */
  draft?: boolean;
}

type BasketRow = typeof baskets.$inferSelect;

function sellingPrice(p: { salePrice: number | null; retailPrice: number }): number {
  return p.salePrice ?? p.retailPrice;
}

/** Prices every line at today's prices; one query for lines, one for products. */
async function toBaskets(db: PostgresClient, rows: BasketRow[]) {
  if (!rows.length) return [];
  const lines = await db
    .select()
    .from(basketItems)
    .where(and(inArray(basketItems.basketId, rows.map((r) => r.id)), eq(basketItems.isDeleted, false)));
  const productRows = lines.length
    ? await db.select().from(products).where(inArray(products.id, [...new Set(lines.map((l) => l.productId))]))
    : [];
  const byId = new Map(productRows.map((p) => [p.id, p]));
  return rows.map((row) => {
    const items = lines
      .filter((l) => l.basketId === row.id)
      .map((l) => {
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
    const itemsTotal = items.reduce((s, i) => s + (i.available ? i.unitPrice * i.quantity : 0), 0);
    return {
      id: row.id,
      name: row.name,
      barcode: row.barcode,
      packingCharge: row.packingCharge,
      status: row.status === 'draft' ? ('draft' as const) : ('ready' as const),
      items,
      itemsTotal,
      total: itemsTotal + row.packingCharge,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  });
}

/** "BK" + 9 digits — 9 so the label printer keeps it CODE128 with the letters (see the desktop twin). */
async function newBasketBarcode(db: PostgresClient): Promise<string> {
  for (let i = 0; i < 20; i++) {
    const code = `BK${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`;
    const [b] = await db.select({ id: baskets.id }).from(baskets).where(eq(baskets.barcode, code)).limit(1);
    const [p] = await db.select({ id: products.id }).from(products).where(eq(products.barcode, code)).limit(1);
    if (!b && !p) return code;
  }
  throw new Error('Could not create a basket code — try again');
}

/** A draft only needs well-formed lines; a finished basket also needs a name, items and a unique name. */
export async function validateBasketInput(db: PostgresClient, input: BasketInput, exceptId?: string) {
  const draft = input?.draft === true;
  const name = String(input?.name ?? '').trim().slice(0, 60);
  if (!name && !draft) return { error: 'Give the basket a name' } as const;
  const packingCharge = Number(input?.packingCharge ?? 0);
  if (!Number.isFinite(packingCharge) || packingCharge < 0) return { error: 'Basket price can’t be negative' } as const;

  const merged = new Map<string, number>();
  for (const item of input?.items ?? []) {
    const qty = Number(item.quantity);
    if (!item.productId || !Number.isInteger(qty) || qty < 1) return { error: 'Every item needs a quantity of 1 or more' } as const;
    merged.set(item.productId, (merged.get(item.productId) ?? 0) + qty);
  }
  if (!merged.size && !draft) return { error: 'Scan at least one item into the basket' } as const;

  const found = !merged.size ? [] : await db
    .select({ id: products.id })
    .from(products)
    .where(and(inArray(products.id, [...merged.keys()]), eq(products.isDeleted, false)));
  if (found.length !== merged.size) return { error: 'An item in the basket no longer exists — remove it and try again' } as const;

  const live = draft ? [] : await db.select({ id: baskets.id, name: baskets.name, status: baskets.status }).from(baskets).where(eq(baskets.isDeleted, false));
  const clash = live.find((b) => b.id !== exceptId && b.status !== 'draft' && b.name.trim().toLowerCase() === name.toLowerCase());
  if (clash) return { error: `A basket called “${clash.name}” already exists` } as const;

  return { name, packingCharge, items: [...merged].map(([productId, quantity]) => ({ productId, quantity })) };
}

export async function listBaskets(db: PostgresClient) {
  const rows = await db.select().from(baskets).where(eq(baskets.isDeleted, false));
  rows.sort((a, b) => a.name.localeCompare(b.name));
  return { success: true as const, data: await toBaskets(db, rows) };
}

export async function getBasket(db: PostgresClient, id: string) {
  const [row] = await db.select().from(baskets).where(and(eq(baskets.id, id), eq(baskets.isDeleted, false))).limit(1);
  if (!row) return { success: false as const, error: 'Basket not found' };
  const [basket] = await toBaskets(db, [row]);
  return { success: true as const, data: basket! };
}

export async function lookupBasket(db: PostgresClient, code: string) {
  const wanted = String(code ?? '').trim().toUpperCase();
  const [row] = await db.select().from(baskets).where(and(eq(baskets.barcode, wanted), eq(baskets.isDeleted, false))).limit(1);
  if (!row) return { success: true as const, data: null };
  const [basket] = await toBaskets(db, [row]);
  return { success: true as const, data: basket! };
}

async function replaceItems(tx: Parameters<Parameters<PostgresClient['transaction']>[0]>[0], basketId: string, items: Array<{ productId: string; quantity: number }>, now: string) {
  await tx.delete(basketItems).where(eq(basketItems.basketId, basketId));
  if (!items.length) return; // an empty draft
  await tx.insert(basketItems).values(items.map((i) => ({ id: uuid(), basketId, productId: i.productId, quantity: i.quantity, createdAt: now, updatedAt: now })));
}

export async function createBasket(db: PostgresClient, userId: string, input: BasketInput) {
  const clean = await validateBasketInput(db, input);
  if ('error' in clean) return { success: false as const, error: clean.error! };
  const id = uuid();
  const now = new Date().toISOString();
  const barcode = await newBasketBarcode(db);
  await db.transaction(async (tx) => {
    await tx.insert(baskets).values({ id, name: clean.name, barcode, packingCharge: clean.packingCharge, status: input.draft ? 'draft' : 'ready', createdBy: userId, createdAt: now, updatedAt: now });
    await replaceItems(tx, id, clean.items, now);
  });
  return getBasket(db, id);
}

/** Keeps the barcode, so labels already on baskets keep scanning. */
export async function updateBasket(db: PostgresClient, id: string, input: BasketInput) {
  const [row] = await db.select({ id: baskets.id, status: baskets.status }).from(baskets).where(and(eq(baskets.id, id), eq(baskets.isDeleted, false))).limit(1);
  if (!row) return { success: false as const, error: 'Basket not found' };
  if (input?.draft && row.status !== 'draft') {
    return { success: false as const, error: 'A finished basket can’t go back to draft — its labels may already be on baskets' };
  }
  const clean = await validateBasketInput(db, input, id);
  if ('error' in clean) return { success: false as const, error: clean.error! };
  const now = new Date().toISOString();
  await db.transaction(async (tx) => {
    await tx.update(baskets).set({ name: clean.name, packingCharge: clean.packingCharge, status: input?.draft ? 'draft' : 'ready', updatedAt: now }).where(eq(baskets.id, id));
    await replaceItems(tx, id, clean.items, now);
  });
  return getBasket(db, id);
}

export async function deleteBasket(db: PostgresClient, id: string) {
  const rows = await db
    .update(baskets)
    .set({ isDeleted: true, updatedAt: new Date().toISOString() })
    .where(and(eq(baskets.id, id), eq(baskets.isDeleted, false)))
    .returning({ id: baskets.id });
  if (!rows.length) return { success: false as const, error: 'Basket not found' };
  return { success: true as const, data: { id } };
}
