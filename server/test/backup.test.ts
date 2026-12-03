import { mkdir, mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DAILY_KEEP_DAYS, INTERVAL_KEEP, pruneBackupDir } from "../src/lib/backup.ts";

describe("retención de copias lógicas", () => {
  it("conserva 48 copias de intervalo y no borra las diarias dentro de 14 días", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agora-backup-"));
    const now = new Date(2026, 11, 1, 12, 0, 0);
    for (let i = 0; i < 60; i += 1) {
      const clock = String(i).padStart(6, "0");
      await writeFile(join(dir, `agora-interval-20261201-${clock}.sql`), "-- intervalo\n");
    }
    for (let offset = -19; offset <= 0; offset += 1) {
      const day = new Date(2026, 11, 1);
      day.setDate(day.getDate() + offset);
      const stamp = `${day.getFullYear()}${String(day.getMonth() + 1).padStart(2, "0")}${String(day.getDate()).padStart(2, "0")}`;
      await writeFile(join(dir, `agora-daily-${stamp}.sql`), "-- diaria\n");
    }
    await mkdir(join(dir, "no-tocar"), { recursive: true });

    const removed = await pruneBackupDir(dir, now, INTERVAL_KEEP, DAILY_KEEP_DAYS);
    const left = (await readdir(dir)).filter((name) => name.endsWith(".sql")).sort();
    const intervals = left.filter((name) => name.startsWith("agora-interval-"));
    const dailies = left.filter((name) => name.startsWith("agora-daily-"));

    expect(removed.filter((name) => name.startsWith("agora-interval-"))).toHaveLength(12);
    expect(intervals).toHaveLength(48);
    expect(intervals[0]).toBe("agora-interval-20261201-000012.sql");
    expect(intervals.at(-1)).toBe("agora-interval-20261201-000059.sql");
    expect(dailies).toHaveLength(14);
    expect(dailies[0]).toBe("agora-daily-20261118.sql");
    expect(dailies.at(-1)).toBe("agora-daily-20261201.sql");
    expect(removed).toContain("agora-daily-20261117.sql");
    expect(removed).not.toContain("agora-daily-20261118.sql");
  });
});
