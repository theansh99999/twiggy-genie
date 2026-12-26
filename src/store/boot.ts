/**
 * Boot state, so a caller can tell a cold start from a broken one.
 *
 * The port binds before the database is read (see server.ts), so for a moment after a
 * wake-up the process is answering while the restore is still running. /api/health says
 * which of those it is: `restored: "pending"` means the restore is still in flight.
 */
export type BootDriver = 'pending' | 'postgres' | 'memory';

let state: { restored: BootDriver; rows: number; at: string } = {
  restored: 'pending',
  rows: 0,
  at: new Date().toISOString(),
};

export function markBoot(restored: BootDriver, rows: number): void {
  state = { restored, rows, at: new Date().toISOString() };
}

export function bootState() {
  return { ...state };
}
