import type { ImagePrices } from '@/commands/managed';

export function imageSale(prices: ImagePrices | undefined, resolution: string, references: number, count: number) {
  const rates = references > 0 ? prices?.edit : prices?.generate;
  const price = rates?.[resolution] ?? rates?.['*'];
  return price !== undefined && Number.isSafeInteger(price) && price >= 0 ? price * count / 10_000 : null;
}

// Workflow reviews and video estimates store yuan. One price tick is 0.001 credit.
export function credits(yuan: number) {
  return Math.round(yuan * 10_000) / 1000;
}
