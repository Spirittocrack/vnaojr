// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
/**
 * Symbol precision/lot-size rules. Hardcoded for XAUUSDT based on the
 * live exchangeInfo values confirmed in task 3 (tickSize=0.01,
 * stepSize=0.001, minNotional=$5). If this bot is ever extended to other
 * symbols, these must come from a live exchangeInfo call instead of
 * being hardcoded - out of scope per the user's explicit "no
 * auto-scaling to other assets" instruction.
 */
export const XAUUSDT_PRECISION = {
  pricePrecision: 2,
  quantityPrecision: 3,
  tickSize: 0.01,
  stepSize: 0.001,
  minNotional: 5,
} as const;

function roundToStep(value: number, step: number): number {
  return Math.round(value / step) * step;
}

export function roundPrice(price: number): number {
  return Number(roundToStep(price, XAUUSDT_PRECISION.tickSize).toFixed(XAUUSDT_PRECISION.pricePrecision));
}

export function roundQuantity(quantity: number): number {
  return Number(roundToStep(quantity, XAUUSDT_PRECISION.stepSize).toFixed(XAUUSDT_PRECISION.quantityPrecision));
}

export function meetsMinNotional(price: number, quantity: number): boolean {
  return price * quantity >= XAUUSDT_PRECISION.minNotional;
}
