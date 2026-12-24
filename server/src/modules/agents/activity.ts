/**
 * Frases de actividad para la interfaz: describen la acción en curso, en castellano
 * rioplatense, sin afirmar resultados y sin gastar modelo. Sólo se usan nombres de
 * archivos, rutas, hosts y herramientas; nunca contenido, credenciales ni valores de la bóveda.
 */

type Phrase = (detail: string) => string;

const P = (text: string): Phrase => () => text;
const D = (withDetail: (detail: string) => string, withoutDetail: string): Phrase =>
  (detail) => detail ? withDetail(detail) : withoutDetail;

const DETAIL_KEYS = ["path", "file", "filename", "repo", "branch", "host", "service", "probe", "number"] as const;

/** Sólo campos seguros y cortos. No lee contenido, credenciales ni argumentos libres. */
export function activityDetail(args: unknown): string {
  if (!args || typeof args !== "object") return "";
  const source = args as Record<string, unknown>;
  for (const key of DETAIL_KEYS) {
    const value = source[key];
    if (typeof value !== "string" && typeof value !== "number") continue;
    const text = String(value).replace(/[\r\n\t]+/g, " ").trim();
    if (!text || /secret|token|password|key/i.test(text)) continue;
    return text.length > 68 ? `${text.slice(0, 67)}…` : text;
  }
  return "";
}

interface Repertoire {
  plain: Phrase[];
  humor?: Phrase[];
}

const TOOLS: Record<string, Repertoire> = {
  "github.read_tree": {
    plain: [
      D((detail) => `Recorriendo el árbol de archivos: ${detail}`, "Recorriendo el árbol de archivos, carpeta por carpeta"),
      P("Buscando dónde vive lo que hay que tocar"),
      P("Mirando cómo está armado el repositorio")
    ],
    humor: [P("Espiando el árbol de archivos, con permiso")]
  },
  "github.read_file": {
    plain: [
      D((detail) => `Abriendo ${detail} para ver qué hay adentro`, "Abriendo un archivo del repositorio, línea por línea"),
      P("Leyendo el código de cerca, sin tocar nada"),
      P("Revisando cómo está escrito eso")
    ]
  },
  "github.read_checks": {
    plain: [P("Revisando el CI con lupa"), P("Mirando cómo vienen los checks"), P("Esperando el veredicto del CI")],
    humor: [P("Mirando los checks como quien mira el semáforo")]
  },
  "github.comment": {
    plain: [P("Dejando un comentario en el PR, sin apuro"), P("Escribiendo la devolución en el PR"), P("Anotando lo que hay para revisar")],
    humor: [P("Dejando un comentario en el PR, con tono amable")]
  },
  "github.merge_pr": {
    plain: [P("Fusionando el PR, con el plan B a mano"), P("Integrando la rama, con cuidado"), P("Cerrando la fusión, paso a paso")]
  },
  "github.commit_files": {
    plain: [P("Escribiendo el parche, con cuidado"), P("Preparando el commit sin romper nada"), P("Armando el cambio archivo por archivo")]
  },
  "github.create_branch": {
    plain: [P("Abriendo una rama para el cambio"), P("Preparando un lugar aparte para trabajar")]
  },
  "github.open_pr": {
    plain: [P("Armando el PR para que lo revisen"), P("Escribiendo la descripción del cambio"), P("Dejando el cambio en el PR, para revisar")]
  },
  "git.read_repo": {
    plain: [D((detail) => `Clonando ${detail} para mirar adentro`, "Clonando el repositorio para mirar adentro"), P("Leyendo el repositorio remoto"), P("Revisando la rama remota")]
  },
  "git.push_branch": {
    plain: [P("Subiendo la rama, paso a paso"), P("Empujando el cambio al remoto"), P("Publicando la rama de trabajo")]
  },
  "ops.server_read": {
    plain: [
      D((detail) => `Consultando ${detail}, sin tocar nada`, "Consultando el servidor, sin tocar nada"),
      P("Mirando cómo respira el servidor"),
      P("Revisando el estado del servidor")
    ],
    humor: [P("Consultando el servidor, sin tocar nada (lo prometo)")]
  },
  "ops.server_health": {
    plain: [P("Tomándole el pulso al servidor"), P("Mirando disco, carga y memoria"), P("Revisando cómo viene el servidor")]
  },
  "ops.server_command": {
    plain: [P("Ejecutando una tarea de mantenimiento, con cuidado"), P("Haciendo lugar en el servidor, sin apuro"), P("Aplicando el cambio en el servidor")]
  },
  "ssh.read": {
    plain: [
      D((detail) => `Consultando ${detail} por SSH, sin tocar nada`, "Consultando el servidor por SSH, sin tocar nada"),
      P("Mirando cómo respira el servidor"),
      P("Revisando el estado del servidor")
    ]
  },
  "ssh.host_list": {
    plain: [P("Revisando los servidores registrados"), P("Mirando qué servidores hay dados de alta")]
  },
  "ssh.host_register": {
    plain: [P("Registrando el servidor, con cuidado"), P("Anotando los datos del servidor")]
  },
  "ops.deploy": {
    plain: [P("Desplegando con red de seguridad"), P("Preparando el servidor para la versión nueva"), P("Revisando respaldo y health antes de seguir")]
  },
  "deploy.trigger": {
    plain: [P("Disparando el despliegue, con el plan B a mano"), P("Pidiendo la versión nueva al entorno"), P("Arrancando el despliegue")]
  },
  "local.read_tree": {
    plain: [D((detail) => `Mirando los archivos de ${detail}`, "Mirando los archivos del proyecto"), P("Recorriendo el código local"), P("Buscando por dónde entrar al cambio")]
  },
  "local.read_file": {
    plain: [D((detail) => `Abriendo ${detail} para entender el cambio`, "Abriendo un archivo para entender el cambio"), P("Leyendo el código de cerca"), P("Revisando cómo está escrito eso")]
  },
  "local.check": {
    plain: [P("Corriendo las pruebas del proyecto"), P("Verificando que todo compile"), P("Pasando el typecheck, sin apuro")],
    humor: [P("Corriendo las pruebas; crucemos los dedos")]
  },
  "sandbox.run": {
    plain: [P("Corriendo las pruebas en el sandbox"), P("Probando el cambio en un entorno aparte"), P("Mirando si el cambio se sostiene solo")]
  },
  "sast.scan": {
    plain: [P("Pasando el análisis de seguridad"), P("Buscando riesgos en el cambio"), P("Revisando permisos y entradas")]
  },
  "artifact.propose_revision": {
    plain: [P("Escribiendo la pieza, con cuidado"), P("Armando la propuesta para revisar"), P("Ajustando el borrador de la pieza")]
  },
  "room.panel": {
    plain: [P("Acomodando el panel de mando"), P("Ordenando los widgets de la sala"), P("Ajustando el tablero de la sala")]
  },
  "desk.add_task": {
    plain: [P("Anotando la tarea en la mesa"), P("Ubicando lo que falta hacer"), P("Ordenando la mesa, sin apuro")],
    humor: [P("Moviendo tareas como quien ordena el escritorio")]
  },
  "desk.update_task": {
    plain: [P("Moviendo la tarea de lugar"), P("Actualizando el estado de la tarea"), P("Poniendo la mesa en orden")],
    humor: [P("Acomodando la mesa, tarea por tarea")]
  },
  "memory.write": {
    plain: [P("Guardando una nota para no olvidar"), P("Anotando lo importante de la sala"), P("Dejando constancia del paso")]
  },
  "memory.read": {
    plain: [P("Repasando las notas de la sala"), P("Leyendo lo que ya se anotó"), P("Buscando antecedentes en la memoria")]
  },
  "memory.list": {
    plain: [P("Repasando las notas de la sala"), P("Mirando qué hay anotado"), P("Buscando antecedentes en la memoria")]
  },
  "room.post_message": {
    plain: [P("Redactando el mensaje para la sala"), P("Preparando la respuesta para el equipo"), P("Escribiendo lo que hay que contar")]
  },
  "whatsapp.send_text": {
    plain: [P("Preparando el mensaje de WhatsApp"), P("Redactando el mensaje, sin apuro"), P("Revisando el texto antes de enviarlo")]
  },
  "legal.draft_review": {
    plain: [P("Revisando el contrato con lupa"), P("Marcando cláusulas para revisar"), P("Leyendo la letra chica, sin apuro")]
  }
};

const PREFIXES: Array<{ test: RegExp; plain: Phrase[]; humor?: Phrase[] }> = [
  { test: /^(github|git)\./, plain: [P("Revisando el código del repositorio"), P("Mirando archivos y ramas"), P("Preparando el próximo paso en el código")] },
  { test: /^(ops|deploy)\./, plain: [P("Revisando el servidor, sin tocar nada de más"), P("Mirando el estado del entorno"), P("Preparando el próximo paso en el servidor")] },
  { test: /^desk\./, plain: [P("Ordenando la mesa de trabajo"), P("Ubicando tareas y responsables"), P("Poniendo la mesa en orden")] },
  { test: /^room\.panel$/, plain: [P("Acomodando el panel de mando"), P("Ordenando los widgets de la sala")] },
  { test: /^(artifact|legal)\./, plain: [P("Revisando la pieza, con cuidado"), P("Ajustando el documento"), P("Leyendo lo que hay que cambiar")] },
  { test: /^memory\./, plain: [P("Repasando las notas de la sala"), P("Buscando antecedentes"), P("Mirando lo que ya se anotó")] },
  { test: /^(room|message|whatsapp|email)\./, plain: [P("Redactando el mensaje"), P("Preparando lo que hay que decir"), P("Revisando el texto antes de enviarlo")] },
  { test: /(sql|db|database|query|data)/, plain: [P("Consultando la base, sin tocar nada"), P("Mirando los datos"), P("Revisando registros, con cuidado")] }
];

const FALLBACK: Phrase[] = [
  P("Revisando lo que hace falta"),
  P("Mirando los datos disponibles"),
  P("Preparando el próximo paso"),
  P("Revisando el código, de cerca")
];

const RETRY: Phrase[] = [
  P("Probando otro camino para seguir"),
  P("Reintentando el paso, sin apuro"),
  P("Yendo por la alternativa, con cuidado"),
  P("Mirando qué falta y cómo seguir")
];

const PHASES: Record<string, Phrase[]> = {
  context: [P("Leyendo la sala para ubicarse"), P("Repasando lo que se dijo acá"), P("Mirando el contexto antes de responder")],
  thinking: [P("Ordenando las ideas antes de escribir"), P("Armando el próximo paso"), P("Eligiendo por dónde seguir")],
  writing: [P("Escribiendo la respuesta, sin apuro"), P("Poniendo las ideas en palabras"), P("Redactando, con calma")],
  closing: [P("Cerrando la idea"), P("Acomodando el cierre"), P("Revisando cómo terminar")],
  server: [P("Yendo a mirar el servidor"), P("Preparando la lectura del servidor")],
  discovery: [P("Revisando qué herramientas hay en la sala"), P("Mirando con qué cuenta el equipo")],
  inventory: [P("Mirando las integraciones disponibles"), P("Revisando qué hay conectado")]
};

export interface ActivityInput {
  jobId: string;
  tool?: string;
  args?: unknown;
  phase?: string;
  retrying?: boolean;
}

interface Rotation {
  last: string;
  count: number;
}

const rotations = new Map<string, Rotation>();

function poolFor(input: ActivityInput, count: number): Phrase[] {
  if (input.retrying) return RETRY;
  if (input.phase && PHASES[input.phase]) return PHASES[input.phase]!;
  const tool = input.tool ?? "";
  const exact = TOOLS[tool];
  if (exact) return count > 0 && count % 5 === 3 && exact.humor?.length ? exact.humor : exact.plain;
  const prefix = PREFIXES.find((entry) => entry.test.test(tool));
  if (prefix) return count > 0 && count % 6 === 4 && prefix.humor?.length ? prefix.humor : prefix.plain;
  return FALLBACK;
}

/** Frase de actividad para un paso. Rota por trabajo y no repite la última. */
export function activityPhrase(input: ActivityInput): string {
  const jobId = input.jobId || "sin-trabajo";
  const previous = rotations.get(jobId) ?? { last: "", count: 0 };
  const detail = activityDetail(input.args);
  const pool = poolFor(input, previous.count).map((phrase) => phrase(detail));
  const fresh = pool.filter((phrase) => phrase !== previous.last);
  const phrase = fresh.length ? fresh[previous.count % fresh.length]! : pool[0]!;
  rotations.set(jobId, { last: phrase, count: previous.count + 1 });
  if (rotations.size > 500) {
    const oldest = rotations.keys().next().value;
    if (oldest) rotations.delete(oldest);
  }
  return phrase.slice(0, 160);
}

/** Sólo para pruebas: olvida la rotación de todos los trabajos. */
export function resetActivityForTests(): void {
  rotations.clear();
}
