import { z } from "zod";
import { requireHumanApproval } from "../../packs/ai-factory/mode.ts";
import { registerTool } from "../tools/registry.ts";
import {
  assertKnownHostsLines,
  assertReadOnlyCommand,
  getRegisteredHost,
  listRegisteredHosts,
  sshKeyscan,
  sshRunRegistered,
  SSH_ADDRESS,
  SSH_HOST_SLUG,
  SSH_SECRET,
  SSH_USER
} from "../superadmin/ssh-hosts.ts";

// Servidores SSH de la organización. El alta y la lectura están separadas de la
// Consola Superadmin: un servidor nuevo se registra desde cualquier sala con
// aprobación humana y la clave se carga en la bóveda (nunca en el chat).
// La tool de lectura sólo usa el usuario, la clave y la huella guardados en el
// registro: no acepta hosts ni claves inventadas por el modelo.

registerTool({
  id: "ssh.host_list",
  name: "Servidores SSH registrados",
  description:
    "Lista los servidores SSH registrados en la organización con su dirección, usuario, puerto, el nombre del secreto de la bóveda que usa cada uno y si la clave ya está cargada. No muestra valores.",
  category: "ssh",
  risk: "read",
  input: z.object({}).strict(),
  async handler(_input, ctx) {
    const hosts = await listRegisteredHosts(ctx.db, ctx.actor.orgId);
    const names = [...new Set(hosts.map((host) => host.secret))];
    const stored = names.length
      ? new Set((await ctx.db.query<{ name: string }>(
          "SELECT name FROM vault_secret WHERE org_id = $1 AND name = ANY($2::text[])",
          [ctx.actor.orgId, names]
        )).map((row) => row.name))
      : new Set<string>();
    const data = hosts.map((host) => ({
      host: host.id,
      label: host.label,
      address: host.address,
      port: host.port,
      user: host.user,
      secretName: host.secret,
      keyStored: stored.has(host.secret),
      enabled: host.enabled
    }));
    const missing = data.filter((host) => !host.keyStored).map((host) => host.secretName);
    return {
      data: { hosts: data },
      summary: hosts.length
        ? `${hosts.length} servidor(es) SSH registrado(s)${missing.length ? `; falta cargar la clave ${missing.join(", ")} en la bóveda` : ""}.`
        : "No hay servidores SSH registrados. Usá ssh.host_register para dar de alta uno."
    };
  }
});

registerTool({
  id: "ssh.host_register",
  name: "Registrar un servidor SSH",
  description:
    "Registra o actualiza un servidor SSH de la organización: identificador, dirección, usuario, puerto, huella del host (knownHosts; si falta se toma con ssh-keyscan) y el nombre del secreto de la bóveda que tendrá la clave privada. No recibe la clave: se carga en la bóveda. Requiere aprobación humana.",
  category: "ssh",
  risk: "write",
  defaultRequiresApproval: true,
  input: z.object({
    host: z.string().trim().regex(SSH_HOST_SLUG, "Usá minúsculas, números y guiones (por ejemplo odoo-ised)."),
    address: z.string().trim().regex(SSH_ADDRESS, "Dirección o nombre de host inválido."),
    user: z.string().trim().regex(SSH_USER, "Usuario SSH inválido."),
    port: z.number().int().min(1).max(65535).optional(),
    label: z.string().trim().max(120).optional(),
    secretName: z.string().trim().regex(SSH_SECRET, "El secreto debe empezar con ssh. (por ejemplo ssh.odoo_ised).").optional(),
    knownHosts: z.string().trim().max(4000).optional()
  }),
  async handler(input, ctx) {
    const { approvedBy } = await requireHumanApproval(ctx, "Registrar un servidor SSH");
    const port = input.port ?? 22;
    const secretName = input.secretName ?? `ssh.${input.host.replace(/-/g, "_")}`;
    const rawKnownHosts = input.knownHosts
      ? input.knownHosts
      : await sshKeyscan(input.address, port);
    const knownHosts = assertKnownHostsLines(input.address, port, rawKnownHosts);
    const [row] = await ctx.db.query<{ created: boolean }>(
      `INSERT INTO ssh_host (id, org_id, label, address, port, username, secret_name, known_hosts, created_by_type, created_by_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (org_id, id) DO UPDATE SET
         label = EXCLUDED.label, address = EXCLUDED.address, port = EXCLUDED.port, username = EXCLUDED.username,
         secret_name = EXCLUDED.secret_name, known_hosts = EXCLUDED.known_hosts, enabled = true, updated_at = now()
       RETURNING (xmax = 0) AS created`,
      [input.host, ctx.actor.orgId, input.label ?? "", input.address, port, input.user, secretName, knownHosts,
        ctx.actor.principal.type, ctx.actor.principal.id]
    );
    const created = Boolean(row?.created);
    return {
      data: {
        host: input.host, label: input.label ?? "", address: input.address, port, user: input.user,
        secretName, knownHosts, created, approvedBy
      },
      summary: `${created ? "Registré" : "Actualicé"} el servidor ${input.host} (${input.user}@${input.address}:${port}). ` +
        `La clave va en la bóveda como ${secretName}; después usá ssh.read.`
    };
  }
});

registerTool({
  id: "ssh.read",
  name: "Servidor: lectura por SSH",
  description:
    "Lee por SSH un servidor registrado (ssh.host_list) con una lectura simple de la lista permitida: df, free, uptime, ls, cat, tail, head, grep, ps, du, systemctl status, pm2 list, docker ps|logs|images|stats --no-stream, docker compose ps|logs, docker compose -f /root/odoo12/docker-compose.yml ps|logs, journalctl -u <unidad> -n <líneas>, nginx -T, apache2ctl -S y wp … get|list|version. No escribe, no encadena, no acepta -f/--follow, no lee archivos sensibles (claves, .env, historiales) y no acepta comando libre. Usa el usuario, la clave de la bóveda y la huella del registro.",
  category: "ssh",
  risk: "read",
  secrets: "registry",
  input: z.object({
    host: z.string().trim().regex(SSH_HOST_SLUG, "Usá el identificador del registro (ssh.host_list)."),
    command: z.string().trim().min(2).max(600)
  }),
  async handler(input, ctx) {
    const host = await getRegisteredHost(ctx.db, ctx.actor.orgId, input.host);
    const command = assertReadOnlyCommand(input.command);
    const result = await sshRunRegistered(ctx, host, command);
    const truncated = result.output.length > 20_000;
    const output = truncated
      ? `${result.output.slice(0, 20_000)}\n[Salida recortada a 20 000 caracteres; acotá con tail -n o head -n.]`
      : result.output;
    return {
      data: { ...result, output },
      summary: `${host.id} (${host.user}@${host.address}): código ${result.exitCode}. ${output.slice(0, 300).trim() || "sin salida"}`
    };
  }
});
