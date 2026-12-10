import { inArray } from 'drizzle-orm';
import { products } from '@mama-babi/db-schema';
import type { ApiResult, Basket, LabelTemplateSummary, Product } from '@shared/types';
import { apiFetch, fetchCloudProductsByIds } from '../cloud/client';
import { isCloudMode } from '../cloud/config';
import { getDb } from '../db';
import { requireRole, requireSession } from '../session';
import { handleBasketGet } from './baskets';
import { logAudit } from '../services/audit';
import { listLabelTemplates, getLabelTemplateById } from '../services/labelTemplates';
import { printLabelsFromTemplate } from '../services/labelPrintTemplate';
import { normalizeBarcodeForPrint } from '@mama-babi/printer';

type LabelPrintProduct = {
  name: string;
  sku: string;
  barcode: string;
  price: number;
  originalPrice?: number;
};

/**
 * All the products a batch needs, in one round trip. In cloud mode this used to be one
 * sequential HTTP request per GRN line, so a large GRN spent most of its "printing"
 * time just looking products up before the printer received anything.
 */
async function loadProductsForLabels(productIds: string[]): Promise<Map<string, Product>> {
  const unique = [...new Set(productIds)];
  if (!unique.length) return new Map();
  if (isCloudMode()) {
    const result = await fetchCloudProductsByIds(unique);
    if (!result.success) throw new Error(result.error);
    return new Map((result.data ?? []).map((p) => [p.id, p]));
  }
  const rows = getDb().select().from(products).where(inArray(products.id, unique)).all();
  return new Map(rows.map((p) => [p.id, p as Product]));
}

function toLabelPrintProduct(product: Product): LabelPrintProduct {
  const price = product.salePrice ?? product.retailPrice;
  return {
    name: product.name,
    sku: product.sku,
    barcode: normalizeBarcodeForPrint(product.barcode ?? ''),
    price,
    // Retail is the was-price and sale price is what the customer pays, so a sale
    // template can strike one through. Absent unless the product is really marked down;
    // templates without a was-price field ignore it.
    originalPrice: product.retailPrice > price ? product.retailPrice : undefined,
  };
}

export function handleLabelTemplates(): ApiResult<LabelTemplateSummary[]> {
  try {
    requireRole('super_admin', 'manager');
    return { success: true, data: listLabelTemplates() };
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : 'List failed' };
  }
}

export function handleLabelTemplateGet(id: string): ApiResult<LabelTemplateSummary> {
  try {
    requireRole('super_admin', 'manager');
    const template = getLabelTemplateById(id);
    if (!template) return { success: false, error: 'Template not found' };
    return { success: true, data: template };
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : 'Load failed' };
  }
}

/**
 * One entry per printed label, in roll order, priced from the product row as it is
 * now. The print preview goes through this too, so the preview cannot drift from what
 * the printer receives (it once priced GRN labels from the GRN line and missed the
 * sale price). `limit` stops early for previews of large batches.
 */
async function buildLabelProducts(
  items: Array<{ productId: string; copies: number }>,
  limit = Infinity,
): Promise<{ labelProducts: LabelPrintProduct[]; notFound: string[] }> {
  const labelProducts: LabelPrintProduct[] = [];
  const notFound: string[] = [];
  const productsById = await loadProductsForLabels(items.map((i) => i.productId));

  for (const item of items) {
    if (labelProducts.length >= limit) break;
    const product = productsById.get(item.productId);
    if (!product) {
      notFound.push(item.productId);
      continue;
    }

    const copies = Math.min(Math.max(1, item.copies), limit - labelProducts.length);
    const labelProduct = toLabelPrintProduct(product);
    for (let i = 0; i < copies; i++) {
      labelProducts.push({ ...labelProduct });
    }
  }
  return { labelProducts, notFound };
}

/** The first `limit` labels a print batch would produce, for the print preview. */
export async function handleLabelPreviewBatch(input: {
  items: Array<{ productId: string; copies: number }>;
  limit?: number;
}): Promise<ApiResult<LabelPrintProduct[]>> {
  try {
    requireRole('super_admin', 'manager');
    const { labelProducts } = await buildLabelProducts(input.items, Math.max(1, input.limit ?? 16));
    return { success: true, data: labelProducts };
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : 'Preview failed' };
  }
}

export async function handleLabelPrintBatch(input: {
  templateId: string;
  items: Array<{ productId: string; copies: number }>;
}): Promise<ApiResult<{ printed: boolean; labelCount: number }>> {
  try {
    requireRole('super_admin', 'manager');
    if (!input.items.length) return { success: false, error: 'No products selected' };

    const template = getLabelTemplateById(input.templateId);
    if (!template) return { success: false, error: 'Template not found' };

    const { labelProducts, notFound } = await buildLabelProducts(input.items);

    console.log('[label:print-batch] items received:', input.items.length,
      '| labels:', labelProducts.length,
      '| not found:', notFound.length);

    if (!labelProducts.length) {
      return {
        success: false,
        error: notFound.length
          ? `Products not found (${notFound.length} missing). Refresh the product list and try again.`
          : 'No valid products',
      };
    }

    const result = await printLabelsFromTemplate(input.templateId, labelProducts);
    logAudit('labels', 'print_batch', input.templateId, undefined, { labelCount: result.labelCount });
    return { success: true, data: result };
  } catch (e) {
    console.error('[label:print-batch] error:', e);
    return { success: false, error: e instanceof Error ? e.message : 'Print failed' };
  }
}

/**
 * Templates for the basket label picker. The general template list is manager-only
 * (it feeds the designer), but the salesman printing basket labels must choose one.
 * Always read locally, never forwarded to the cloud: handleBasketLabelPrint prints
 * from this till's templates, so the ids offered here must be those.
 */
export function handleBasketLabelTemplates(): ApiResult<LabelTemplateSummary[]> {
  try {
    requireSession();
    return { success: true, data: listLabelTemplates() };
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : 'List failed' };
  }
}

/**
 * Labels for a basket: its name, its BK barcode and its full price (items at today's
 * prices + the basket price). Open to every signed-in user, unlike product labels —
 * the salesman builds the baskets and labels them on the spot. Prints on the shop's
 * default label template unless one is given.
 */
export async function handleBasketLabelPrint(input: {
  basketId: string;
  copies: number;
  templateId?: string;
}): Promise<ApiResult<{ printed: boolean; labelCount: number }>> {
  try {
    requireSession();
    const copies = Math.min(Math.max(1, Math.floor(Number(input.copies) || 1)), 200);
    const basket = isCloudMode()
      ? await apiFetch<Basket>('GET', `/api/v1/baskets/${encodeURIComponent(input.basketId)}`)
      : handleBasketGet(input.basketId);
    if (!basket.success || !basket.data) return { success: false, error: basket.success ? 'Basket not found' : basket.error };
    if (basket.data.status === 'draft') return { success: false, error: 'Finish the basket (Save basket) before printing its label' };

    const templates = listLabelTemplates();
    const template = input.templateId
      ? templates.find((t) => t.id === input.templateId)
      : templates.find((t) => t.isDefault) ?? templates[0];
    if (!template) {
      return {
        success: false,
        error: input.templateId
          ? 'That label template was removed — pick another one'
          : 'No label template set up — ask a manager to add one under Labels',
      };
    }

    const label: LabelPrintProduct = {
      name: basket.data.name,
      sku: basket.data.barcode,
      // Passed as-is: the BK code is chosen so the printer keeps it CODE128 (see
      // newBasketBarcode), and the till looks baskets up by exactly this text.
      barcode: basket.data.barcode,
      price: basket.data.total,
    };
    const result = await printLabelsFromTemplate(template.id, Array.from({ length: copies }, () => ({ ...label })));
    logAudit('labels', 'print_basket', basket.data.id, undefined, { copies, total: basket.data.total });
    return { success: true, data: result };
  } catch (e) {
    console.error('[label:print-basket] error:', e);
    return { success: false, error: e instanceof Error ? e.message : 'Print failed' };
  }
}
