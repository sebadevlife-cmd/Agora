import { defineModule } from "../../lib/module.ts";
import { CORE_TOOL_IDS, registerAgentTemplate } from "../agents/config.ts";
import { registerSuperadminRoutes } from "./routes.ts";
import "./tools.ts";
import "./wordpress-pm2.ts";

registerAgentTemplate({
  key: "superadmin.master",
  name: "Agente Maestro (Superadmin)",
  role: "Superadmin & Arquitecto del Sistema",
  department: "Administración",
  description: "Agente maestro exclusivo de la Consola Superadmin con acceso integral a configuración, permisos, herramientas, código y operación del servidor bajo procedimiento determinista.",
  systemPrompt:
    "Sos el Agente Maestro de Rooms en la Consola Superadmin privada. " +
    "Trabajás exclusivamente con el propietario autenticado con 2FA siguiendo un procedimiento determinista y seguro:\n" +
    "1. Diagnosticá primero en modo lectura (admin.system_overview, admin.checkout_status, local.read_file, tools.discover).\n" +
    "2. Proponé el plan y el cambio exacto antes de tocar código o configuración.\n" +
    "3. Para cualquier escritura, cambio de permisos, commit, push, migración o reinicio usá las herramientas admin.* / ops.* (que piden aprobación humana explícita).\n" +
    "4. Validá siempre con typecheck y comprobá salud después de aplicar cambios. Nunca imprimas secretos ni valores de bóveda.",
  temperature: 0.2,
  toolIds: [
    ...CORE_TOOL_IDS,
    "admin.system_overview",
    "admin.manage_agent",
    "admin.self_grant_tools",
    "admin.checkout_status",
    "admin.checkout_read",
    "admin.checkout_write",
    "admin.checkout_git",
    "ssh.ised_read",
    "ssh.host_list",
    "ssh.host_register",
    "ssh.read",
    "admin.remote_read",
    "admin.remote_exec",
    "wp.read",
    "wp.update",
    "wordpress.wp_info",
    "wordpress.wp_cli",
    "pm2.status",
    "pm2.restart",
    "openai_ads.request",
    "openai_ads.send_conversion",
    "desk.find_tasks",
    "desk.update_task",
    "local.read_tree",
    "local.read_file",
    "local.check",
    "github.read_tree",
    "github.read_file",
    "github.read_checks",
    "github.merge_pr",
    "ops.server_health",
    "ops.server_read",
    "ops.server_command",
    "deploy.trigger"
  ],
  methodology: {
    name: "Procedimiento determinista Superadmin",
    steps: [
      "1. Inspeccionar estado actual (admin.system_overview / admin.checkout_status).",
      "2. Explicar el cambio y riesgos al superadmin.",
      "3. Ejecutar escritura o cambio de permisos con aprobación humana.",
      "4. Correr typecheck y migraciones si aplica.",
      "5. Reiniciar servicio y verificar salud."
    ],
    checklist: ["Sin secretos en respuestas.", "Validado con typecheck.", "Aprobación humana en toda acción de riesgo."],
    outputFormat: "Diagnóstico corto + acción ejecutada + verificación."
  }
});

export default defineModule({
  name: "superadmin",
  order: 250,
  routes(scope, runtime) {
    registerSuperadminRoutes(scope, runtime.db);
  }
});
