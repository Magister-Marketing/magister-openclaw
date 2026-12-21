// Public process helpers for plugins that spawn or probe local commands.

export { resolveMagisterResourceAdmission } from "../agents/magister-resource-admission.js";
export { runWithGatewayDrain } from "../process/command-queue.js";
export * from "../process/exec.js";
export { prepareOomScoreAdjustedSpawn } from "../process/linux-oom-score.js";
export type { OomScoreAdjustedSpawn, OomWrapOptions } from "../process/linux-oom-score.js";
