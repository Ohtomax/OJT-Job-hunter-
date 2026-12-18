export function dueCycle(now: number, due: number, until: number, interval: number) {
  if (now < due || now >= until) return null;
  const missed = Math.floor((now - due) / interval);
  return { next: due + (missed + 1) * interval, missed };
}
