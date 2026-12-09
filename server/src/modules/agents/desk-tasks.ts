const fold = (text: string) => text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");

/** La persona pide cerrar la tarea que la mesa muestra en curso. */
export function asksToCompleteTask(text: string): boolean {
  const folded = fold(text).trim();
  if (!folded || folded.length > 400) return false;
  if (/^(marca|cerra|completa|da)(la|lo)?\b/.test(folded) && /\b(complet|listo|lista|terminad|hech|tarea)/.test(folded)) return true;
  if (/\b(marca|cerra|completa) la tarea\b/.test(folded) && /\b(complet|listo|lista|terminad|hech)/.test(folded)) return true;
  return /\bno hace falta nada mas\b/.test(folded) && /\b(arregl|funcionando|complet|listo)\b/.test(folded);
}

export interface DeskTask {
  text: string;
  stem: string;
  status: "pendiente" | "en curso" | "listo" | "bloqueado";
}

const STATUS = /\s+[-—–]\s+(pendiente|en curso|en revision|listo|hecho|bloqueado|bloqueada)\b/i;

export function taskStem(text: string): string {
  return fold(text).replace(/\s+[-—–]\s+(pendiente|en curso|en revision|listo|hecho|bloqueado|bloqueada)\b.*$/, "").replace(/\s+@[\w.-]+/g, "").trim();
}

function taskStatus(text: string): DeskTask["status"] | "" {
  const hit = fold(text).match(/\s+[-—–]\s+(pendiente|en curso|en revision|listo|hecho|bloqueado|bloqueada)\b/);
  if (!hit?.[1]) return "";
  if (hit[1] === "listo" || hit[1] === "hecho") return "listo";
  if (hit[1].startsWith("bloquead")) return "bloqueado";
  if (hit[1] === "pendiente") return "pendiente";
  return "en curso";
}

/**
 * Misma lectura que la mesa (dist/workspace.js extractMinutes): líneas «Tarea:»
 * y los huecos de typecheck / soul.test que el tablero muestra aunque nadie los haya escrito.
 */
export function deskTasks(messages: Array<{ text?: string }>): DeskTask[] {
  const tasks: DeskTask[] = [];
  const push = (text: string, status: DeskTask["status"] | "", onlyUpdate = false) => {
    const clean = String(text).replace(/\*\*/g, "").replace(/[_*`]/g, "").replace(/\s+/g, " ").trim();
    if (clean.length < 8 || clean.length > 220) return;
    const stem = taskStem(clean);
    const next = status || taskStatus(clean) || "pendiente";
    const prior = tasks.findIndex((item) => item.stem && (item.stem === stem || (stem.length > 18 && (item.stem.includes(stem) || stem.includes(item.stem)))));
    if (prior < 0 && onlyUpdate) return;
    if (prior >= 0) {
      const previous = tasks[prior]!;
      tasks[prior] = {
        text: clean,
        stem,
        status: next === "pendiente" && previous.status !== "pendiente" ? previous.status : next
      };
      return;
    }
    if (tasks.length >= 24) return;
    tasks.push({ text: clean, stem, status: next });
  };

  for (const message of messages) {
    for (const line of String(message.text ?? "").split("\n")) {
      const labeled = line.match(/^\s*(?:[-*]\s*)?(?:\*\*)?(decisi[oó]n|acuerdo|tarea|acci[oó]n|avance)(?:\*\*)?\s*:\s*(.+)$/i);
      if (!labeled) continue;
      if (/^avance/i.test(labeled[1]!)) {
        push(labeled[2]!, taskStatus(labeled[2]!) || (/bloquead|no pude/i.test(labeled[2]!) ? "bloqueado" : /implement|quedo|listo|registre|verificad/i.test(fold(labeled[2]!)) ? "listo" : "en curso"), true);
        continue;
      }
      if (/^(tarea|acci)/i.test(labeled[1]!)) push(labeled[2]!, taskStatus(labeled[2]!));
    }
  }

  const checks = { typecheck: "" as "" | "fail" | "ok", soul: "" as "" | "fail" | "ok" };
  let fixing = false;
  for (const message of messages) {
    const folded = fold(message.text ?? "");
    const fail = /error|fall|discrepan|no paso|pendient|sigue dando|sigue fall/.test(folded);
    const ok = /codigo 0|en verde|ya paso|pasaron/.test(folded) && !/no paso|no pasaron|sigue/.test(folded);
    if (/typecheck|typescript/.test(folded)) checks.typecheck = fail ? "fail" : ok ? "ok" : checks.typecheck;
    if (/soul\.test|prueba de indice|prueba de soul|test de soul/.test(folded)) checks.soul = fail ? "fail" : ok ? "ok" : checks.soul;
    if (/ajust|corrig|revis/.test(folded)) fixing = true;
  }
  const gap = (text: string, status: DeskTask["status"]) => {
    const stem = taskStem(text);
    if (tasks.some((item) => item.stem && (item.stem === stem || item.stem.includes(stem) || stem.includes(item.stem)))) return;
    tasks.push({ text, stem, status });
  };
  const gapStatus: DeskTask["status"] = fixing ? "en curso" : "pendiente";
  if (checks.typecheck === "fail") gap("Corregir los errores de typecheck", gapStatus);
  if (checks.soul === "fail") gap("Corregir la prueba de soul.test.ts", gapStatus);
  return tasks;
}

/** La tarea en curso y, si la mesa la muestra anidada, la hija que sigue abierta. */
export function tasksToClose(tasks: DeskTask[]): DeskTask[] {
  const open = tasks.filter((task) => task.status === "en curso");
  return open.length ? open : tasks.filter((task) => task.status === "pendiente").slice(0, 1);
}

export function completionLines(tasks: DeskTask[]): string[] {
  return tasks.map((task) => `Tarea: ${task.text.replace(STATUS, "").trim()} — listo`);
}
