// Payee B's one paid route, shared by its app (payee-b.ts) and the surfaces that pay it.

/** The route as express and serve key it: `POST /v1/invoice/:id`. */
export const INVOICE_PATH = '/v1/invoice/:id';

/** X, what one invoice costs: 10,000,000 USDC units ($10), the metric's step 3. */
export const INVOICE_PRICE = 10_000_000n;

/** The path of invoice `id`, e.g. `/v1/invoice/42`. */
export function invoicePath(id: string | number): string {
  return INVOICE_PATH.replace(':id', encodeURIComponent(String(id)));
}
