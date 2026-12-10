import { useEffect, useMemo, useRef, useState } from 'react';
import { Minus, Plus, Printer, Search, ShoppingBasket, Trash2, X } from 'lucide-react';
import { Button, PageHeader, cn } from '@mama-babi/ui';
import { getApi } from '@renderer/lib/api';
import { registerPageShortcuts } from '@renderer/lib/shortcuts';
import { findCachedByBarcode, searchCachedProducts, useProductSearchStore } from '@renderer/stores/productSearchStore';
import { toast } from '@renderer/stores/toastStore';
import type { Basket, LabelTemplateSummary, SearchProduct } from '@shared/types';

const api = getApi();
const ROUTE = '/baskets';
/**
 * The template last used for basket labels on this till. Kept apart from the GRN's
 * remembered template: basket labels usually go on a different size of tag.
 */
const TEMPLATE_KEY = 'baskets.labelTemplateId';
/** A basket label's code — "BK" + 9 digits. */
const BASKET_CODE = /^BK\d{9}$/i;

type DraftLine = { productId: string; name: string; sku: string; unitPrice: number; quantity: number; available: boolean };
type Draft = {
  id: string | null;
  barcode: string | null;
  /** True while the saved basket is an unfinished draft (or not saved yet). */
  isDraft: boolean;
  name: string;
  packingCharge: string;
  lines: DraftLine[];
};

const EMPTY: Draft = { id: null, barcode: null, isDraft: true, name: '', packingCharge: '', lines: [] };

function priceOf(p: SearchProduct): number {
  return p.salePrice ?? p.retailPrice;
}

function draftFromBasket(b: Basket): Draft {
  return {
    id: b.id,
    barcode: b.barcode,
    isDraft: b.status === 'draft',
    name: b.name,
    packingCharge: b.packingCharge ? String(b.packingCharge) : '',
    lines: b.items.map((i) => ({
      productId: i.productId,
      name: i.productName,
      sku: i.sku,
      unitPrice: i.unitPrice,
      quantity: i.quantity,
      available: i.available,
    })),
  };
}

/** Comparable form of a draft, to tell whether there are unsaved changes. */
function fingerprint(d: Draft): string {
  return JSON.stringify([d.name.trim(), Number(d.packingCharge) || 0, d.lines.map((l) => [l.productId, l.quantity])]);
}

/**
 * Build a basket: scan its items, name it, set the basket price (basket, tags, net
 * roll, ribbon), save, print its label. Scanning a basket's own label here opens it
 * for editing. Saving changes no stock — the items leave stock when the basket is
 * sold at Checkout, where scanning the label puts them in the cart line by line.
 */
export function BasketsPage() {
  const loadCatalogue = useProductSearchStore((s) => s.load);
  const [baskets, setBaskets] = useState<Basket[]>([]);
  const [filter, setFilter] = useState('');
  const [draft, setDraft] = useState<Draft>(EMPTY);
  const [savedPrint, setSavedPrint] = useState(fingerprint(EMPTY));
  const [scan, setScan] = useState('');
  const [results, setResults] = useState<SearchProduct[]>([]);
  const [saving, setSaving] = useState(false);
  const [printing, setPrinting] = useState(false);
  const [copies, setCopies] = useState('1');
  const [templates, setTemplates] = useState<LabelTemplateSummary[] | null>(null);
  const [templateId, setTemplateId] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const scanRef = useRef<HTMLInputElement>(null);

  const dirty = fingerprint(draft) !== savedPrint;
  const itemsTotal = draft.lines.reduce((s, l) => s + (l.available ? l.unitPrice * l.quantity : 0), 0);
  const packing = Number(draft.packingCharge) || 0;
  const total = itemsTotal + packing;
  const itemCount = draft.lines.reduce((s, l) => s + l.quantity, 0);

  const loadBaskets = async () => {
    const r = await api.baskets.list();
    if (r.success) setBaskets(r.data ?? []);
    else toast.error(r.error ?? 'Could not load baskets');
  };

  const loadTemplates = async () => {
    const r = await api.baskets.labelTemplates();
    if (!r.success) {
      setTemplates([]);
      return;
    }
    const list = r.data ?? [];
    setTemplates(list);
    const remembered = localStorage.getItem(TEMPLATE_KEY);
    setTemplateId(
      list.find((t) => t.id === remembered)?.id ?? list.find((t) => t.isDefault)?.id ?? list[0]?.id ?? '',
    );
  };

  useEffect(() => {
    void loadCatalogue();
    void loadBaskets();
    void loadTemplates();
    scanRef.current?.focus();
  }, []);

  const focusScan = () => requestAnimationFrame(() => scanRef.current?.focus());

  const openDraft = (next: Draft) => {
    if (dirty && !window.confirm('This basket has unsaved changes. Discard them?')) return false;
    setDraft(next);
    setSavedPrint(fingerprint(next));
    setConfirmDelete(false);
    focusScan();
    return true;
  };

  const addProduct = (p: { id: string; name: string; sku: string; price: number }) => {
    setDraft((d) => {
      const existing = d.lines.find((l) => l.productId === p.id);
      return {
        ...d,
        lines: existing
          ? d.lines.map((l) => (l.productId === p.id ? { ...l, quantity: l.quantity + 1 } : l))
          : [...d.lines, { productId: p.id, name: p.name, sku: p.sku, unitPrice: p.price, quantity: 1, available: true }],
      };
    });
    setScan('');
    setResults([]);
    focusScan();
  };

  const submitScan = async () => {
    const q = scan.trim();
    if (!q) return;
    if (BASKET_CODE.test(q)) {
      // A basket's own label: open it.
      setScan('');
      const r = await api.baskets.lookup(q);
      if (!r.success) toast.error(r.error ?? 'Lookup failed');
      else if (!r.data) toast.error(`No basket for code: ${q}`);
      else if (openDraft(draftFromBasket(r.data))) toast.info(`Opened “${r.data.name}”`);
      return;
    }
    // Exact barcode/SKU first, then the top name match — all from memory.
    const hit = findCachedByBarcode(q) ?? (results.length ? results : searchCachedProducts(q, 8))[0];
    if (hit) return addProduct({ ...hit, price: priceOf(hit) });
    // Not in the cache — maybe added on another till since it loaded.
    const r = await api.products.barcodeLookup(q);
    if (r.success && r.data) {
      const p = r.data;
      return addProduct({ id: p.id, name: p.name, sku: p.sku, price: p.salePrice ?? p.retailPrice });
    }
    toast.error(`No product for: ${q}`);
  };

  const setQty = (productId: string, quantity: number) => {
    // Baskets hold whole items; 0 or less removes the line.
    setDraft((d) => ({
      ...d,
      lines: quantity < 1 ? d.lines.filter((l) => l.productId !== productId) : d.lines.map((l) => (l.productId === productId ? { ...l, quantity } : l)),
    }));
  };

  /**
   * `asDraft` keeps an unfinished basket: nothing required, not sellable, no label.
   * Saving normally finishes it (a draft becomes a basket, same barcode).
   */
  const save = async (asDraft = false) => {
    if (saving) return;
    if (asDraft) {
      setSaving(true);
      const input = { name: draft.name.trim(), packingCharge: Math.max(0, packing) || 0, items: draft.lines.map((l) => ({ productId: l.productId, quantity: l.quantity })), draft: true };
      const r = draft.id ? await api.baskets.update(draft.id, input) : await api.baskets.create(input);
      setSaving(false);
      if (!r.success || !r.data) {
        toast.error(r.error ?? 'Could not save the draft');
        return;
      }
      const next = draftFromBasket(r.data);
      setDraft(next);
      setSavedPrint(fingerprint(next));
      toast.info(`Draft saved: “${r.data.name || 'Untitled draft'}” — it can’t be sold until you finish it`);
      void loadBaskets();
      return;
    }
    if (!draft.name.trim()) {
      toast.error('Give the basket a name');
      return;
    }
    if (!draft.lines.length) {
      toast.error('Scan at least one item into the basket');
      return;
    }
    if (draft.lines.some((l) => !l.available)) {
      toast.error('Remove the items marked “no longer sold” first');
      return;
    }
    if (!Number.isFinite(packing) || packing < 0) {
      toast.error('Basket price can’t be negative');
      return;
    }
    setSaving(true);
    const input = { name: draft.name.trim(), packingCharge: packing, items: draft.lines.map((l) => ({ productId: l.productId, quantity: l.quantity })) };
    const r = draft.id ? await api.baskets.update(draft.id, input) : await api.baskets.create(input);
    setSaving(false);
    if (!r.success || !r.data) {
      toast.error(r.error ?? 'Could not save the basket');
      return;
    }
    const finished = draft.isDraft && !!draft.id;
    const next = draftFromBasket(r.data);
    setDraft(next);
    setSavedPrint(fingerprint(next));
    toast.success(`${finished ? 'Finished' : draft.id ? 'Updated' : 'Saved'} “${r.data.name}” — PKR ${r.data.total.toFixed(0)}. Print its label below.`);
    void loadBaskets();
  };

  const printLabel = async () => {
    if (!draft.id || dirty) return;
    const n = Math.min(200, Math.max(1, Math.floor(Number(copies) || 1)));
    setPrinting(true);
    const r = await api.baskets.printLabel({ basketId: draft.id, copies: n, templateId: templateId || undefined });
    setPrinting(false);
    if (r.success) {
      if (templateId) localStorage.setItem(TEMPLATE_KEY, templateId);
      toast.success(`Sent ${n} label${n === 1 ? '' : 's'} to the printer`);
    } else {
      toast.error(r.error ?? 'Print failed');
      // A manager may have deleted the chosen template since this screen opened.
      void loadTemplates();
    }
  };

  const remove = async () => {
    if (!draft.id) return;
    const r = await api.baskets.remove(draft.id);
    if (!r.success) {
      toast.error(r.error ?? 'Delete failed');
      return;
    }
    toast.info(draft.isDraft ? 'Draft deleted' : `Deleted “${draft.name}” — its labels no longer scan`);
    setDraft(EMPTY);
    setSavedPrint(fingerprint(EMPTY));
    setConfirmDelete(false);
    void loadBaskets();
  };

  // Latest-value ref so the once-registered shortcuts call today's save.
  const saveRef = useRef(save);
  saveRef.current = save;
  useEffect(
    () =>
      registerPageShortcuts(ROUTE, {
        F1: () => scanRef.current?.focus(),
        F4: () => void saveRef.current(),
      }),
    [],
  );

  // Drafts first: they're the ones waiting for someone to finish them.
  const shown = useMemo(() => {
    const f = filter.trim().toLowerCase();
    const list = f ? baskets.filter((b) => b.name.toLowerCase().includes(f) || b.barcode.toLowerCase().includes(f)) : baskets;
    return [...list].sort((a, b) => (a.status === b.status ? 0 : a.status === 'draft' ? -1 : 1));
  }, [baskets, filter]);

  return (
    <div className="page-shell">
      <PageHeader
        title="Baskets"
        description="Scan items into a basket, name it, set the basket price, save and print its label. Scanning the label at Checkout puts every item in the bill."
        actions={<Button variant="secondary" onClick={() => openDraft(EMPTY)}><Plus className="h-4 w-4" /> New basket</Button>}
      />

      <div className="grid gap-6 lg:grid-cols-[300px_1fr]">
        {/* Saved baskets */}
        <aside className="panel flex max-h-[75vh] flex-col p-3">
          <div className="relative mb-2">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
            <input
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder="Find a saved basket"
              className="form-input h-10 w-full pl-9"
              aria-label="Find a saved basket"
            />
          </div>
          <ul className="-mx-1 flex-1 overflow-y-auto">
            {shown.length === 0 && (
              <li className="px-2 py-6 text-center text-sm text-slate-400">{baskets.length ? 'No match' : 'No baskets saved yet'}</li>
            )}
            {shown.map((b) => (
              <li key={b.id}>
                <button
                  type="button"
                  onClick={() => openDraft(draftFromBasket(b))}
                  className={cn(
                    'flex min-h-[52px] w-full items-center justify-between gap-2 rounded-lg px-2 py-2 text-left hover:bg-slate-50 dark:hover:bg-slate-800',
                    draft.id === b.id && 'bg-primary-50 dark:bg-slate-800',
                  )}
                >
                  <span className="min-w-0">
                    <span className="flex items-center gap-1.5">
                      {b.status === 'draft' && <span className="shrink-0 rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold uppercase text-amber-800">Draft</span>}
                      <span className="truncate text-sm font-medium">{b.name || 'Untitled draft'}</span>
                    </span>
                    <span className="block text-xs text-slate-400">
                      {b.barcode} · {b.items.reduce((s, i) => s + i.quantity, 0)} items
                    </span>
                  </span>
                  <span className="shrink-0 text-sm font-semibold tabular-nums">PKR {b.total.toFixed(0)}</span>
                </button>
              </li>
            ))}
          </ul>
        </aside>

        {/* Editor */}
        <section className="space-y-4">
          <div className="panel p-4">
            <div className="mb-3 flex flex-wrap items-center gap-2">
              <ShoppingBasket className="h-5 w-5 text-slate-400" />
              <h3 className="font-semibold">{draft.id ? `Editing “${draft.name || 'Untitled draft'}”` : 'New basket'}</h3>
              {draft.id && draft.isDraft && <span className="rounded bg-amber-100 px-2 py-0.5 text-xs font-semibold text-amber-800">Draft — not for sale yet</span>}
              {draft.barcode && !draft.isDraft && <span className="rounded bg-slate-100 px-2 py-0.5 font-mono text-xs dark:bg-slate-800">{draft.barcode}</span>}
              {dirty && <span className="rounded bg-amber-50 px-2 py-0.5 text-xs text-amber-700">Unsaved changes</span>}
            </div>
            <div className="relative">
              <input
                ref={scanRef}
                value={scan}
                onChange={(e) => {
                  setScan(e.target.value);
                  setResults(e.target.value.trim().length >= 2 ? searchCachedProducts(e.target.value, 8) : []);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void submitScan();
                  } else if (e.key === 'Escape') {
                    setScan('');
                    setResults([]);
                  }
                }}
                placeholder="Scan an item (or a basket label to open it) — or type a name (F1)"
                className="form-input h-12 w-full text-base"
                aria-label="Scan or search an item"
              />
              {results.length > 0 && (
                <ul className="absolute z-10 mt-1 w-full overflow-hidden rounded-lg border border-slate-200 bg-white shadow-lg dark:border-slate-700 dark:bg-slate-900">
                  {results.map((p) => (
                    <li key={p.id}>
                      <button
                        type="button"
                        onClick={() => addProduct({ ...p, price: priceOf(p) })}
                        className="flex min-h-[44px] w-full items-center justify-between px-3 py-2 text-left text-sm hover:bg-slate-50 dark:hover:bg-slate-800"
                      >
                        <span>
                          {p.name} <span className="text-xs text-slate-400">{p.sku}</span>
                        </span>
                        <span className="tabular-nums">PKR {priceOf(p).toFixed(0)}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>

          <div className="data-table-wrap">
            <table className="w-full text-sm">
              <thead className="bg-slate-50 text-left text-slate-500 dark:bg-slate-900">
                <tr>
                  <th className="p-3">Item</th>
                  <th className="p-3 text-center">Qty</th>
                  <th className="p-3 text-right">Price</th>
                  <th className="p-3 text-right">Line total</th>
                  <th className="p-3" />
                </tr>
              </thead>
              <tbody>
                {draft.lines.length === 0 && (
                  <tr>
                    <td colSpan={5} className="p-8 text-center text-slate-400">Scan the items going into this basket</td>
                  </tr>
                )}
                {draft.lines.map((l) => (
                  <tr key={l.productId} className="border-t border-slate-100 dark:border-slate-800">
                    <td className="p-3">
                      <div className="font-medium">{l.name}</div>
                      <div className="text-xs text-slate-400">
                        {l.sku}
                        {!l.available && <span className="ml-2 rounded bg-red-50 px-1.5 py-0.5 text-red-700">no longer sold — remove it</span>}
                      </div>
                    </td>
                    <td className="p-3">
                      <div className="flex items-center justify-center gap-1">
                        <button type="button" onClick={() => setQty(l.productId, l.quantity - 1)} className="flex h-9 w-9 items-center justify-center rounded-lg border border-slate-200 dark:border-slate-700" aria-label={`One less ${l.name}`}>
                          <Minus className="h-4 w-4" />
                        </button>
                        <input
                          type="number"
                          min={1}
                          step={1}
                          value={l.quantity}
                          onFocus={(e) => e.currentTarget.select()}
                          onChange={(e) => {
                            const n = Math.floor(Number(e.target.value));
                            if (Number.isFinite(n) && n >= 1) setQty(l.productId, n);
                          }}
                          className="form-input h-9 w-16 text-center tabular-nums"
                          aria-label={`Quantity of ${l.name}`}
                        />
                        <button type="button" onClick={() => setQty(l.productId, l.quantity + 1)} className="flex h-9 w-9 items-center justify-center rounded-lg border border-slate-200 dark:border-slate-700" aria-label={`One more ${l.name}`}>
                          <Plus className="h-4 w-4" />
                        </button>
                      </div>
                    </td>
                    <td className="p-3 text-right tabular-nums">{l.unitPrice.toFixed(0)}</td>
                    <td className="p-3 text-right font-medium tabular-nums">{l.available ? (l.unitPrice * l.quantity).toFixed(0) : '—'}</td>
                    <td className="p-3 text-right">
                      <button type="button" onClick={() => setQty(l.productId, 0)} className="flex h-9 w-9 items-center justify-center rounded-lg text-red-500 hover:bg-red-50" aria-label={`Remove ${l.name}`} title="Remove from basket">
                        <X className="h-4 w-4" />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="grid gap-4 md:grid-cols-2">
            <div className="panel space-y-3 p-4">
              <label className="block">
                <span className="text-sm font-medium">Basket name</span>
                <input
                  value={draft.name}
                  onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))}
                  maxLength={60}
                  placeholder="e.g. Eid Gift Basket A"
                  className="form-input mt-1 h-10 w-full"
                />
              </label>
              <label className="block">
                <span className="text-sm font-medium">Basket price (PKR)</span>
                <input
                  type="number"
                  inputMode="decimal"
                  min={0}
                  step="any"
                  value={draft.packingCharge}
                  onFocus={(e) => e.currentTarget.select()}
                  onChange={(e) => setDraft((d) => ({ ...d, packingCharge: e.target.value }))}
                  placeholder="0"
                  className="form-input mt-1 h-10 w-full tabular-nums"
                />
                <span className="mt-1 block text-xs text-slate-400">One amount for the basket, tags, net roll and ribbon.</span>
              </label>
            </div>

            <div className="panel p-4">
              <dl className="space-y-1.5 text-sm">
                <div className="flex justify-between"><dt className="text-slate-500">Items ({itemCount})</dt><dd className="tabular-nums">PKR {itemsTotal.toFixed(0)}</dd></div>
                <div className="flex justify-between"><dt className="text-slate-500">Basket price</dt><dd className="tabular-nums">PKR {packing.toFixed(0)}</dd></div>
                <div className="flex justify-between border-t pt-2 text-lg font-bold dark:border-slate-700"><dt>Basket total</dt><dd className="tabular-nums">PKR {total.toFixed(0)}</dd></div>
              </dl>
              <p className="mt-1 text-xs text-slate-400">Items at today’s prices. If a customer swaps an item at Checkout, the bill follows what they take.</p>
              <Button className="mt-3 w-full" size="lg" onClick={() => void save()} loading={saving} disabled={!dirty && !!draft.id && !draft.isDraft}>
                {draft.isDraft ? (draft.id ? 'Finish basket (F4)' : 'Save basket (F4)') : dirty ? 'Save changes (F4)' : 'Saved'}
              </Button>
              {/* Only an unfinished basket can be a draft — a finished one's labels are out in the shop. */}
              {draft.isDraft && (
                <Button variant="secondary" className="mt-2 w-full" onClick={() => void save(true)} disabled={saving || (!!draft.id && !dirty)}>
                  {draft.id && !dirty ? 'Draft saved' : 'Save as draft'}
                </Button>
              )}
              {draft.isDraft && <p className="mt-1 text-xs text-slate-400">A draft keeps your work; it can’t be sold or labelled until you finish it.</p>}

              {draft.id && draft.isDraft && (
                <div className="mt-4 border-t pt-4 dark:border-slate-700">
                  {confirmDelete ? (
                    <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800">
                      Delete this draft?
                      <div className="mt-2 flex gap-2">
                        <Button variant="danger" size="sm" onClick={() => void remove()}>Delete draft</Button>
                        <Button variant="ghost" size="sm" onClick={() => setConfirmDelete(false)}>Keep it</Button>
                      </div>
                    </div>
                  ) : (
                    <button type="button" onClick={() => setConfirmDelete(true)} className="inline-flex min-h-[44px] items-center gap-1.5 text-sm text-red-600">
                      <Trash2 className="h-4 w-4" /> Delete this draft
                    </button>
                  )}
                </div>
              )}

              {draft.id && !draft.isDraft && (
                <div className="mt-4 border-t pt-4 dark:border-slate-700">
                  {templates && templates.length > 1 && (
                    <label className="mb-2 block">
                      <span className="text-xs text-slate-500">Label template</span>
                      <select
                        value={templateId}
                        onChange={(e) => setTemplateId(e.target.value)}
                        className="form-input mt-1 h-11 w-full"
                      >
                        {templates.map((t) => (
                          <option key={t.id} value={t.id}>
                            {t.name} — {t.widthMm}×{t.heightMm}mm{(t.rollConfig?.columns ?? 1) > 1 ? ` · ${t.rollConfig?.columns}-up` : ''}
                            {t.isDefault ? ' (default)' : ''}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                  {templates && templates.length === 0 && (
                    <p className="mb-2 text-xs text-amber-700">No label template set up yet — ask a manager to add one under Labels.</p>
                  )}
                  <div className="flex items-end gap-2">
                    <label className="block">
                      <span className="text-xs text-slate-500">Labels</span>
                      <input
                        type="number"
                        min={1}
                        max={200}
                        value={copies}
                        onFocus={(e) => e.currentTarget.select()}
                        onChange={(e) => setCopies(e.target.value)}
                        className="form-input mt-1 h-11 w-20 text-center tabular-nums"
                        aria-label="Number of labels"
                      />
                    </label>
                    <Button variant="secondary" className="flex-1" onClick={() => void printLabel()} loading={printing} disabled={dirty || templates?.length === 0}>
                      <Printer className="h-4 w-4" /> Print label · PKR {total.toFixed(0)}
                    </Button>
                  </div>
                  {dirty && <p className="mt-1 text-xs text-amber-700">Save first, so the label shows the right price.</p>}

                  <div className="mt-4">
                    {confirmDelete ? (
                      <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800">
                        Delete “{draft.name}”? Labels already on baskets with code {draft.barcode} will stop scanning. Sales already made are not affected.
                        <div className="mt-2 flex gap-2">
                          <Button variant="danger" size="sm" onClick={() => void remove()}>Delete basket</Button>
                          <Button variant="ghost" size="sm" onClick={() => setConfirmDelete(false)}>Keep it</Button>
                        </div>
                      </div>
                    ) : (
                      <button type="button" onClick={() => setConfirmDelete(true)} className="inline-flex min-h-[44px] items-center gap-1.5 text-sm text-red-600">
                        <Trash2 className="h-4 w-4" /> Delete this basket
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
