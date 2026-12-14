import { beforeEach, describe, expect, it } from "vitest";
import { activityDetail, activityPhrase, resetActivityForTests } from "../src/modules/agents/activity.ts";

const RESULT_WORDS = /\b(listo|lista|terminad[oa]|completad[oa]|encontr[ée]|encontró|logr[ée]|consegu[íi])\b/i;
const TOOLS = [
  "github.read_tree", "github.read_file", "github.read_checks", "github.comment", "github.merge_pr",
  "github.commit_files", "github.create_branch", "github.open_pr", "git.read_repo", "git.push_branch",
  "ops.server_read", "ops.server_health", "ops.server_command", "ops.deploy", "deploy.trigger",
  "local.read_tree", "local.read_file", "local.check", "sandbox.run", "sast.scan",
  "artifact.propose_revision", "desk.add_task", "desk.update_task", "memory.write", "memory.read",
  "memory.list", "room.post_message", "whatsapp.send_text", "legal.draft_review", "zap.desconocida"
];

beforeEach(() => resetActivityForTests());

describe("frases de actividad", () => {
  it("mapea cada herramienta a una frase de su acción", () => {
    expect(activityPhrase({ jobId: "mapa-1", tool: "github.read_file", args: { path: "server/src/app.ts" } }))
      .toMatch(/server\/src\/app\.ts|archivo|código/i);
    expect(activityPhrase({ jobId: "mapa-2", tool: "ops.server_read" })).toMatch(/servidor/i);
    expect(activityPhrase({ jobId: "mapa-3", tool: "local.check" })).toMatch(/pruebas|compile|typecheck/i);
    expect(activityPhrase({ jobId: "mapa-4", tool: "desk.update_task" })).toMatch(/tarea|mesa/i);
    expect(activityPhrase({ jobId: "mapa-5", tool: "github.commit_files" })).toMatch(/parche|commit|cambio/i);
  });

  it("rota sin repetir la última frase del mismo trabajo", () => {
    const seen: string[] = [];
    for (let i = 0; i < 8; i += 1) {
      seen.push(activityPhrase({ jobId: "rotacion", tool: "ops.server_read", args: { host: "116.203.134.115" } }));
    }
    for (let i = 1; i < seen.length; i += 1) expect(seen[i]).not.toBe(seen[i - 1]);
    expect(new Set(seen).size).toBeGreaterThan(2);
  });

  it("usa un fallback concreto para una herramienta desconocida", () => {
    const phrase = activityPhrase({ jobId: "fallback", tool: "zap.desconocida" });
    expect(phrase).toMatch(/Revisando|Mirando|Preparando/i);
    expect(phrase).not.toMatch(/pensando/i);
  });

  it("ninguna frase afirma un resultado", () => {
    for (const tool of TOOLS) {
      for (let i = 0; i < 10; i += 1) {
        const phrase = activityPhrase({ jobId: `honesto-${tool}-${i % 3}`, tool, args: { path: "server/src/app.ts" } });
        expect(phrase, `${tool}: ${phrase}`).not.toMatch(RESULT_WORDS);
        expect(phrase).not.toMatch(/pensando/i);
      }
    }
    for (const phase of ["context", "thinking", "writing", "closing", "server", "discovery", "inventory"]) {
      for (let i = 0; i < 6; i += 1) {
        expect(activityPhrase({ jobId: `fase-${phase}`, phase })).not.toMatch(RESULT_WORDS);
      }
    }
    for (let i = 0; i < 6; i += 1) {
      expect(activityPhrase({ jobId: "reintento", tool: "github.read_file", retrying: true })).not.toMatch(RESULT_WORDS);
    }
  });

  it("no copia contenido ni credenciales a la frase", () => {
    expect(activityDetail({ path: "server/src/app.ts", content: "CLAVE-SECRETA", password: "otra" }))
      .toBe("server/src/app.ts");
    const phrase = activityPhrase({
      jobId: "sensible", tool: "github.read_file",
      args: { path: "server/src/app.ts", content: "CLAVE-SECRETA", token: "ghp_secreto" }
    });
    expect(phrase).not.toContain("CLAVE-SECRETA");
    expect(phrase).not.toContain("ghp_secreto");
  });
});
