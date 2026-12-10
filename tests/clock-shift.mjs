// R40: loaded before a suite (tests/run.mjs) to move its clock by VFS_TEST_CLOCK_SHIFT_MS. The Worker, the mocks and
// the checks all read the same Date, so the suite behaves exactly as on that earlier day.
const shift = Number(process.env.VFS_TEST_CLOCK_SHIFT_MS) || 0;
if (shift) {
  const RealDate = Date;
  class ShiftedDate extends RealDate {
    constructor(...args) { if (args.length === 0) super(RealDate.now() + shift); else super(...args); }
    static now() { return RealDate.now() + shift; }
  }
  globalThis.Date = ShiftedDate;
}
