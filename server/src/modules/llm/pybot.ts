import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";

const here = path.dirname(fileURLToPath(import.meta.url));
const venvPython = path.resolve(here, "../../../.data/pybot-venv/Scripts/python.exe");
const worker = path.resolve(here, "pybot_worker.py");

// En los tests (Vitest) no se usa el venv local de .data/: si existe en una máquina, cambia el
// resultado de la cascada y los tests dejan de ser reproducibles. PYBOT_PYTHON sigue mandando.
const pythonBin = () => process.env.PYBOT_PYTHON || (!process.env.VITEST && existsSync(venvPython) ? venvPython : "");

let child: ChildProcessWithoutNullStreams | null = null;
const pending: Array<(text: string | null) => void> = [];

function failAll() {
  const waiting = pending.splice(0);
  for (const done of waiting) done(null);
  child = null;
}

function ensure(): ChildProcessWithoutNullStreams | null {
  if (child) return child;
  const python = pythonBin();
  if (!python || !existsSync(worker)) return null;
  const proc = spawn(python, ["-u", worker], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  child = proc;
  proc.stderr.on("data", (chunk: Buffer) => {
    const line = chunk.toString().trim();
    if (line) console.error(`[pybot] ${line.slice(0, 300)}`);
  });
  proc.on("exit", failAll);
  proc.on("error", failAll);
  createInterface({ input: proc.stdout }).on("line", (line) => {
    const done = pending.shift();
    if (!done) return;
    try {
      const parsed = JSON.parse(line) as { text?: unknown };
      done(typeof parsed.text === "string" && parsed.text.trim() ? parsed.text.trim() : null);
    } catch {
      done(null);
    }
  });
  return proc;
}

/** Una respuesta de Pybot. El proceso queda cargado para la próxima. */
export function askPybot(text: string): Promise<string | null> {
  const proc = ensure();
  if (!proc) return Promise.resolve(null);
  const clipped = text.replace(/\s+/g, " ").trim().slice(0, 2000) || "Hola";
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      const index = pending.indexOf(finish);
      if (index >= 0) pending.splice(index, 1);
      finish(null);
    }, 90_000);
    pending.push(finish);
    proc.stdin.write(`${JSON.stringify({ text: clipped })}\n`);
  });
}
