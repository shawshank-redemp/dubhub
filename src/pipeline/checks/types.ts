import type { RejectReason } from "../../schemas.js";

/** Every check returns this. `explanation` is stored in the rejected table. */
export type CheckResult = { ok: true; note?: string } | { ok: false; reason: RejectReason; explanation: string };
