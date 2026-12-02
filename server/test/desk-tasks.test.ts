import { describe, expect, it } from "vitest";
import { asksToCompleteTask, completionLines, deskTasks, tasksToClose } from "../src/modules/agents/desk-tasks.ts";

describe("cierre de tareas de la mesa", () => {
  it("reconoce el pedido de marcar la tarea completa", () => {
    expect(asksToCompleteTask("marcala completa")).toBe(true);
    expect(asksToCompleteTask("Perfecto, marco la tarea como completa.")).toBe(false);
  });

  it("cierra la tarea en curso y la hija que el tablero muestra abierta", () => {
    const tasks = deskTasks([
      { text: "El typecheck sigue con errores y falla soul.test.ts. Estamos corrigiendo." },
      { text: "Tarea: Modificar los archivos con errores de TypeScript y las aserciones de test/soul.test.ts — listo" }
    ]);
    const closing = tasksToClose(tasks);
    expect(closing.map((task) => task.text)).toEqual([
      "Corregir los errores de typecheck",
      "Corregir la prueba de soul.test.ts"
    ]);
    expect(completionLines(closing)).toEqual([
      "Tarea: Corregir los errores de typecheck — listo",
      "Tarea: Corregir la prueba de soul.test.ts — listo"
    ]);
  });
});
