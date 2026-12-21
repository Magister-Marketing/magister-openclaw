import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

export type MagisterResourceAdmission = {
  enabled: boolean;
  memoryRatio: number | null;
  allowPreprocessing: boolean;
  allowChild: boolean;
  allowTool: boolean;
  reason?: string;
};

async function readIfPresent(file: string): Promise<string | null> {
  try {
    return await fs.readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

function shareOf(used: number, total: number): number {
  if (!Number.isFinite(used) || used < 0 || !Number.isFinite(total) || total <= 0) {
    throw new Error("invalid memory telemetry");
  }
  return Math.min(1, used / total);
}

/** The memory in use that cannot be taken back, as a share of what there is.
 * The file cache is not counted: the kernel gives it up when memory is needed. */
async function memoryRatio(cgroupRoot: string, meminfoPath: string): Promise<number> {
  const currentRaw = await readIfPresent(path.join(cgroupRoot, "memory.current"));
  if (currentRaw === null) {
    // A Fly machine is a whole VM with no memory cgroup at this path: its own
    // memory is the limit.
    const meminfo = await fs.readFile(meminfoPath, "utf8");
    const kilobytes = (name: string) =>
      Number(meminfo.match(new RegExp(`^${name}:\\s+(\\d+) kB`, "m"))?.[1] ?? Number.NaN);
    const total = kilobytes("MemTotal");
    return shareOf(total - kilobytes("MemAvailable"), total);
  }
  const [maximumRaw, stat] = await Promise.all([
    fs.readFile(path.join(cgroupRoot, "memory.max"), "utf8"),
    readIfPresent(path.join(cgroupRoot, "memory.stat")),
  ]);
  const cache = Number(stat?.match(/^inactive_file (\d+)/m)?.[1] ?? 0);
  const current = Number(currentRaw.trim());
  return shareOf(
    // A negative reading is broken telemetry, not an empty machine.
    current < 0 ? current : Math.max(0, current - cache),
    maximumRaw.trim() === "max" ? os.totalmem() : Number(maximumRaw.trim()),
  );
}

export async function resolveMagisterResourceAdmission(params?: {
  env?: NodeJS.ProcessEnv;
  cgroupRoot?: string;
  meminfoPath?: string;
}): Promise<MagisterResourceAdmission> {
  const env = params?.env ?? process.env;
  if (env.MAGISTER_RESOURCE_ADMISSION_ENABLED !== "1") {
    return {
      enabled: false,
      memoryRatio: null,
      allowPreprocessing: true,
      allowChild: true,
      allowTool: true,
    };
  }
  try {
    const ratio = await memoryRatio(
      params?.cgroupRoot ?? env.MAGISTER_CGROUP_ROOT ?? "/sys/fs/cgroup",
      params?.meminfoPath ?? "/proc/meminfo",
    );
    return {
      enabled: true,
      memoryRatio: ratio,
      allowPreprocessing: ratio < 0.7,
      allowChild: ratio < 0.7,
      allowTool: ratio < 0.8,
      ...(ratio >= 0.8
        ? { reason: "machine_memory_critical" }
        : ratio >= 0.7
          ? { reason: "machine_memory_high" }
          : {}),
    };
  } catch {
    return {
      enabled: true,
      memoryRatio: null,
      allowPreprocessing: false,
      allowChild: false,
      allowTool: false,
      reason: "machine_memory_telemetry_unavailable",
    };
  }
}
