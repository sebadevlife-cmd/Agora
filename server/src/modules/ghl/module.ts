import { z } from "zod";
import { requireAuth, actorOf } from "../../lib/auth.ts";
import { requireRoomAccess } from "../../lib/access.ts";
import { AppError, conflict, forbidden, notFound } from "../../lib/errors.ts";
import { defineModule } from "../../lib/module.ts";
import type { Queryable } from "../../lib/db.ts";
import { registerContextProvider } from "../agents/context.ts";
import { status as whatsappStatus } from "../whatsapp/link.ts";
import { newId } from "../../lib/ids.ts";
import { masterKey, seal, open } from "../vault/crypto.ts";
import { runtimeOf } from "../jobs/runtime.ts";
import { findContact, ghlRequest, verifyLocation } from "./client.ts";
import "./tools.ts";

const connection = z.object({ locationId: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/), token: z.string().trim().min(8).max(4096) }).strict();
const contact = z.object({ name: z.string().trim().min(1).max(160), email: z.string().trim().email().max(254) }).strict();
const roomParams = z.object({roomId:z.string().uuid()});
const proposalParams = roomParams.extend({id:z.string().uuid()});
const base = "/rooms/:roomId/ghl";
type Connection = { location_id:string; generation:string; token_ciphertext:string };
async function roomAccount(db: Queryable, orgId: string) {
  const [account] = await db.query<{ location_id: string; checked_at: Date; issue: string | null }>(
    "SELECT location_id,checked_at,issue FROM ghl_connection WHERE org_id=$1", [orgId]);
  return account ?? null;
}

registerContextProvider({
  name: "ghl-account",
  async provide({ db, actor, room }) {
    const account = await roomAccount(db, actor.orgId);
    const status = !account ? "Sin subcuenta GHL vinculada en Ágora para esta organización."
      : account.issue ? "La organización tiene una subcuenta GHL vinculada con una incidencia registrada."
      : `La organización tiene una subcuenta GHL vinculada y visible en esta sala. Última verificación registrada de consulta de contactos por correo: ${new Date(account.checked_at).toISOString()}.`;
    const wa = whatsappStatus(room.id);
    return {
      key: "ghl-account", title: "Estado actual de GHL y WhatsApp en Ágora",
      content: [
        status,
        "La conexión pertenece a la organización. La verificación de contactos por correo la hace el servidor. Ningún agente, incluido Tomás, dispone en este chat de una herramienta GHL para buscar un contacto por teléfono o verificar un número emisor. Derivar el pedido a otro agente no habilita esas operaciones.",
        "Si la persona sólo aporta el número, reconocé el dato como aportado en la conversación. Sólo afirmá que quedó guardado, verificado o derivado cuando haya un resultado de esa operación.",
        "El panel GHL permite preparar en la sala una propuesta de contacto con nombre y correo para aprobación humana.",
        "Vincular números de WhatsApp Business y lanzar campañas desde GHL son operaciones fuera del alcance de este conector. El estado del canal de WhatsApp dentro de GHL es desconocido.",
        `WhatsApp propio de la sala (independiente de GHL): ${wa.status === "connected" ? "conectado" : wa.saved ? "sesión guardada, sin conexión activa confirmada" : "sin conexión activa confirmada"}.`,
        "Para describir las conexiones usá este estado actual. Una capacidad del panel no concede por sí misma una herramienta al agente."
      ].join("\n")
    };
  }
});
const cardFields = `id,name,email,location_id,created_at,expires_at,decided_at,external_id,issue,
  CASE WHEN status='pending' AND expires_at<=now() THEN 'expired'
       WHEN status='pending' AND NOT EXISTS (SELECT 1 FROM ghl_connection c WHERE c.org_id=ghl_contact_proposal.org_id AND c.generation=ghl_contact_proposal.generation)
         THEN 'cancelled' ELSE status END AS status`;

export default defineModule({
  name: "ghl",
  routes(api, ctx) {
    const db = ctx.db;
    const env = runtimeOf(ctx).env;
    const key = () => masterKey(env.vaultMasterKey,env.production);
    const secretName = (id:string) => "ghl." + id;
    api.post("/ghl/connect", async req => {
      const auth = requireAuth(req);
      if (auth.orgRole !== "admin" || auth.principal.type !== "human") throw forbidden();
      const {locationId,token} = connection.parse(req.body);
      await verifyLocation(token,locationId);
      await findContact(token,locationId,"agora-capability-check@example.invalid");
      const ciphertext = seal(key(),auth.orgId,secretName(locationId),token);
      try {
        await db.query(`INSERT INTO ghl_connection(org_id,location_id,generation,token_ciphertext) VALUES ($1,$2,$3,$4)
          ON CONFLICT(org_id) DO UPDATE SET location_id=excluded.location_id,generation=excluded.generation,
          token_ciphertext=excluded.token_ciphertext,checked_at=now(),issue=NULL`,[auth.orgId,locationId,newId(),ciphertext]);
      } catch (e) {
        if ((e as {code?:string}).code === "23505") throw conflict("ghl_binding","No se puede asociar esta subcuenta.");
        throw e;
      }
      return {connected:true};
    });
    api.post("/ghl/disconnect",async req => {
      const auth = requireAuth(req);
      if (auth.orgRole !== "admin" || auth.principal.type !== "human") throw forbidden();
      await db.query("DELETE FROM ghl_connection WHERE org_id=$1",[auth.orgId]);
      return {connected:false};
    });
    api.get(base,async req => {
      const actor=actorOf(req), {roomId}=roomParams.parse(req.params);
      await requireRoomAccess(db,actor,roomId);
      const account=await roomAccount(db,actor.orgId);
      const cards=await db.query(`SELECT ${cardFields} FROM ghl_contact_proposal WHERE room_id=$1 AND org_id=$2 ORDER BY created_at DESC LIMIT 100`,[roomId,actor.orgId]);
      return {account:account || null,cards};
    });
    api.post(base+"/contacts",async req => {
      const actor=actorOf(req), {roomId}=roomParams.parse(req.params);
      await requireRoomAccess(db,actor,roomId,"write");
      const {name,email}=contact.parse(req.body);
      const [card]=await db.query(`INSERT INTO ghl_contact_proposal(id,org_id,room_id,location_id,generation,name,email,created_by)
        SELECT $1,org_id,$2,location_id,generation,$3,$4,$5 FROM ghl_connection WHERE org_id=$6 RETURNING id`,
        [newId(),roomId,name,email,actor.principal.id,actor.orgId]);
      if (!card) throw conflict("ghl_disconnected","Conectá primero una subcuenta.");
      return card;
    });
    api.post(base+"/contacts/:id/reconcile",async req => {
      const actor=actorOf(req), {roomId,id}=proposalParams.parse(req.params);
      const {role}=await requireRoomAccess(db,actor,roomId,"write");
      if (actor.principal.type !== "human" || !["owner","editor"].includes(role)) throw forbidden();
      const [row]=await db.query<Connection & {email:string}>(`SELECT c.*, p.email FROM ghl_contact_proposal p
        JOIN ghl_connection c ON c.org_id=p.org_id AND c.location_id=p.location_id
        WHERE p.id=$1 AND p.org_id=$2 AND p.room_id=$3 AND p.status='unknown'`,[id,actor.orgId,roomId]);
      if (!row) throw notFound();
      const token=open(key(),actor.orgId,secretName(row.location_id),row.token_ciphertext);
      const externalId=await findContact(token,row.location_id,row.email);
      if (!externalId) throw conflict("ghl_unknown","Todavía no aparece un contacto con ese correo. Revisá la subcuenta.");
      await db.query("UPDATE ghl_contact_proposal SET status='matched',external_id=$2,issue=NULL WHERE id=$1 AND status='unknown'",[id,externalId]);
      return {status:"matched",externalId};
    });
    api.post(base+"/contacts/:id/decision",async req => {
      const actor=actorOf(req), {roomId,id}=proposalParams.parse(req.params);
      const {approve}=z.object({approve:z.boolean()}).strict().parse(req.body);
      if (actor.principal.type !== "human") throw forbidden();
      const params=[id,roomId,actor.orgId,actor.principal.id];
      const claim=await db.tx(async q => {
        const {role}=await requireRoomAccess(q,actor,roomId,"write");
        if (role !== "owner" && role !== "editor") throw forbidden();
        const [card]=await q.query<{name:string;email:string;status:string;generation:string;valid:boolean}>(
          "SELECT *,expires_at>now() AS valid FROM ghl_contact_proposal WHERE id=$1 AND room_id=$2 AND org_id=$3 FOR UPDATE",params.slice(0,3));
        if (!card) throw notFound();
        if (card.status !== "pending" || !card.valid) throw conflict("ghl_stale","Esta propuesta ya venció o fue resuelta.");
        if (!approve) {
          await q.query("UPDATE ghl_contact_proposal SET status='cancelled',decided_by=$4,decided_at=now() WHERE id=$1 AND room_id=$2 AND org_id=$3",params);
          return null;
        }
        const [account]=await q.query<Connection>("SELECT * FROM ghl_connection WHERE org_id=$1 AND generation=$2 FOR SHARE",[actor.orgId,card.generation]);
        if (!account) throw conflict("ghl_changed","Cambió la conexión. Prepará otra propuesta.");
        try {
          await q.query("UPDATE ghl_contact_proposal SET status='unknown',decided_by=$4,decided_at=now() WHERE id=$1 AND room_id=$2 AND org_id=$3",params);
        } catch(e) {
          if ((e as {code?:string}).code==="23505") throw conflict("ghl_duplicate","Ya existe un alta o una operación por conciliar para ese correo.");
          throw e;
        }
        return {card,account};
      });
      if (!claim) return {status:"cancelled"};
      const {card,account}=claim;
      const locationId=account.location_id;
      let sent=false;
      try {
        const token=open(key(),actor.orgId,secretName(locationId),account.token_ciphertext);
        if (await findContact(token,locationId,card.email)) throw conflict("ghl_exists","El contacto ya existe en GHL.");
        sent=true;
        const result=await ghlRequest(token,"/contacts/",{locationId,name:card.name,email:card.email});
        const parsed=z.object({contact:z.object({locationId:z.literal(locationId),id:z.string().min(1)})}).safeParse(result);
        if (!parsed.success)
          throw new AppError(502,"ghl_unknown","Verificá el resultado en GHL antes de repetir el alta.");
        const externalId=parsed.data.contact.id;
        await db.query("UPDATE ghl_contact_proposal SET status='created',external_id=$2 WHERE id=$1",[id,externalId]);
        return {status:"created",externalId};
      } catch(e) {
        const error=e instanceof AppError ? e : new AppError(502,"ghl_unknown","GHL no confirmó el resultado.");
        const status=sent && !/^ghl_(400|401|403|422|429)$/.test(error.code) ? "unknown" : "failed";
        await db.query("UPDATE ghl_contact_proposal SET status=$2,issue=$3 WHERE id=$1",[id,status,error.message]);
        if (["ghl_401","ghl_403"].includes(error.code))
          await db.query("UPDATE ghl_connection SET issue=$2,checked_at=now() WHERE generation=$1",[account.generation,error.message]);
        throw error;
      }
    });
  }
});
