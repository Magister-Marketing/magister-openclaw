import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveMagisterResourceAdmission } from "./magister-resource-admission.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function cgroup(current: number, maximum: number): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "magister-admission-"));
  roots.push(root);
  fs.writeFileSync(path.join(root, "memory.current"), String(current));
  fs.writeFileSync(path.join(root, "memory.max"), String(maximum));
  return root;
}

function meminfo(availableKb: number): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "magister-admission-"));
  roots.push(root);
  const file = path.join(root, "meminfo");
  fs.writeFileSync(
    file,
    `MemTotal:        1000 kB\nMemFree:          10 kB\nMemAvailable:    ${availableKb} kB\nCached:           228 kB\n`,
  );
  return file;
}

describe("Magister resource admission", () => {
  it.each([
    [660, true, undefined],
    [300, false, "machine_memory_high"],
    [200, false, "machine_memory_critical"],
  ])(
    "reads the machine's own memory where there is no memory cgroup, as on Fly (%i kB free)",
    async (available, allowChild, reason) => {
      // 2026-12-20: a machine has no memory.current, so every child agent was
      // refused since July with 1.3 GB of 2 GB free.
      const result = await resolveMagisterResourceAdmission({
        env: { MAGISTER_RESOURCE_ADMISSION_ENABLED: "1" },
        cgroupRoot: "/missing-magister-cgroup",
        meminfoPath: meminfo(available),
      });
      expect(result.allowChild).toBe(allowChild);
      expect(result.reason).toBe(reason);
      expect(result.memoryRatio).toBeCloseTo(1 - available / 1000);
    },
  );

  it("does not count the file cache a cgroup gives back on demand", async () => {
    const cgroupRoot = cgroup(900, 1000);
    fs.writeFileSync(
      path.join(cgroupRoot, "memory.stat"),
      "anon 300\ninactive_file 500\nactive_file 100\n",
    );
    const result = await resolveMagisterResourceAdmission({
      env: { MAGISTER_RESOURCE_ADMISSION_ENABLED: "1" },
      cgroupRoot,
    });
    expect(result).toMatchObject({ allowChild: true, allowTool: true });
    expect(result.memoryRatio).toBeCloseTo(0.4);
  });

  it("refuses a negative reading instead of taking it for an empty machine", async () => {
    const result = await resolveMagisterResourceAdmission({
      env: { MAGISTER_RESOURCE_ADMISSION_ENABLED: "1" },
      cgroupRoot: cgroup(-1, 1000),
    });
    expect(result).toMatchObject({
      allowChild: false,
      reason: "machine_memory_telemetry_unavailable",
    });
  });

  it("pauses children and preprocessing at 70 percent", async () => {
    const result = await resolveMagisterResourceAdmission({
      env: { MAGISTER_RESOURCE_ADMISSION_ENABLED: "1" },
      cgroupRoot: cgroup(700, 1000),
    });
    expect(result).toMatchObject({
      allowPreprocessing: false,
      allowChild: false,
      allowTool: true,
      reason: "machine_memory_high",
    });
  });

  it("queues tools at 80 percent and fails closed without telemetry", async () => {
    const critical = await resolveMagisterResourceAdmission({
      env: { MAGISTER_RESOURCE_ADMISSION_ENABLED: "1" },
      cgroupRoot: cgroup(800, 1000),
    });
    expect(critical.allowTool).toBe(false);
    expect(critical.reason).toBe("machine_memory_critical");

    const missing = await resolveMagisterResourceAdmission({
      env: { MAGISTER_RESOURCE_ADMISSION_ENABLED: "1" },
      cgroupRoot: "/missing-magister-cgroup",
      meminfoPath: "/missing-magister-meminfo",
    });
    expect(missing).toMatchObject({
      allowChild: false,
      allowTool: false,
      reason: "machine_memory_telemetry_unavailable",
    });
  });
});
