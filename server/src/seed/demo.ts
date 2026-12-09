import { hashPassword } from "../lib/auth.ts";
import type { Db, Queryable } from "../lib/db.ts";
import { newId } from "../lib/ids.ts";
import type { Actor, Principal } from "../lib/principal.ts";
import * as artifacts from "../modules/artifacts/service.ts";
import * as messages from "../modules/messages/service.ts";
import { runPackSeeds } from "../modules/packs/seed.ts";
import * as rooms from "../modules/rooms/service.ts";
import { seedSouls } from "../modules/soul/seed.ts";

/** Paleta del prototipo (dist/model.js). */
const palette = { azul: "#304CCA", negro: "#242526" };

interface PersonSeed {
  key: string;
  name: string;
  role: string;
  color: string;
}

const humans: Array<PersonSeed & { email: string; admin?: boolean }> = [
  { key: "seba", name: "Seba", role: "Coordinación", color: "#DAC9B8", email: "seba@estudionorte.test", admin: true },
  { key: "julia", name: "Julia", role: "Diseño de producto", color: "#F0CEB7", email: "julia@estudionorte.test" },
  { key: "vale", name: "Vale", role: "Producción", color: "#EBCBDB", email: "vale@estudionorte.test" }
];

const agents: Array<PersonSeed & { department: string }> = [
  { key: "clara", name: "Clara", role: "Dirección de arte", color: "#DAD3FA", department: "Marketing" },
  { key: "nico", name: "Nico", role: "Estrategia", color: "#C8EADB", department: "Marketing" },
  { key: "ines", name: "Inés", role: "Contenido", color: "#F6D5AB", department: "Marketing" },
  { key: "leo", name: "Leo", role: "Finanzas", color: "#C9DFEA", department: "Finanzas" },
  { key: "teo", name: "Teo", role: "Tecnología", color: "#D7DEF6", department: "Tecnología" }
];

const documentPiece = (name: string, headline: string, subtitle: string, points: string[]) => ({
  name, headline, subtitle, points, color: palette.azul
});

const posterPiece = () => ({
  name: "Cartel de campaña", headline: "forma.", subtitle: "Objetos para habitar.", color: palette.azul, points: [] as string[]
});

interface DocumentRoomSeed {
  slug: string;
  name: string;
  kind: "department" | "project";
  icon: string;
  description: string;
  members: string[];
  piece: ReturnType<typeof documentPiece>;
  firstMessage: string;
}

const documentRooms: DocumentRoomSeed[] = [
  {
    slug: "marketing", name: "Marketing", kind: "department", icon: "megaphone",
    description: "Planificación de campañas y contenidos.", members: ["nico", "ines"],
    piece: documentPiece("Plan editorial", "Plan editorial de diciembre", "Las piezas que vamos a preparar este mes.",
      ["Definir el foco de la campaña.", "Acordar el calendario de publicaciones.", "Revisar el rendimiento de las piezas."]),
    firstMessage: "Dejé el plan editorial abierto. Podemos sumar acciones para la próxima campaña."
  },
  {
    slug: "producto", name: "Producto", kind: "department", icon: "box",
    description: "Investigación y desarrollo de producto.", members: ["julia", "teo"],
    piece: documentPiece("Hoja de ruta", "Próximo ciclo de producto", "Prioridades para la siguiente iteración.",
      ["Agrupar hallazgos de entrevistas.", "Prototipar el recorrido de alta.", "Validar la propuesta con el equipo."]),
    firstMessage: "Ya está la hoja de ruta del próximo ciclo. Podemos ajustar las prioridades juntos."
  },
  {
    slug: "finanzas", name: "Finanzas", kind: "department", icon: "chart",
    description: "Presupuestos y seguimiento financiero.", members: ["leo"],
    piece: documentPiece("Revisión de presupuesto", "Presupuesto operativo", "Decisiones para el cierre del mes.",
      ["Revisar compromisos de proveedores.", "Consolidar los gastos del período.", "Acordar la reserva del próximo mes."]),
    firstMessage: "Preparé los puntos para revisar el presupuesto de este mes."
  },
  {
    slug: "tecnologia", name: "Tecnología", kind: "department", icon: "hash",
    description: "Infraestructura, integraciones y desarrollo.", members: ["teo"],
    piece: documentPiece("Plan técnico", "Base técnica del piloto", "Lo que necesitamos para trabajar con el primer equipo.",
      ["Definir la arquitectura de la API.", "Preparar los entornos de prueba.", "Acordar la política de seguridad."]),
    firstMessage: "Armé el plan técnico del piloto. Revisemos juntos las prioridades."
  },
  {
    slug: "marca", name: "Identidad de marca", kind: "project", icon: "shapes",
    description: "Lenguaje visual y verbal de la marca.", members: ["clara", "ines"],
    piece: documentPiece("Guía de marca", "Una voz para la marca", "Criterios compartidos para escribir y diseñar.",
      ["Hablar con claridad y cercanía.", "Dar protagonismo al producto.", "Usar ejemplos concretos."]),
    firstMessage: "Abrí la guía de marca con tres criterios que podemos refinar."
  },
  {
    slug: "web", name: "Web corporativa", kind: "project", icon: "globe",
    description: "Diseño y contenido del nuevo sitio.", members: ["julia", "teo"],
    piece: documentPiece("Mapa del sitio", "Estructura de la web", "Secciones para la primera versión.",
      ["Portada y propuesta de valor.", "Catálogo de productos.", "Contacto y preguntas frecuentes."]),
    firstMessage: "Dejé una primera estructura del sitio para que podamos revisarla."
  }
];

export interface SeedResult {
  created: boolean;
  orgId: string;
  otherOrgId: string;
  users: Record<string, string>;
  agents: Record<string, string>;
  rooms: Record<string, string>;
  artifacts: Record<string, string>;
  emails: Record<string, string>;
  samples: boolean;
}

async function insertOrg(q: Queryable, slug: string, name: string) {
  const orgId = newId();
  await q.query("INSERT INTO organization (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, name]);
  await q.query("INSERT INTO space (id, org_id, slug, name) VALUES ($1, $2, $3, $4)", [newId(), orgId, slug, name]);
  return orgId;
}

async function insertUser(q: Queryable, orgId: string, user: PersonSeed & { email: string; admin?: boolean }, passwordHash: string) {
  const id = newId();
  await q.query(
    `INSERT INTO app_user (id, org_id, email, name, title, initials, avatar_color, org_role, password_hash)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [id, orgId, user.email, user.name, user.role, user.name.charAt(0), user.color, user.admin ? "admin" : "member", passwordHash]
  );
  return id;
}

async function insertAgent(q: Queryable, orgId: string, agent: PersonSeed & { department: string }) {
  const id = newId();
  await q.query(
    `INSERT INTO agent (id, org_id, slug, name, role, department, initials, avatar_color)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [id, orgId, agent.key, agent.name, agent.role, agent.department, agent.name.charAt(0), agent.color]
  );
  return id;
}

/**
 * Reproduce los datos del prototipo (Estudio Norte) y agrega una segunda organización
 * (Taller Sur) para probar el aislamiento entre organizaciones. Usa los servicios reales,
 * así que también deja los eventos en el outbox.
 */
export async function seedDemo(db: Db, options: { password: string; packs?: boolean; samples?: boolean }): Promise<SeedResult | { created: false }> {
  const [existing] = await db.query("SELECT id FROM organization WHERE slug = 'estudio-norte'");
  if (existing) return { created: false };

  const passwordHash = await hashPassword(options.password);
  const result: SeedResult = {
    created: true, orgId: "", otherOrgId: "", users: {}, agents: {}, rooms: {}, artifacts: {}, emails: {}, samples: options.samples === true
  };

  await db.tx(async (q) => {
    result.orgId = await insertOrg(q, "estudio-norte", "ÁGORA");
    for (const human of humans) {
      result.users[human.key] = await insertUser(q, result.orgId, human, passwordHash);
      result.emails[human.key] = human.email;
    }
    for (const agent of agents) result.agents[agent.key] = await insertAgent(q, result.orgId, agent);

    result.otherOrgId = await insertOrg(q, "taller-sur", "Taller Sur");
    result.users.ana = await insertUser(q, result.otherOrgId,
      { key: "ana", name: "Ana", role: "Dirección", color: "#C8EADB", email: "ana@tallersur.test", admin: true }, passwordHash);
    result.emails.ana = "ana@tallersur.test";
    result.agents.bruno = await insertAgent(q, result.otherOrgId,
      { key: "bruno", name: "Bruno", role: "Operaciones", color: "#D7DEF6", department: "Operaciones" });
  });

  const principal = (key: string): Principal =>
    result.users[key] ? { type: "human", id: result.users[key] } : { type: "agent", id: result.agents[key]! };
  const as = (key: string, orgId = result.orgId): Actor => ({ orgId, principal: principal(key) });
  const seba = as("seba");

  for (const seed of documentRooms) {
    const { room } = await rooms.createRoom(db, seba, {
      name: seed.name, slug: seed.slug, kind: seed.kind, icon: seed.icon, description: seed.description,
      members: seed.members.map(principal)
    });
    result.rooms[seed.slug] = room.id;
    if (!result.samples) continue;
    const author = seed.members.find((key) => result.agents[key]) ?? "seba";
    const artifact = await artifacts.createArtifact(db, as(author), room.id, {
      type: "document", title: seed.piece.name, content: seed.piece, note: "Primera versión"
    });
    result.artifacts[seed.slug] = artifact.id;
    await messages.postMessage(db, as(author), room.id, {
      idempotencyKey: `seed:${seed.slug}:m0`, text: seed.firstMessage, artifactRevisionId: artifact.currentRevisionId
    });
  }

  // Lanzamiento Forma: cartel con tres revisiones y la conversación del prototipo.
  const { room: forma } = await rooms.createRoom(db, seba, {
    name: "Lanzamiento Forma", slug: "forma", kind: "project", icon: "orbit",
    description: "Campaña de lanzamiento de la colección Forma.", members: ["nico", "clara", "julia"].map(principal)
  });
  result.rooms.forma = forma.id;
  if (result.samples) {
    const clara = as("clara");
    const earlierPoster = { ...posterPiece(), color: palette.negro, subtitle: "Diseño para todos los días." };
    const poster = await artifacts.createArtifact(db, clara, forma.id, {
      type: "poster", title: "Cartel de campaña", content: earlierPoster, note: "Composición inicial"
    });
    result.artifacts.forma = poster.id;
    const v11 = await artifacts.createRevision(db, clara, forma.id, poster.id, {
      baseRevisionId: poster.currentRevisionId, content: { ...earlierPoster, color: palette.azul }, note: "Primera prueba de color"
    });
    const v12 = await artifacts.createRevision(db, clara, forma.id, poster.id, {
      baseRevisionId: v11.revision.id, content: posterPiece(), note: "Cartel en azul cobalto"
    });
    await messages.postMessage(db, seba, forma.id, {
      idempotencyKey: "seed:forma:m1",
      text: "Equipo, arranquemos con la identidad visual de Forma. Quiero que la pieza de lanzamiento ponga el objeto en primer plano."
    });
    await messages.postMessage(db, as("nico"), forma.id, {
      idempotencyKey: "seed:forma:m2",
      text: "Me quedaría con una idea simple: objetos para habitar. Habla de cómo se vive el diseño y nos da un hilo para toda la campaña."
    });
    await messages.postMessage(db, clara, forma.id, {
      idempotencyKey: "seed:forma:m3",
      text: "Probé la composición con azul cobalto y un fondo cálido. Les dejo la nueva versión del cartel en la mesa de trabajo.",
      artifactRevisionId: v12.revision.id
    });
  }

  const ana = as("ana", result.otherOrgId);
  const { room: operaciones } = await rooms.createRoom(db, ana, {
    name: "Operaciones", slug: "operaciones", kind: "department", icon: "box",
    description: "Coordinación diaria del taller.", members: [principal("bruno")]
  });
  result.rooms.operaciones = operaciones.id;
  if (result.samples) await messages.postMessage(db, ana, operaciones.id, { idempotencyKey: "seed:operaciones:m0", text: "Hola, equipo del taller." });

  await seedSouls(db, result);
  // Los packs de departamento siembran encima; en tests es opt-in (runPackSeeds) para no mover los datos base.
  if (options.packs ?? process.env.NODE_ENV !== "test") await runPackSeeds(db, result);

  return result;
}
