import type { BasketCharge } from './types';

/**
 * Reads basket packing charges back out of a saved bill's discount reason.
 *
 * Both sale backends store a basket charge netted into the discount and name it in the
 * reason as "Basket packing – <name> (<amount>)" (names have ; and () stripped so this
 * parse is unambiguous). A resumed held bill re-sends its charges explicitly instead
 * of relying on the netted discount: the offline till re-validates a bill's discount
 * against live promotions and would otherwise reset it to 0, dropping the charge.
 */
const SEGMENT = /^Basket packing – (.*) \((\d+(?:\.\d+)?)\)$/;

export function parseBasketCharges(reason: string | null | undefined): { charges: BasketCharge[]; otherReason: string } {
  const charges: BasketCharge[] = [];
  const rest: string[] = [];
  for (const segment of (reason ?? '').split('; ').filter(Boolean)) {
    const m = SEGMENT.exec(segment.trim());
    if (m) charges.push({ basketId: '', name: m[1]!, amount: Number(m[2]) });
    else rest.push(segment);
  }
  return { charges, otherReason: rest.join('; ') };
}
