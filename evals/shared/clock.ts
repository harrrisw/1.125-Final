/**
 * Moves "now" for the whole process, so a scenario happens at its own time.
 * The in-process database follows too: PGlite reads the time through the
 * global Date, so now() and column defaults land at the shifted time.
 */

export const RealDate = Date;

export function setClock(iso: string): void {
  const offset = new RealDate(iso).getTime() - RealDate.now();
  class ShiftedDate extends RealDate {
    constructor(...args: unknown[]) {
      if (args.length === 0) super(RealDate.now() + offset);
      else super(...(args as [string]));
    }
    static now() {
      return RealDate.now() + offset;
    }
  }
  globalThis.Date = ShiftedDate as DateConstructor;
}

export function resetClock(): void {
  globalThis.Date = RealDate;
}
