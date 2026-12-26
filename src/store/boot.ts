/**
 * Boot state, so a caller can tell a cold start from a broken one.
 *
 * The port binds before the database is read (see server.ts), so for a moment after a
 * wake-up the process is answering while the restore is still running. /api/health says
 * which of those it is: `restored: "pending"` means the restore is still in flight.
 */
export type BootDriver = 'pending' | 'postgres' | 'memory';

let state: { restored: BootDriver; rows: number; at: string; self_ping: boolean } = {
  restored: 'pending',
  rows: 0,
  at: new Date().toISOString(),
  self_ping: false,
};

export function markBoot(restored: BootDriver, rows: number): void {
  state = { ...state, restored, rows, at: new Date().toISOString() };
}

/** True when this process pings its own public URL to stay awake between visitors. */
export function markSelfPing(enabled: boolean): void {
  state = { ...state, self_ping: enabled };
}

export function bootState() {
  return { ...state };
}
