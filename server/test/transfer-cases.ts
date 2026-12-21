// Mismos pedidos para los tres modos. El tipo indica el camino que simula el
// proveedor en el test de integración, no una regla para el Director real.
export const cases = {
  direct: [
    "Redactá un título de tres palabras para un taller de fotografía.",
    "Prepará un subtítulo para el cartel de inscripción.",
    "Revisá la frase «Aprende a mirar» y proponé una alternativa.",
    "Diseñá una paleta de color de alto contraste para el cartel.",
    "Resumí en una línea el objetivo de un curso de iluminación básica.",
    "Proponé una imagen para una clase de retrato en exteriores.",
    "Redactá un aviso breve por cambio de horario, sin enviarlo.",
    "Prepará un mensaje de bienvenida para principiantes.",
    "Creá una lista corta de materiales para la primera práctica.",
    "Revisá la jerarquía visual de un cartel con título, precio y fecha."
  ],
  skill: [
    "Prepará tres preguntas para entender por qué eligen un curso nocturno.",
    "Analizá la motivación de quien compra una cámara y nunca la usa.",
    "Redactá una guía de entrevista a alumnos que abandonan.",
    "Identificá dos alternativas al taller que hoy usan los aficionados.",
    "Analizá cómo cambia la necesidad del alumno después de su primer evento.",
    "Prepará una entrevista para distinguir aficionados de profesionales.",
    "Revisá qué le impediría a un principiante reservar una clase.",
    "Analizá el momento en que un fotógrafo decide buscar mentoría."
  ],
  compare: [
    "Compará clases individuales y grupales según margen y aprendizaje.",
    "Analizá demanda y riesgos operativos de un taller al aire libre.",
    "Contrastá el argumento a favor y en contra de un curso intensivo.",
    "Compará la experiencia de un alumno remoto con la de uno presencial.",
    "Evaluá dos estrategias de lanzamiento, alianzas y lista de espera.",
    "Compará los riesgos pedagógicos y logísticos de una salida nocturna."
  ],
  explicit: ["@Clara, revisá el cartel.", "@Clara, sugerí un color para el fondo."],
  silent: ["@Julia, ¿qué te parece el horario?", "Julia, revisá el precio.", "@Julia, te paso las fechas mañana.", "Gracias."]
};
