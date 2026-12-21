// Order status simulator. Pure and time-driven: status is derived from elapsed time, so there are
// no background workers, it survives restarts, and it works on any host.

export const STAGES = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"] as const;
export type Stage = (typeof STAGES)[number];
export type OrderStatus = Stage | "CANCELLED";

// Fraction of the total ETA at which each stage begins.
const STAGE_START = [0, 0.08, 0.2, 0.6, 1.0];

/** Cancelling is allowed until the rider has picked the order up. */
export const CANCELLABLE: OrderStatus[] = ["PLACED", "ACCEPTED", "PREPARING"];

export function progress(placedAt: Date, now: Date, etaMinutes: number, speed: number): number {
  const totalMs = (etaMinutes * 60_000) / speed;
  return Math.max(0, (now.getTime() - placedAt.getTime()) / totalMs);
}

export function statusAt(placedAt: Date, now: Date, etaMinutes: number, speed: number): Stage {
  const frac = progress(placedAt, now, etaMinutes, speed);
  let stage: Stage = STAGES[0];
  STAGE_START.forEach((start, i) => { if (frac >= start) stage = STAGES[i]; });
  return stage;
}

/** Simulated minutes until delivery. */
export function minutesRemaining(placedAt: Date, now: Date, etaMinutes: number, speed: number): number {
  return Math.max(0, Math.ceil(etaMinutes * (1 - progress(placedAt, now, etaMinutes, speed))));
}
