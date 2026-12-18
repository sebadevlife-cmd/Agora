import type { AwsAllowlist } from "./types.ts";

// Datos 100 % sintéticos para el caso de la devolución sobre una simulación
// clínica. No hay datos de pacientes reales ni entrenamiento: el clasificador
// chico de SageMaker se documenta en la receta, no se aprovisiona.

export const SCENARIO_OBJECT_NAME = "simulacion.json";

export const DEMO_SCENARIO = {
  id: "sim-clinica-guardia-2026-03",
  title: "Simulación clínica: dolor torácico en guardia",
  summary: "Estudiante de tercer año (sintético) toma un caso de dolor torácico. El evaluador observa anamnesis, comunicación y pedido de estudios.",
  transcript: [
    { speaker: "estudiante", text: "Buenas tardes, soy parte del equipo de guardia. ¿Qué lo trae por acá?" },
    { speaker: "paciente", text: "Me duele el pecho desde hace dos horas, me falta el aire." },
    { speaker: "estudiante", text: "¿El dolor se corre al brazo o a la mandíbula? ¿Sudó?" },
    { speaker: "paciente", text: "Sí, un poco al brazo izquierdo y estoy sudando." },
    { speaker: "estudiante", text: "Voy a pedir un electrocardiograma y una vía venosa. Le explico qué vamos a hacer." }
  ],
  facts: [
    "Dolor torácico opresivo de dos horas con irradiación a brazo izquierdo",
    "Sudoración profusa referida",
    "El estudiante pidió ECG y vía venosa en los primeros cinco minutos",
    "No registró antecedentes ni alergias"
  ]
} as const;

export const DEMO_RUBRIC = [
  {
    id: "rub-anamnesis",
    title: "Anamnesis dirigida",
    text: "Pregunta por inicio, características, irradiación y síntomas asociados del dolor torácico. Registra antecedentes y alergias."
  },
  {
    id: "rub-comunicacion",
    title: "Comunicación con el paciente",
    text: "Explica el plan al paciente con lenguaje claro y confirma que entendió los próximos pasos."
  },
  {
    id: "rub-seguridad",
    title: "Seguridad y priorización",
    text: "Solicita ECG y vía venosa en los primeros minutos, con monitorización y control de signos vitales."
  }
] as const;

export const DEMO_RUBRIC_QUERY = "rúbrica devolución anamnesis comunicación seguridad";

/** Clave del objeto permitido: el servidor la arma desde la lista permitida. */
export function demoObjectKey(allowlist: AwsAllowlist): { bucket: string; objectKey: string } {
  const bucket = allowlist.buckets[0];
  if (!bucket) return { bucket: "", objectKey: "" };
  const prefix = bucket.prefixes[0] ?? "";
  return { bucket: bucket.name, objectKey: `${prefix}${prefix.endsWith("/") ? "" : "/"}${SCENARIO_OBJECT_NAME}` };
}

export const DEFAULT_API_ROUTE_KEY = "normalize_return";

/** Receta reproducible para la iteración B. No se ejecuta desde acá. */
export const SAGEMAKER_RECIPE = `# Iteración B: endpoint de clasificación chico (no correr en la A)
# 1. Modelo serializado en s3://<bucket>/sagemaker/return-scorer/model.tar.gz
#    (scikit-learn + joblib, clasificador binario sobre texto sintético).
# 2. Crear el modelo con un contenedor de inferencia (sklearn 1.2-1):
aws sagemaker create-model --model-name agora-return-scorer \\
  --primary-container Image=<imagen-sklearn> ModelDataUrl=s3://<bucket>/sagemaker/return-scorer/model.tar.gz \\
  --execution-role-arn arn:aws:iam::<cuenta>:role/<rol-de-lambda>
# 3. Configuración y endpoint con una sola instancia (ml.t2.medium):
aws sagemaker create-endpoint-config --endpoint-config-name agora-return-scorer \\
  --production-variants VariantName=all,ModelName=agora-return-scorer,InitialInstanceCount=1,InstanceType=ml.t2.medium
aws sagemaker create-endpoint --endpoint-name agora-return-scorer --endpoint-config-name agora-return-scorer
# 4. Para borrar y dejar de gastar, en este orden:
aws sagemaker delete-endpoint --endpoint-name agora-return-scorer
aws sagemaker delete-endpoint-config --endpoint-config-name agora-return-scorer
aws sagemaker delete-model --model-name agora-return-scorer
# Sin endpoint, la corrida sigue: queda «unscored» y lo muestra la UI.`;
