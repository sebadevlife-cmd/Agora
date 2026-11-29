(function (root) {
  "use strict";

  const storageKey = "agora.workspaces.v1";
  const currentUser = "seba";
  let lastSaveSucceeded = true;
  const palette = {
    azul: "#304CCA", verde: "#166753", terracota: "#A64732", violeta: "#69519C",
    negro: "#242526", naranja: "#BC5129", rojo: "#A43747", rosa: "#BC5478",
    amarillo: "#836309", celeste: "#297D9D", gris: "#626973", blanco: "#FFFEF6"
  };
  function person(id, name, role, type, initials, color) {
    return Object.freeze({ id, name, role, type, initials, color });
  }
  const people = Object.freeze({
    seba: person("seba", "Seba", "Coordinación", "human", "S", "#DAC9B8"),
    clara: person("clara", "Clara", "Dirección de arte", "agent", "C", "#DAD3FA"),
    nico: person("nico", "Nico", "Estrategia", "agent", "N", "#C8EADB"),
    julia: person("julia", "Julia", "Diseño de producto", "human", "J", "#F0CEB7"),
    ines: person("ines", "Inés", "Contenido", "agent", "I", "#F6D5AB"),
    leo: person("leo", "Leo", "Finanzas", "agent", "L", "#C9DFEA"),
    teo: person("teo", "Teo", "Tecnología", "agent", "T", "#D7DEF6"),
    vale: person("vale", "Vale", "Producción", "human", "V", "#EBCBDB")
  });
  function uid() {
    if (root.crypto && typeof root.crypto.randomUUID === "function") return root.crypto.randomUUID();
    return Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
  }
  function clone(value) {
    return JSON.parse(JSON.stringify(value));
  }
  function normalizeText(value) {
    return String(value ?? "").trim();
  }
  function folded(text) {
    return text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  }
  function clock(date) {
    return String(date.getHours()).padStart(2, "0") + ":" + String(date.getMinutes()).padStart(2, "0");
  }
  function stamp(date = new Date()) {
    return { time: clock(date), createdAt: date.toISOString() };
  }
  function todayAt(time) {
    const [hours, minutes] = time.split(":").map(Number);
    const date = new Date();
    date.setHours(hours, minutes, 0, 0);
    return date;
  }
  function makeVersion(artifact, label, author, note, date, id = uid()) {
    return { id, label, ...stamp(date), author, note, artifact: clone(artifact) };
  }
  function makeMessage(author, text, date, id = uid()) {
    return { id, author, text, ...stamp(date) };
  }
  function documentPiece(name, headline, subtitle, points) {
    return { type: "document", name, headline, subtitle, points, color: palette.azul };
  }
  function posterPiece() {
    return {
      type: "poster", name: "Cartel de campaña", headline: "forma.",
      subtitle: "Objetos para habitar.", color: palette.azul, points: []
    };
  }
  function seedRoom(id, name, kind, icon, description, members, artifact, firstMessage) {
    const author = members.find(member => people[member]?.type === "agent") || currentUser;
    const version = makeVersion(artifact, "v1.0", author, "Primera versión", todayAt("09:10"), id + "-v0");
    const message = makeMessage(author, firstMessage, todayAt("09:10"), id + "-m0");
    return {
      id, name, kind, icon, description, members, artifact,
      versions: [version], messages: [{ ...message, versionId: version.id }]
    };
  }
  function seed() {
    const forma = seedRoom("forma", "Lanzamiento Forma", "project", "orbit",
      "Campaña de lanzamiento de la colección Forma.", ["seba", "nico", "clara", "julia"], posterPiece(), "");
    const earlierPoster = { ...posterPiece(), color: palette.negro, subtitle: "Diseño para todos los días." };
    const todayVersion = (artifact, label, note, time, id) =>
      makeVersion(artifact, label, "clara", note, todayAt(time), id);
    forma.versions = [
      todayVersion(forma.artifact, "v1.2", "Cartel en azul cobalto", "10:44", "forma-v2"),
      todayVersion({ ...earlierPoster, color: palette.azul }, "v1.1", "Primera prueba de color", "10:23", "forma-v1"),
      todayVersion(earlierPoster, "v1.0", "Composición inicial", "09:50", "forma-v0")
    ];
    forma.messages = [
      makeMessage("seba", "Equipo, arranquemos con la identidad visual de Forma. Quiero que la pieza de lanzamiento ponga el objeto en primer plano.", todayAt("10:41"), "forma-m1"),
      makeMessage("nico", "Me quedaría con una idea simple: objetos para habitar. Habla de cómo se vive el diseño y nos da un hilo para toda la campaña.", todayAt("10:42"), "forma-m2"),
      { ...makeMessage("clara", "Probé la composición con azul cobalto y un fondo cálido. Les dejo la nueva versión del cartel en la mesa de trabajo.", todayAt("10:44"), "forma-m3"), versionId: "forma-v2" }
    ];
    return {
      schemaVersion: 1, revision: 0, activeRoomId: "forma",
      rooms: [
        seedRoom("marketing", "Marketing", "department", "megaphone", "Planificación de campañas y contenidos.",
          ["seba", "nico", "ines"], documentPiece("Plan editorial", "Plan editorial de diciembre",
            "Las piezas que vamos a preparar este mes.", ["Definir el foco de la campaña.", "Acordar el calendario de publicaciones.", "Revisar el rendimiento de las piezas."]),
          "Dejé el plan editorial abierto. Podemos sumar acciones para la próxima campaña."),
        seedRoom("producto", "Producto", "department", "box", "Investigación y desarrollo de producto.",
          ["seba", "julia", "teo"], documentPiece("Hoja de ruta", "Próximo ciclo de producto",
            "Prioridades para la siguiente iteración.", ["Agrupar hallazgos de entrevistas.", "Prototipar el recorrido de alta.", "Validar la propuesta con el equipo."]),
          "Ya está la hoja de ruta del próximo ciclo. Podemos ajustar las prioridades juntos."),
        seedRoom("finanzas", "Finanzas", "department", "chart", "Presupuestos y seguimiento financiero.",
          ["seba", "leo"], documentPiece("Revisión de presupuesto", "Presupuesto operativo",
            "Decisiones para el cierre del mes.", ["Revisar compromisos de proveedores.", "Consolidar los gastos del período.", "Acordar la reserva del próximo mes."]),
          "Preparé los puntos para revisar el presupuesto de este mes."),
        forma,
        seedRoom("marca", "Identidad de marca", "project", "shapes", "Lenguaje visual y verbal de la marca.",
          ["seba", "clara", "ines"], documentPiece("Guía de marca", "Una voz para la marca",
            "Criterios compartidos para escribir y diseñar.", ["Hablar con claridad y cercanía.", "Dar protagonismo al producto.", "Usar ejemplos concretos."]),
          "Abrí la guía de marca con tres criterios que podemos refinar."),
        seedRoom("web", "Web corporativa", "project", "globe", "Diseño y contenido del nuevo sitio.",
          ["seba", "julia", "teo"], documentPiece("Mapa del sitio", "Estructura de la web",
            "Secciones para la primera versión.", ["Portada y propuesta de valor.", "Catálogo de productos.", "Contacto y preguntas frecuentes."]),
          "Dejé una primera estructura del sitio para que podamos revisarla.")
      ]
    };
  }
  function readSaved() {
    try {
      const serialized = root.localStorage?.getItem(storageKey);
      if (!serialized) return null;
      const parsed = JSON.parse(serialized);
      if (parsed.schemaVersion !== 1 || !Array.isArray(parsed.rooms) || !parsed.rooms.length) return null;
      const valid = parsed.rooms.every(room => room.id && room.name && room.artifact?.type &&
        Array.isArray(room.members) && Array.isArray(room.messages) && Array.isArray(room.versions) && room.versions.length);
      return valid ? parsed : null;
    } catch {
      return null;
    }
  }
  function load() {
    return readSaved() || seed();
  }
  function save(state) {
    state.revision = (Number(state.revision) || 0) + 1;
    try {
      root.localStorage?.setItem(storageKey, JSON.stringify(state));
      lastSaveSucceeded = Boolean(root.localStorage);
    } catch {
      lastSaveSucceeded = false;
    }
    return lastSaveSucceeded;
  }
  function refresh(state) {
    const latest = readSaved();
    if (latest && latest.revision > state.revision) {
      state.rooms = latest.rooms;
      state.revision = latest.revision;
    }
  }
  function getRoom(state, roomId) {
    return state.rooms.find(room => room.id === roomId);
  }
  function memberIds(ids) {
    return [...new Set(Array.isArray(ids) ? ids.filter(id => Object.hasOwn(people, id)) : [])];
  }
  function createRoom(state, options = {}) {
    const name = normalizeText(options.name).slice(0, 80);
    if (!name) return null;
    refresh(state);
    const members = memberIds([currentUser, ...memberIds(options.members)]);
    const description = normalizeText(options.description).slice(0, 500);
    const artifact = options.type === "poster" ? {
      ...posterPiece(), name: "Cartel de " + name, headline: name, subtitle: description
    } : { ...documentPiece("Documento de trabajo", name, description, []), ...structuredClone(options.brief) };
    const room = {
      id: uid(), name, kind: options.kind === "department" ? "department" : "project", icon: "folder",
      description, members, artifact, messages: [],
      versions: [makeVersion(artifact, "v1.0", currentUser, "Creación de la pieza", new Date())]
    };
    state.rooms.push(room);
    save(state);
    return room;
  }
  function invite(state, roomId, ids) {
    refresh(state);
    const room = getRoom(state, roomId);
    if (!room) return [];
    const added = memberIds(Array.isArray(ids) ? ids : [ids]).filter(id => !room.members.includes(id));
    if (added.length) {
      room.members.push(...added);
      save(state);
    }
    return added;
  }
  function validColor(value) {
    return typeof value === "string" && /^#[\da-f]{6}$/i.test(value);
  }
  function applyEdit(room, patch, note, author) {
    if (!patch || typeof patch !== "object") return null;
    const next = { ...room.artifact };
    const limits = { name: 140, headline: 240, subtitle: 1000 };
    for (const [key, value] of Object.entries(patch)) {
      if (key === "type" || key === "points" || key === "color" || typeof value !== "string") continue;
      const trimmed = value.trim().slice(0, limits[key] || 4000);
      if (trimmed || key === "subtitle") next[key] = trimmed;
    }
    if (validColor(patch.color)) next.color = patch.color;
    if (Array.isArray(patch.points)) {
      next.points = patch.points.filter(value => typeof value === "string").map(value => value.trim().slice(0, 1000)).filter(Boolean);
    }
    if (JSON.stringify(next) === JSON.stringify(room.artifact)) return null;
    const version = makeVersion(next, "v1." + room.versions.length, author, note || "Edición de la pieza", new Date());
    room.artifact = next;
    room.versions.unshift(version);
    return version;
  }
  function edit(state, roomId, patch, note) {
    refresh(state);
    const room = getRoom(state, roomId);
    if (!room) return null;
    const version = applyEdit(room, patch, note, currentUser);
    if (version) save(state);
    return version;
  }
  function restore(state, roomId, versionId) {
    refresh(state);
    const room = getRoom(state, roomId);
    const original = room?.versions.find(version => version.id === versionId);
    if (!original) return null;
    const version = applyEdit(room, original.artifact, "Restauración de " + original.label, currentUser);
    if (version) save(state);
    return version;
  }
  function prepareAttachment(file) {
    if (!file || !normalizeText(file.name)) return null;
    const result = {
      name: normalizeText(file.name).slice(0, 200),
      type: normalizeText(file.type).slice(0, 100),
      size: Math.max(0, Number(file.size) || 0)
    };
    if (typeof file.blobId === "string" && /^m-[a-f0-9-]{32,36}$/i.test(file.blobId)) result.blobId = file.blobId;
    if (typeof file.text === "string") result.text = file.text.slice(0, 20000);
    if (typeof file.dataUrl === "string" && file.dataUrl.length <= 700000 &&
        /^data:image\/(?:jpeg|png|webp|gif);base64,[a-z0-9+/=\s]+$/i.test(file.dataUrl)) {
      result.dataUrl = file.dataUrl;
    }
    return result;
  }
  function post(state, roomId, text, attachment) {
    refresh(state);
    const room = getRoom(state, roomId);
    const cleanText = normalizeText(text).slice(0, 12000);
    const file = prepareAttachment(attachment);
    if (!room || (!cleanText && !file)) return null;
    const message = makeMessage(currentUser, cleanText, new Date());
    if (file) message.attachment = file;
    room.messages.push(message);
    save(state);
    return message;
  }
  function quoted(text) {
    const match = text.match(/[“"«‘']([^”"»’']+)[”"»’']/u);
    return match ? match[1].trim() : "";
  }
  function afterField(text, field) {
    const pattern = field === "headline" ? /(?:titular|t[ií]tulo|encabezado)/i : /(?:bajada|subt[ií]tulo|eslogan|lema|slogan|frase|texto)/i;
    const match = pattern.exec(text);
    if (!match) return "";
    const tail = text.slice(match.index + match[0].length).trim();
    const replacement = tail.match(/^(?:(?:deber[ií]a\s+)?(?:que\s+)?(?:sea|diga)|por|a|como|con|=|:)\s*[:=]?\s*(.+)$/i);
    return quoted(tail) || (replacement ? replacement[1].trim() : "");
  }
  function selectedColor(text) {
    const custom = text.match(/#[\da-f]{6}\b/i);
    if (custom) return custom[0];
    const aliases = { cobalto: "azul", coral: "terracota", morado: "violeta", lila: "violeta", crema: "blanco" };
    const names = { ...palette, ...aliases };
    for (const word of text.split(/[^a-z]+/)) {
      if (Object.hasOwn(names, word)) return palette[aliases[word] || word];
    }
    return null;
  }
  function requestedUpdate(artifact, instruction) {
    const value = folded(instruction);
    if (/^(?:¿|\?|que\s+color\s+(?:tiene|es)|cual(?:es)?\s+(?:es|son))/.test(value) &&
        !/\b(?:puedes|podes|podiamos|podrias|cambiamos|probamos)\b/.test(value)) return null;
    const patch = {};
    const changes = [];
    const title = afterField(instruction, "headline");
    if (title) {
      patch.headline = title;
      changes.push("el título");
    }
    const subtitle = afterField(instruction, "subtitle");
    if (subtitle) {
      patch.subtitle = subtitle;
      changes.push("la bajada");
    }
    if (artifact.type === "poster") {
      const color = selectedColor(value.replace(/[“"«‘'][^”"»’']+[”"»’']/gu, ""));
      if (color && (/\b(?:color|tono|paleta|fondo|tinta|proba|probemos|cambia|cambiar|usa|usar|quiero|pone|poner|pasalo|prefiero|hacelo|hazlo|ponlo|aplica)\b/.test(value) || value.split(/\s+/).length <= 2)) {
        patch.color = color;
        changes.push("el color");
      }
    } else {
      const add = instruction.match(/(?:agreg[aá]|agregar|a[nñ]ad[ií]r?|a[nñ]ade|sum[aá]|sumar|inclu[ií]r?|incluye|incorpor[aá])\s+(?:(?:un[ao]?|el|la|otro|otra)\s+)?(?:(?:nuevo|nueva)\s+)?(?:punto|acci[oó]n|tarea|paso|secci[oó]n|idea|al\s+plan)?\s*[:\-]?\s*(.+)/i);
      if (add && !title && !subtitle) {
        const point = quoted(add[1]) || add[1].trim().replace(/^[:\-]\s*/, "");
        if (point && !artifact.points.includes(point)) {
          patch.points = [...artifact.points, point];
          changes.push("la lista de puntos");
        }
      }
    }
    if (!changes.length) return null;
    return { patch, note: "Actualización de " + changes.join(" y "), reply: "Actualicé " + changes.join(" y ") + "." };
  }
  function respondingMember(room, text) {
    const available = room.members.filter(id => people[id]?.type === "agent");
    const target = folded(text);
    const mention = available.find(id => new RegExp("(?:^|\\s)@?" + folded(people[id].name) + "\\b").test(target));
    if (mention) return mention;
    if (room.artifact.type === "poster" && available.includes("clara")) return "clara";
    return available[0];
  }
  function defaultReply(room, message) {
    const artifact = room.artifact;
    if (message.attachment) return "Recibí «" + message.attachment.name + "». Quedó disponible en la conversación.";
    if (/\b(resumen|resumir|estado|resumime)\b/.test(folded(message.text))) {
      const detail = artifact.type === "poster" ? [artifact.headline, artifact.subtitle].filter(Boolean).join(" ") : artifact.points.join(" ");
      return "Vamos por " + room.versions[0].label + " de «" + artifact.name + "». " + (detail || "Podemos sumar el primer punto.");
    }
    if (/^(gracias|genial|perfecto|listo|excelente)[!.\s]*$/.test(folded(message.text))) return "Queda registrada la revisión. La última versión está en la mesa de trabajo.";
    return artifact.type === "poster"
      ? "Podemos probar un color o ajustar el texto del cartel. Decime, por ejemplo, «cambiá el color a verde»."
      : "Podemos editar el título o sumar un punto al documento. Probá con «agregá un punto: revisar el borrador con el equipo».";
  }
  function respond(state, roomId, messageId) {
    refresh(state);
    const room = getRoom(state, roomId);
    const source = room?.messages.find(message => message.id === messageId && message.author === currentUser);
    if (!source) return null;
    const existing = room.messages.find(message => message.replyTo === messageId);
    if (existing) return existing;
    const agent = respondingMember(room, source.text);
    if (!agent) return null;
    const change = requestedUpdate(room.artifact, source.text);
    const version = change ? applyEdit(room, change.patch, change.note, agent) : null;
    const text = version
      ? change.reply + " Ya podés ver la versión " + version.label + " en la mesa de trabajo."
      : change ? "La pieza ya tenía ese ajuste. Podés revisarla en la mesa de trabajo." : defaultReply(room, source);
    const reply = { ...makeMessage(agent, text, new Date()), replyTo: messageId };
    if (version) reply.versionId = version.id;
    room.messages.push(reply);
    save(state);
    return reply;
  }

  root.AgoraModel = Object.freeze({
    storageKey, currentUser, palette: Object.freeze(palette), people, load, save, getRoom, createRoom, invite, post, respond, respondingMember, edit, restore,
    get lastSaveSucceeded() { return lastSaveSucceeded; }
  });
})(typeof window !== "undefined" ? window : globalThis);
