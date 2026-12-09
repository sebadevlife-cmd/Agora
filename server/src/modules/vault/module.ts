import { z } from "zod";
import { actorOf } from "../../lib/auth.ts";
import { badRequest, notFound } from "../../lib/errors.ts";
import { defineModule } from "../../lib/module.ts";
import { runtimeOf } from "../jobs/runtime.ts";
import { CONNECTOR_CATALOG, connectorState } from "./connectors.ts";
import { SECRET_NAME, Vault } from "./service.ts";

const nameParams = z.object({ name: z.string() });
const putBody = z.object({
  value: z.string().min(1).max(16_384),
  description: z.string().max(300).optional()
});

const vaults = new WeakMap<object, Vault>();

/** Bóveda de la instancia de la app (una por runtime). */
export function vaultOf(runtime: { env: ConstructorParameters<typeof Vault>[0] }): Vault {
  let vault = vaults.get(runtime);
  if (!vault) {
    vault = new Vault(runtime.env);
    vaults.set(runtime, vault);
  }
  return vault;
}

export default defineModule({
  name: "vault",
  order: 105,
  routes(api, ctx) {
    const vault = vaultOf(runtimeOf(ctx));
    const parseName = (params: unknown) => {
      const { name } = nameParams.parse(params);
      if (!SECRET_NAME.test(name)) throw notFound("No encontramos ese secreto.");
      return name;
    };

    api.get("/secrets", async (request) => ({ secrets: await vault.list(ctx.db, actorOf(request)) }));

    api.get("/connectors", async (request) => {
      const secrets = await vault.list(ctx.db, actorOf(request));
      const present = new Set(secrets.map((secret) => secret.name));
      return {
        connectors: CONNECTOR_CATALOG.map((item) => {
          const fields = item.fields.map((field) => ({ ...field, saved: present.has(field.name) }));
          return { ...item, fields, status: connectorState(fields.filter((field) => field.saved).length) };
        })
      };
    });

    api.put("/secrets/:name", async (request, reply) => {
      const { name } = nameParams.parse(request.params);
      if (!SECRET_NAME.test(name)) {
        throw badRequest("invalid_secret_name", "Usá un nombre en minúsculas, con números, puntos, guiones o guiones bajos.");
      }
      const body = putBody.parse(request.body);
      const result = await vault.put(ctx.db, actorOf(request), name, body.value, body.description);
      return reply.status(result.created ? 201 : 200).send({ secret: result.secret });
    });

    api.delete("/secrets/:name", async (request, reply) => {
      await vault.remove(ctx.db, actorOf(request), parseName(request.params));
      return reply.status(204).send();
    });
  }
});
