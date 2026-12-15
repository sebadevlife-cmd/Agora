import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { allSkillKeys } from "../modules/skills/assignments.ts";
import { parseSkillFile, SKILLS_DIR } from "../modules/skills/loader.ts";

const UPSTREAM = "https://github.com/wondelai/skills.git";

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function git(dir: string, ...args: string[]): string {
  return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
}

/** Copia las skills seleccionadas desde wondelai/skills y regenera manifest.json. */
async function main() {
  const keys = allSkillKeys();
  let source = arg("--from");
  let temp: string | null = null;
  if (!source) {
    temp = await mkdtemp(join(tmpdir(), "wondelai-skills-"));
    execFileSync("git", ["clone", "--depth", "1", UPSTREAM, temp], { stdio: "inherit" });
    const ref = arg("--ref");
    if (ref) {
      execFileSync("git", ["-C", temp, "fetch", "--depth", "1", "origin", ref], { stdio: "inherit" });
      execFileSync("git", ["-C", temp, "checkout", "--detach", "FETCH_HEAD"], { stdio: "inherit" });
    }
    source = temp;
  }
  const commit = arg("--ref") ?? (() => {
    try { return git(source!, "rev-parse", "HEAD"); } catch { return "unknown"; }
  })();

  await mkdir(SKILLS_DIR, { recursive: true });
  for (const entry of await readdir(SKILLS_DIR, { withFileTypes: true })) {
    if (entry.isDirectory() && !keys.includes(entry.name)) {
      await rm(join(SKILLS_DIR, entry.name), { recursive: true, force: true });
    }
  }
  const skills: Array<{ key: string; version: string; description: string }> = [];
  for (const key of keys) {
    const from = resolve(source, key);
    await rm(join(SKILLS_DIR, key), { recursive: true, force: true });
    await cp(from, join(SKILLS_DIR, key), { recursive: true });
    const entry = parseSkillFile(await readFile(join(SKILLS_DIR, key, "SKILL.md"), "utf8"), key);
    skills.push({ key, version: entry.version, description: entry.description });
  }
  const license = resolve(source, "LICENSE");
  try { await cp(license, join(SKILLS_DIR, "LICENSE")); } catch { /* sin licencia en el origen */ }
  await writeFile(join(SKILLS_DIR, "manifest.json"), `${JSON.stringify({
    source: UPSTREAM, commit, generatedAt: new Date().toISOString(), skills
  }, null, 2)}\n`);
  console.log(`Skills sincronizadas: ${skills.length} (commit ${commit}).`);
  if (temp) await rm(temp, { recursive: true, force: true });
}

await main();
