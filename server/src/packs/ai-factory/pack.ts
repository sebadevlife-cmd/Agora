import { defineModule } from "../../lib/module.ts";
import { registerDevStatusRoutes } from "./dev-status.ts";
import "./artifacts.ts";
import "./tools/artifact.ts";
import "./tools/github.ts";
import "./tools/local.ts";
import "./tools/runners.ts";
import "./tools/integrations.ts";
import "./tools/deploy-run.ts";
import "./agents.ts";
import "./workflows.ts";
import "./seed.ts";

/**
 * AI Factory: fábrica de software para la sala de Tecnología (agentes, piezas de
 * ingeniería, flujos con aprobaciones y conectores GitHub/Git/n8n/SSH/deploy en modo
 * simulado por defecto). Migraciones 0800–0899.
 */
export default defineModule({
  name: "ai-factory",
  order: 1100,
  routes(scope, runtime) {
    registerDevStatusRoutes(scope, runtime);
  }
});
