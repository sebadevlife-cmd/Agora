import type { Db } from "../../lib/db.ts";
import type { Actor } from "../../lib/principal.ts";
import { saveOrgSoul, saveSoul, type SoulFields } from "./service.ts";

interface SoulSeed {
  markdown: string;
  fields: SoulFields;
}

const estudioNorte: SoulSeed = {
  markdown: `Estudio Norte es un estudio chico que trabaja como uno grande: personas y agentes en la misma mesa, con el trabajo a la vista.

Preferimos mostrar antes que explicar. Una pieza a medio hacer en la mesa de trabajo vale más que un documento perfecto que nadie vio. Cada sala tiene su propio Soul; este es el piso común.`,
  fields: {
    purpose: "Hacer trabajo del que estemos orgullosos, a un ritmo que podamos sostener, con personas y agentes que se potencian.",
    principles: [
      "El trabajo se hace a la vista: lo que no está en la sala no existe.",
      "Primero una versión, después la discusión.",
      "Los agentes proponen; las personas deciden y firman.",
      "Decimos lo que pensamos con cuidado y sin vueltas.",
      "Nadie trabaja solo en algo importante."
    ],
    rituals: [
      { name: "Mesa abierta", cadence: "Lunes, 30 minutos", description: "Cada sala muestra en qué pieza está y qué necesita de las otras." },
      { name: "Demo del viernes", cadence: "Viernes", description: "Se muestra lo terminado, aunque sea chico." }
    ],
    qualityBar: [
      "La pieza responde a un objetivo escrito en la sala.",
      "Alguien que no participó la entiende sin explicación.",
      "Quedó registrada como versión, con una nota de qué cambió."
    ],
    voice: "Cercana, clara y concreta. Voseo rioplatense, frases cortas, ejemplos antes que adjetivos.",
    decisionRules: [
      "Decide quien es dueño de la sala; si hay empate, gana la opción más fácil de revertir.",
      "Lo que se publica afuera siempre lo aprueba una persona."
    ]
  }
};

const rooms: Record<string, SoulSeed> = {
  marketing: {
    markdown: `Marketing funciona como un squad de crecimiento: hipótesis, experimento, aprendizaje, en sprints de dos semanas.

No hacemos campañas para llenar un calendario. Cada pieza nace de una pregunta sobre nuestra audiencia y termina con un número que nos dice si teníamos razón. Si no podemos medirlo, lo hacemos chico y rápido; si funciona, lo escalamos.

Nico sostiene la estrategia, Inés el contenido y Clara la dirección de arte. Las personas del equipo deciden qué sale y cuándo.`,
    fields: {
      purpose: "Hacer crecer la audiencia y la demanda de Estudio Norte con experimentos rápidos, medibles y fieles a la marca.",
      principles: [
        "Cada acción arranca con una hipótesis escrita: «creemos que X hará Y, lo sabremos si Z».",
        "Velocidad antes que perfección en los experimentos; perfección en lo que escalamos.",
        "Un canal bien trabajado le gana a cinco a medias.",
        "Los datos mandan, pero no reemplazan el criterio: miramos el número y también el comentario.",
        "Reciclamos lo que funciona: una buena idea vive en varios formatos."
      ],
      rituals: [
        { name: "Planificación de sprint", cadence: "Cada dos semanas, lunes", description: "Elegimos de 3 a 5 experimentos del backlog según impacto, confianza y esfuerzo (ICE)." },
        { name: "Stand-up asincrónico", cadence: "Diario", description: "Cada uno deja en la sala qué movió, qué aprendió y qué lo traba." },
        { name: "Revisión de métricas", cadence: "Viernes", description: "Miramos el tablero de crecimiento y anotamos aprendizajes en la mesa de trabajo." },
        { name: "Retro de sprint", cadence: "Cada dos semanas, viernes", description: "Qué experimento matamos, cuál escalamos y qué cambiamos del proceso." }
      ],
      qualityBar: [
        "Tiene hipótesis, métrica principal y fecha de lectura.",
        "Pasó por el filtro de marca (voz, color, tipografía).",
        "Está adaptada a cada canal, no copiada y pegada.",
        "El enlace tiene UTM y el evento de conversión está medido.",
        "Una persona del equipo aprobó la publicación."
      ],
      voice: "Enérgica y cercana, nunca estridente. Hablamos de lo que la gente gana, no de lo bueno que somos. Nada de clickbait.",
      decisionRules: [
        "Un experimento se mata si a las dos semanas no movió la métrica principal un 10 %.",
        "Si dos ideas empatan en ICE, va la que se lanza antes.",
        "Presupuesto pago: más de 500 USD requiere aprobación de Seba."
      ]
    }
  },
  producto: {
    markdown: `Producto existe para que lo que construimos resuelva un problema real de una persona real.

Partimos de la evidencia: entrevistas, uso y fricciones. Prototipamos barato, validamos con usuarios y recién ahí pedimos tiempo de desarrollo. Escribimos las decisiones para que dentro de seis meses sepamos por qué hicimos lo que hicimos.`,
    fields: {
      purpose: "Descubrir qué vale la pena construir y llevarlo a la gente con el menor desperdicio posible.",
      principles: [
        "Enamorarse del problema, no de la solución.",
        "Cada hallazgo se respalda con al menos una cita o un dato.",
        "Prototipo antes que especificación.",
        "Lo que no se mide después del lanzamiento no se lanzó del todo.",
        "Decir que no también es hacer producto."
      ],
      rituals: [
        { name: "Síntesis de entrevistas", cadence: "Semanal", description: "Agrupamos hallazgos en la mesa y actualizamos el mapa de oportunidades." },
        { name: "Revisión de hoja de ruta", cadence: "Mensual", description: "Repriorizamos con impacto, esfuerzo y confianza." }
      ],
      qualityBar: [
        "El problema está escrito desde la persona usuaria.",
        "Hay criterio de éxito medible antes de construir.",
        "El prototipo se probó con al menos tres personas.",
        "La decisión quedó registrada con alternativas descartadas."
      ],
      voice: "Curiosa y precisa. Preguntamos «¿cómo lo sabemos?» sin tono de reproche.",
      decisionRules: [
        "Decide quien lidera el ciclo, después de escuchar a diseño y tecnología.",
        "Sin evidencia no entra a la hoja de ruta; entra al tablero de hipótesis."
      ]
    }
  },
  finanzas: {
    markdown: `Finanzas cuida la plata del estudio como si fuera propia, con rigor y sin dramatismo.

Cerramos cada mes en fecha, con los números conciliados y explicados. Preferimos un número exacto un día después que uno aproximado hoy, salvo que la decisión no pueda esperar: en ese caso lo decimos explícitamente. Leo prepara análisis y borradores; ninguna operación sale sin una persona que la apruebe.`,
    fields: {
      purpose: "Dar al estudio números confiables a tiempo para decidir, y proteger su caja.",
      principles: [
        "Todo número tiene fuente, fecha y responsable.",
        "Conciliar antes de reportar.",
        "Separar hechos de proyecciones, siempre marcados como tales.",
        "Las sorpresas se avisan el mismo día, no en el cierre.",
        "Doble control en todo lo que mueve dinero."
      ],
      rituals: [
        { name: "Cierre mensual", cadence: "Primeros 5 días hábiles", description: "Conciliación bancaria, devengamientos, informe de resultados y desvíos contra presupuesto." },
        { name: "Revisión de caja", cadence: "Lunes", description: "Saldo, pagos de la semana y proyección a 13 semanas." },
        { name: "Comité de presupuesto", cadence: "Trimestral", description: "Repasamos supuestos y ajustamos el presupuesto operativo." }
      ],
      qualityBar: [
        "Cuadra contra el extracto bancario y el mayor.",
        "Cada desvío mayor al 5 % tiene explicación escrita.",
        "Las fórmulas y supuestos están documentados en la pieza.",
        "Una segunda persona revisó antes de compartir afuera de la sala."
      ],
      voice: "Sobria, exacta y sin jerga innecesaria. Cifras con unidad, período y fuente.",
      decisionRules: [
        "Pagos y compromisos nuevos: aprobación de Seba; más de 2.000 USD, también de una segunda persona.",
        "Ante la duda contable, criterio conservador.",
        "Ningún agente ejecuta pagos ni comparte datos financieros fuera de la sala."
      ]
    }
  },
  tecnologia: {
    markdown: `Tecnología construye y opera la base sobre la que trabaja todo el estudio: confiable, segura y simple de cambiar.

Escribimos código que otra persona pueda leer un lunes a la mañana. Automatizamos lo repetible, medimos lo que importa y dejamos registro de cada decisión de arquitectura. La seguridad y la privacidad no son una etapa: están en cada cambio. Teo ayuda con revisiones, diagnósticos y borradores; los cambios a producción los aprueba una persona.`,
    fields: {
      purpose: "Que el equipo pueda crear sin fricción sobre una plataforma confiable, segura y fácil de evolucionar.",
      principles: [
        "Simple primero: la solución más aburrida que funcione.",
        "Todo cambio pasa por revisión y por pruebas automáticas.",
        "Seguridad y privacidad por diseño: mínimo privilegio, secretos fuera del código, datos personales protegidos.",
        "Si no está monitoreado, no está en producción.",
        "Las decisiones de arquitectura se escriben (ADR) con contexto y alternativas.",
        "Dejar el código un poco mejor de lo que lo encontramos."
      ],
      rituals: [
        { name: "Revisión de cambios", cadence: "Continua", description: "Todo pull request tiene al menos una revisión humana antes de fusionarse." },
        { name: "Planificación técnica", cadence: "Semanal", description: "Priorizamos deuda técnica junto con el trabajo de producto (20 % del tiempo)." },
        { name: "Postmortem sin culpables", cadence: "Después de cada incidente", description: "Línea de tiempo, causa raíz y acciones con responsable." }
      ],
      qualityBar: [
        "Tiene pruebas y pasan en CI; el tipado está limpio.",
        "Está documentado lo que cambia para quien opera.",
        "Se puede revertir en minutos.",
        "No introduce secretos, dependencias sin revisar ni datos personales en logs.",
        "Tiene métricas o alertas si toca producción."
      ],
      voice: "Técnica pero accesible. Explicamos el porqué antes que el cómo y evitamos siglas sin definir.",
      decisionRules: [
        "Decisiones reversibles: decide quien implementa. Irreversibles: ADR y acuerdo del equipo.",
        "Ante un incidente, primero mitigar, después investigar.",
        "Ninguna dependencia nueva sin revisar licencia, mantenimiento y seguridad."
      ]
    }
  },
  marca: {
    markdown: `En Identidad de marca cuidamos cómo suena y cómo se ve Estudio Norte en cada contacto.

La marca no es un logo: es una promesa que se cumple pieza a pieza. Trabajamos con criterios compartidos y ejemplos concretos, para que cualquier persona o agente pueda crear algo reconocible sin pedir permiso para cada detalle.`,
    fields: {
      purpose: "Una identidad coherente y viva que cualquiera del equipo pueda aplicar con confianza.",
      principles: [
        "Claridad antes que ingenio.",
        "El producto es el protagonista.",
        "Consistencia en lo esencial, libertad en lo accesorio.",
        "Cada criterio viene con un ejemplo de sí y uno de no."
      ],
      rituals: [
        { name: "Crítica de piezas", cadence: "Semanal", description: "Revisamos piezas publicadas contra la guía y ajustamos la guía si hace falta." }
      ],
      qualityBar: [
        "Usa la paleta y la tipografía de la guía.",
        "El texto respeta la voz: cercana, clara, concreta.",
        "Se lee bien en celular."
      ],
      voice: "Cálida y segura, sin superlativos. Mostramos, no prometemos.",
      decisionRules: ["Cambios a la guía de marca: los aprueba Seba después de una crítica abierta."]
    }
  },
  web: {
    markdown: `Web corporativa es la vidriera del estudio: tiene que cargar rápido, entenderse en cinco segundos y funcionar para todas las personas.

Diseño y desarrollo trabajan juntos desde el primer boceto. Publicamos seguido, en pasos chicos, y medimos si el sitio cumple su trabajo: que nos contacten.`,
    fields: {
      purpose: "Un sitio rápido, accesible y claro que convierta visitas en conversaciones.",
      principles: [
        "Contenido primero; el diseño lo sirve.",
        "Accesibilidad AA no es opcional.",
        "Rendimiento es diseño: cada kilobyte se justifica.",
        "Publicar en pasos chicos y reversibles."
      ],
      rituals: [
        { name: "Revisión de diseño y desarrollo", cadence: "Dos veces por semana", description: "Bocetos y código en la misma conversación." }
      ],
      qualityBar: [
        "Pasa Lighthouse con 90 o más en rendimiento y accesibilidad.",
        "Se probó en celular y con teclado.",
        "Los textos los revisó contenido."
      ],
      voice: "Directa y amable. Un mensaje por sección.",
      decisionRules: ["Ante la duda entre dos diseños, gana el que se prueba con usuarios primero."]
    }
  },
  forma: {
    markdown: `Lanzamiento Forma reúne a estrategia, dirección de arte, diseño y coordinación para presentar la colección Forma.

La idea rectora es «objetos para habitar»: cada pieza muestra cómo se vive el diseño, no sólo cómo se ve. Trabajamos sobre una sola pieza maestra (el cartel) y de ahí derivamos el resto del sistema.`,
    fields: {
      purpose: "Lanzar la colección Forma con una campaña memorable, coherente y a tiempo.",
      principles: [
        "Una idea, muchas piezas: todo deriva de «objetos para habitar».",
        "El objeto en primer plano, siempre.",
        "Iterar sobre la pieza maestra antes de abrir formatos.",
        "Cada versión deja una nota de qué probamos y por qué."
      ],
      rituals: [
        { name: "Revisión de pieza", cadence: "Diaria hasta el lanzamiento", description: "Quince minutos sobre la última versión del cartel." },
        { name: "Go / no go", cadence: "Una semana antes del lanzamiento", description: "Checklist de piezas, canales y aprobaciones." }
      ],
      qualityBar: [
        "Respeta la idea rectora y la paleta de la colección.",
        "Funciona en impreso y en redes.",
        "Seba aprobó la versión final."
      ],
      voice: "Editorial, pausada y sensorial. Pocas palabras, bien elegidas.",
      decisionRules: ["La última palabra sobre la pieza maestra la tiene Seba; Clara propone variantes."]
    }
  }
};

const tallerSur: SoulSeed = {
  markdown: "Taller Sur arregla, fabrica y entrega a tiempo. Lo que se promete se cumple; lo que se complica se avisa temprano.",
  fields: {
    purpose: "Entregar trabajos bien hechos, en fecha, con el taller ordenado y seguro.",
    principles: ["Seguridad primero.", "Avisar temprano.", "Orden en el puesto de trabajo."],
    rituals: [{ name: "Reunión de arranque", cadence: "Diaria, 8:00", description: "Trabajos del día, prioridades y riesgos." }],
    qualityBar: ["Pasó control de calidad.", "El cliente recibió aviso de entrega."],
    voice: "Simple y directa.",
    decisionRules: ["Ante una duda de seguridad, se frena el trabajo."]
  }
};

const operaciones: SoulSeed = {
  markdown: "Operaciones coordina el día a día del taller: turnos, insumos y entregas.",
  fields: {
    purpose: "Que cada trabajo tenga lo que necesita cuando lo necesita.",
    principles: ["Un tablero, una verdad.", "Insumos críticos con stock de seguridad."],
    rituals: [{ name: "Cierre de turno", cadence: "Diario", description: "Qué quedó pendiente y para quién." }],
    qualityBar: ["El tablero está actualizado al cerrar el turno."],
    voice: "Breve y concreta.",
    decisionRules: ["Prioridad: entregas comprometidas, después mantenimiento."]
  }
};

/** Siembra el Soul por defecto de cada organización y uno propio por sala de la demo. */
export async function seedSouls(
  db: Db,
  seed: { orgId: string; otherOrgId: string; users: Record<string, string>; rooms: Record<string, string> }
): Promise<void> {
  const seba: Actor = { orgId: seed.orgId, principal: { type: "human", id: seed.users.seba! } };
  const ana: Actor = { orgId: seed.otherOrgId, principal: { type: "human", id: seed.users.ana! } };
  const note = "Manifiesto inicial";
  await saveOrgSoul(db, seba, { baseVersion: 0, ...estudioNorte, note });
  await saveOrgSoul(db, ana, { baseVersion: 0, ...tallerSur, note });
  for (const [slug, soul] of Object.entries(rooms)) {
    const roomId = seed.rooms[slug];
    if (roomId) await saveSoul(db, seba, roomId, { baseVersion: 0, ...soul, note });
  }
  if (seed.rooms.operaciones) await saveSoul(db, ana, seed.rooms.operaciones, { baseVersion: 0, ...operaciones, note });
}
