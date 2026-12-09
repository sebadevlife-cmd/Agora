import { z } from "zod";
import { actorOf } from "../../lib/auth.ts";
import { defineModule } from "../../lib/module.ts";
import * as service from "./service.ts";

const querySchema = z.object({ locale: z.enum(["es", "en"]).optional() });

export default defineModule({
  name: "i18n",
  order: 12,
  async routes(api, ctx) {
    await service.ensureCopy(ctx.db);

    api.get("/ui-copy", { config: { public: true } }, async (request) => {
      const query = querySchema.parse(request.query ?? {});
      let locale = query.locale;
      if (!locale && request.auth) {
        const [row] = await ctx.db.query<{ locale: string }>("SELECT locale FROM app_user WHERE id = $1", [request.auth.userId]);
        locale = service.asLocale(row?.locale);
      }
      const chosen = locale ?? "es";
      return { locale: chosen, strings: await service.stringsFor(ctx.db, chosen) };
    });

    api.get("/agent-templates", async (request) => {
      const query = querySchema.parse(request.query ?? {});
      const [row] = await ctx.db.query<{ locale: string }>("SELECT locale FROM app_user WHERE id = $1", [request.auth!.userId]);
      const locale = query.locale ?? service.asLocale(row?.locale);
      return { locale, templates: await service.localizedTemplates(ctx.db, locale) };
    });

    api.put("/account/locale", async (request) => {
      const { locale } = service.localeSchema.parse(request.body ?? {});
      await service.setLocale(ctx.db, actorOf(request), locale);
      return { locale, strings: await service.stringsFor(ctx.db, locale) };
    });
  }
});
