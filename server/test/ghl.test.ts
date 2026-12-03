import { afterAll, beforeAll, afterEach, describe, expect, it, vi } from "vitest";
import { createTestContext, type ApiClient, type TestContext } from "./helpers.ts";
import { requireRoomAccess } from "../src/lib/access.ts";
import { loadAgentConfig } from "../src/modules/agents/config.ts";
import { buildContext } from "../src/modules/agents/context.ts";

let t:TestContext, admin:ApiClient, other:ApiClient, member:ApiClient, base:string;
const account = { locationId:"pilot01", token:"fixture-private-token" };
const person = {name:"Luz",email:"luz@example.invalid"};
function fixture(status=201) {
  return vi.spyOn(globalThis,"fetch").mockImplementation(async (input,init) => {
    const url=new URL(String(input));
    expect(url.origin).toBe("https://services.leadconnectorhq.com");
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer "+account.token);
    if(url.pathname.startsWith("/locations/")) return Response.json({location:{id:account.locationId}});
    if(url.pathname==="/contacts/lookup") return Response.json({contacts:[]});
    expect(url.pathname).toBe("/contacts/");
    expect(JSON.parse(String(init?.body))).toEqual({...person,locationId:account.locationId});
    return Response.json({contact:{id:"contact01",locationId:account.locationId}},{status});
  });
}
beforeAll(async()=>{
  t=await createTestContext();
  admin=t.as(await t.login("seba"));
  other=t.as(await t.login("ana"));
  member=t.as(await t.login("julia"));
  base="/rooms/"+t.seed.rooms.forma+"/ghl";
});
afterAll(async()=>{ await t?.close(); });
afterEach(()=>vi.restoreAllMocks());

describe("GHL en una sala",()=>{
  it("Inés recibe el estado de la subcuenta de Marketing incluso en un seguimiento sin mencionar GHL", async () => {
    const actor = t.actor("ines");
    const { room, role } = await requireRoomAccess(t.db, actor, t.seed.rooms.marketing!);
    const resolved = (await loadAgentConfig(t.db, actor.orgId, room.id, actor.principal.id, "rules"))!;
    const context = async () => (await buildContext({ db: t.db, actor, room, role, agent: resolved.agent,
      config: resolved.config, instruction: "¿Podés hacerlo?", sourceMessage: null
    })).find(section => section.key === "ghl-account")?.content;
    expect(await context()).toContain("Sin subcuenta");
    fixture();
    expect((await admin.post("/ghl/connect",account)).statusCode).toBe(200);
    const result = await context();
    expect(result).toContain("subcuenta GHL vinculada y visible en esta sala");
    expect(result).toContain("consulta de contactos");
    expect(result).toContain("consulta de contactos por correo");
    expect(result).toContain("La conexión pertenece a la organización");
    expect(result).toContain("incluido Tomás");
    expect(result).toContain("El estado del canal de WhatsApp dentro de GHL es desconocido");
    expect(result).not.toContain(account.token);
    expect(result).not.toContain(account.locationId);
    await admin.post("/ghl/disconnect");
    expect(await context()).toContain("Sin subcuenta");
  });
  it("verifica la cuenta, cifra el token y exige membresía y aprobación exacta",async()=>{
    const calls=fixture();
    expect((await member.post("/ghl/connect",account)).statusCode).toBe(403);
    expect((await admin.post("/ghl/connect",{...account,locationId:"otra"})).statusCode).toBe(502);
    expect((await admin.post("/ghl/connect",account)).statusCode).toBe(200);
    expect((await other.get(base)).statusCode).toBe(404);
    const [row]=await t.db.query("SELECT token_ciphertext FROM ghl_connection");
    expect(row?.token_ciphertext).not.toContain(account.token);
    const proposal=await admin.post(base+"/contacts",person);
    expect(proposal.statusCode).toBe(200);
    const url=base+"/contacts/"+proposal.json().id+"/decision";
    expect((await admin.post(url,{approve:true,email:"otro@example.invalid"})).statusCode).toBe(400);
    expect(calls.mock.calls.filter(([,init])=>init?.method==="POST")).toHaveLength(0);
    const results=await Promise.all([admin.post(url,{approve:true}),admin.post(url,{approve:true})]);
    expect(results.map(x=>x.statusCode).sort()).toEqual([200,409]);
    expect(calls.mock.calls.filter(([,init])=>init?.method==="POST")).toHaveLength(1);
    expect((await admin.get(base)).json().cards[0]).toMatchObject({status:"created",external_id:"contact01"});
  });
  it("invalida las propuestas al rotar credenciales o vencer",async()=>{
    fixture();
    const card=(await admin.post(base+"/contacts",person)).json();
    await admin.post("/ghl/connect",account);
    expect((await admin.post(base+"/contacts/"+card.id+"/decision",{approve:true})).statusCode).toBe(409);
    const next=(await admin.post(base+"/contacts",person)).json();
    await t.db.query("UPDATE ghl_contact_proposal SET expires_at=now() WHERE id=$1",[next.id]);
    expect((await admin.post(base+"/contacts/"+next.id+"/decision",{approve:true})).statusCode).toBe(409);
  });
  it("ante una respuesta incierta consulta el contacto sin repetir el POST",async()=>{
    fixture();
    await admin.post("/ghl/connect",account);
    const email="otra@example.invalid";
    const card=(await admin.post(base+"/contacts",{...person,email})).json();
    vi.restoreAllMocks();
    const calls=vi.spyOn(globalThis,"fetch")
      .mockResolvedValueOnce(Response.json({contacts:[]}))
      .mockRejectedValueOnce(new Error("timeout"))
      .mockResolvedValueOnce(Response.json({contacts:[{id:"reconciled",locationId:account.locationId}]}));
    const path=base+"/contacts/"+card.id;
    expect((await admin.post(path+"/decision",{approve:true})).statusCode).toBe(502);
    expect((await admin.post(path+"/decision",{approve:true})).statusCode).toBe(409);
    expect((await admin.post(path+"/reconcile")).json()).toEqual({status:"matched",externalId:"reconciled"});
    expect(calls.mock.calls.filter(([,init])=>init?.method==="POST")).toHaveLength(1);
    expect((await admin.post("/ghl/disconnect")).statusCode).toBe(200);
    expect((await admin.get(base)).json().account).toBeNull();
  });
  it.each([401,403,429])("traduce el rechazo %s y conserva los secretos en el servidor",async status=>{
    vi.spyOn(globalThis,"fetch").mockResolvedValueOnce(Response.json({privateDetail:account.token},{status}));
    const result=await admin.post("/ghl/connect",account);
    expect(result.statusCode).toBe(502);
    expect(result.body).toContain("ghl_"+status);
    expect(result.body).not.toContain(account.token);
  });
});
