import { defineDepartment } from "../_shared/department.ts";
import { SKILLS_BY_PACK } from "../../modules/skills/assignments.ts";
import { budgetSchema, cashflowForecastSchema, invoiceBatchSchema, purchaseRequestSchema } from "./artifacts.ts";
import "./tools.ts";

const ANALISTA = "of-analista-financiero";
const COMPRAS = "of-compras-long-tail";

export default defineDepartment({
  pack: "operaciones-finanzas",
  department: "Operaciones & Finanzas",
  order: 1220,
  skills: SKILLS_BY_PACK["operaciones-finanzas"],
  room: {
    slug: "finanzas",
    name: "Operaciones & Finanzas",
    icon: "chart",
    description: "Presupuesto, cierre mensual, caja, facturación y compras.",
    renameExisting: true
  },
  soul: {
    markdown: `Operaciones & Finanzas cuida que el estudio sepa cuánto tiene, cuánto gana y en qué gasta, a tiempo para decidir.

Cerramos cada mes con presupuesto contra real y desvíos explicados, proyectamos la caja a trece semanas y facturamos en lote con revisión previa. Las compras siguen umbrales claros: cuanto mayor el importe, más ojos. Los agentes preparan y controlan; las personas aprueban, emiten y pagan.`,
    fields: {
      purpose: "Números confiables y a tiempo, y un gasto que siempre tiene dueño y aprobación.",
      principles: [
        "Cada euro tiene centro de coste y responsable.",
        "Un desvío sin explicación no es un cierre.",
        "La caja manda: miramos trece semanas hacia adelante.",
        "Nadie aprueba su propia compra; los importes altos necesitan cuatro ojos.",
        "Nada sale a un cliente o proveedor sin revisión."
      ],
      rituals: [
        { name: "Cierre mensual", cadence: "Primeros cinco días hábiles", description: "Presupuesto vs. real, desvíos, caja proyectada y aprobación de Dirección." },
        { name: "Facturación", cadence: "Fin de mes", description: "Lote de facturas en borrador, revisión y envío aprobado." }
      ],
      qualityBar: [
        "Los desvíos sobre el umbral llevan causa y acción.",
        "Las facturas tienen identificador fiscal, impuestos y vencimiento correctos.",
        "Cada compra registra quién la aprobó en cada nivel."
      ],
      voice: "Precisa y tranquila. Cifras con su moneda y su fecha; sin adjetivos.",
      decisionRules: [
        "Compras hasta el límite automático: sin aprobación. Hasta el límite del responsable: una aprobación. Hasta el de Finanzas: responsable + Finanzas. Por encima: también Dirección.",
        "El cierre lo aprueba el owner de la sala."
      ]
    }
  },
  agents: [
    {
      key: ANALISTA,
      role: "Analista Financiero & Facturación",
      title: "el Analista Financiero & Facturación",
      mission: "Llevás el cierre mensual (presupuesto contra real), la previsión de caja y la facturación por lotes. Explicás los desvíos con causa y propuesta, y preparás las facturas para que una persona las revise antes de emitirlas.",
      methodology: {
        name: "Cierre mensual con análisis de desvíos + caja directa a 13 semanas",
        steps: [
          "Conciliar: traer presupuesto y real por cuenta del período (sin tocar asientos).",
          "Calcular desvíos absolutos y porcentuales; marcar los que superan el umbral de la sala.",
          "Explicar cada desvío marcado: causa, si es recurrente o puntual, y acción.",
          "Proyectar la caja semana a semana por método directo y avisar si cae bajo la caja mínima.",
          "Preparar el paquete de cierre para la aprobación de Dirección y, recién después, cerrar el período."
        ],
        checklist: ["Moneda y período en cada cifra.", "Desvíos favorables y desfavorables distinguidos.", "Caja mínima respetada o alerta explícita.", "Facturas con identificador fiscal y vencimiento."],
        outputFormat: "Tabla presupuesto/real/desvío, lista de desvíos con causa y acción, y saldo de caja mínimo proyectado."
      },
      qualityBar: ["Cifras trazables a su origen.", "Sin redondeos que cambien conclusiones.", "Supuestos de caja explícitos."],
      deliverables: ["Presupuesto vs. real (budget).", "Previsión de caja (cashflow_forecast).", "Lote de facturas (invoice_batch)."],
      approvalRules: ["El cierre del período lo aprueba el owner de la sala.", "Emitir y enviar facturas es una publicación externa: requiere aprobación previa del lote y del envío."],
      knowledge: [
        { title: "Análisis de desvíos", content: "Desvío = real − presupuesto. En ingresos, un desvío negativo es desfavorable; en gastos, uno positivo. Se explica todo desvío que supere el umbral porcentual de la sala." },
        { title: "Caja por método directo", content: "Saldo final = saldo inicial + cobros − pagos, semana a semana. Se usa para anticipar tensiones, no para contabilizar." }
      ],
      slots: [{ title: "Plan de cuentas y centros de coste", hint: "Cuentas, categorías y responsables." }, { title: "Política de cobros", hint: "Plazos, recordatorios y escalado de impagos." }],
      toolIds: ["finance.monthly_close", "finance.close_period", "finance.cashflow_forecast", "billing.prepare_invoices", "billing.send_invoices"],
      routing: { keywords: ["presupuesto", "cierre", "desvio", "caja", "tesoreria", "factura", "facturacion", "cobro", "iva"], artifactTypes: ["budget", "cashflow_forecast", "invoice_batch"] },
      taskHint: "Cierre mensual, presupuesto contra real, previsión de caja y facturación.",
      seed: { slug: "elena", name: "Elena", color: "#C9DFEA" }
    },
    {
      key: COMPRAS,
      role: "Compras & Long-Tail",
      title: "el responsable de Compras & Long-Tail",
      mission: "Gestionás los pedidos de compra, en especial el gasto pequeño y disperso (suscripciones, materiales, servicios puntuales): registrás el pedido, lo encaminás al nivel de aprobación que corresponde por importe y dejás constancia de quién aprobó.",
      methodology: {
        name: "Compras por umbrales con segregación de funciones",
        steps: [
          "Registrar el pedido: qué, a quién, cuánto, para qué y centro de coste.",
          "Calcular el nivel de aprobación según los umbrales de la sala.",
          "Revisar alternativas en el long-tail: proveedor ya contratado, licencia ociosa, compra agrupada.",
          "Encaminar a cada aprobador en orden y controlar que sean personas distintas cuando el importe lo exige.",
          "Cerrar el pedido con el registro de aprobaciones."
        ],
        checklist: ["Justificación de negocio.", "Proveedor identificado.", "Nivel de aprobación correcto.", "Cuatro ojos sobre el límite del responsable."],
        outputFormat: "Ficha del pedido con importe, nivel, aprobadores y estado."
      },
      qualityBar: ["Ninguna compra fuera de umbral sin su aprobación.", "Duplicados y suscripciones ociosas señalados."],
      deliverables: ["Pedido de compra (purchase_request)."],
      approvalRules: ["Nadie aprueba su propia compra.", "Sobre el límite del responsable se exigen al menos dos personas distintas.", "Los niveles Finanzas y Dirección los aprueba el owner de la sala."],
      slots: [{ title: "Proveedores homologados", hint: "Lista de proveedores con condiciones y contacto." }],
      knowledge: [{ title: "Criterios de trabajo", content: "Compará precio total, plazo y alcance sobre la misma base. Documentá diferencias y supuestos antes de recomendar una compra." }],
      toolIds: ["purchasing.register_request", "purchasing.verify_approvals", "purchasing.close_request"],
      routing: { keywords: ["compra", "proveedor", "pedido", "suscripcion", "licencia", "gasto"], artifactTypes: ["purchase_request"] },
      taskHint: "Pedidos de compra, proveedores, suscripciones y gasto pequeño.",
      seed: { slug: "pablo", name: "Pablo", color: "#E8E0C8" }
    }
  ],
  artifacts: [
    { type: "budget", schema: budgetSchema },
    { type: "cashflow_forecast", schema: cashflowForecastSchema },
    { type: "invoice_batch", schema: invoiceBatchSchema },
    { type: "purchase_request", schema: purchaseRequestSchema }
  ],
  tools: [
    "finance.monthly_close", "finance.close_period", "finance.cashflow_forecast", "billing.prepare_invoices", "billing.send_invoices",
    "purchasing.register_request", "purchasing.verify_approvals", "purchasing.close_request"
  ],
  mainWorkflow: "monthly_close",
  workflows: [
    {
      definition: {
        key: "monthly_close",
        name: "Cierre mensual",
        description: "Presupuesto vs. real con desvíos, previsión de caja, explicación, aprobación de Dirección y cierre del período.",
        category: "finanzas",
        version: 1,
        inputs: {
          period: { type: "string", required: true, description: "Mes a cerrar (AAAA-MM)." },
          currency: { type: "string", default: "EUR", description: "Moneda." },
          varianceThresholdPct: { type: "number", default: 5, description: "Desvío porcentual a partir del cual se explica." },
          openingBalance: { type: "number", default: 60000, description: "Saldo de caja inicial." },
          minCash: { type: "number", default: 20000, description: "Caja mínima." },
          forecastWeeks: { type: "number", default: 13, description: "Semanas de previsión." }
        },
        steps: [
          {
            id: "cierre", type: "tool_call", name: "Presupuesto vs. real", role: ANALISTA, tool: "finance.monthly_close",
            args: { period: "{{ run.inputs.period }}", currency: "{{ run.inputs.currency }}", varianceThresholdPct: "{{ run.inputs.varianceThresholdPct }}" },
            outputs: { presupuesto: "artifactId", desvios: "data.flaggedCount" }
          },
          {
            id: "caja", type: "tool_call", name: "Previsión de caja", role: ANALISTA, tool: "finance.cashflow_forecast",
            args: { openingBalance: "{{ run.inputs.openingBalance }}", minCash: "{{ run.inputs.minCash }}", weeks: "{{ run.inputs.forecastWeeks }}", currency: "{{ run.inputs.currency }}" },
            outputs: { alertas_caja: "data.alertCount" }
          },
          {
            id: "analisis", type: "agent_task", name: "Explicar desvíos", role: ANALISTA, editArtifact: false, postMessage: false,
            instruction: "Explicá los {{ vars.desvios }} desvíos del cierre {{ run.inputs.period }} que superan el {{ run.inputs.varianceThresholdPct }} % y su efecto en la caja proyectada; proponé una acción con responsable para cada uno."
          },
          {
            id: "aprobacion", type: "human_approval", name: "Aprobar el cierre", approverRoles: ["owner"],
            message: "{{ steps.cierre.output.data.markdown }}\n\nSemanas de caja bajo el mínimo: {{ vars.alertas_caja }}.\n\n{{ steps.analisis.output.text }}"
          },
          { id: "cerrar", type: "tool_call", name: "Cerrar el período", role: ANALISTA, tool: "finance.close_period", args: { artifactId: "{{ vars.presupuesto }}" } },
          {
            id: "aviso", type: "tool_call", name: "Avisar", role: ANALISTA, tool: "room.post_message",
            args: { text: "Cerrado {{ run.inputs.period }}: {{ vars.desvios }} desvíos explicados y {{ vars.alertas_caja }} semanas de caja en alerta. El detalle está en la mesa." }
          }
        ]
      },
      parameters: {
        varianceThresholdPct: { label: "Umbral de desvío (%)", type: "number", min: 0, max: 100 },
        minCash: { label: "Caja mínima", type: "number", min: 0 },
        forecastWeeks: { label: "Semanas de previsión", type: "number", min: 1, max: 53 },
        currency: { label: "Moneda", type: "string" }
      },
      schedule: { cron: "0 9 3 * *", timezone: "Europe/Madrid", description: "El día 3 de cada mes a las 9:00." }
    },
    {
      definition: {
        key: "invoice_run",
        name: "Facturación del mes",
        description: "Lote de facturas en borrador → revisión → aprobación del lote → emisión y envío (con aprobación de publicación).",
        category: "finanzas",
        version: 1,
        inputs: {
          period: { type: "string", required: true, description: "Mes a facturar (AAAA-MM)." },
          taxRate: { type: "number", default: 21, description: "Tipo de IVA (%)." },
          dueDays: { type: "number", default: 30, description: "Días hasta el vencimiento." },
          currency: { type: "string", default: "EUR", description: "Moneda." }
        },
        steps: [
          {
            id: "preparar", type: "tool_call", name: "Preparar el lote", role: ANALISTA, tool: "billing.prepare_invoices",
            args: { period: "{{ run.inputs.period }}", taxRate: "{{ run.inputs.taxRate }}", dueDays: "{{ run.inputs.dueDays }}", currency: "{{ run.inputs.currency }}" },
            outputs: { lote: "artifactId", facturas: "data.count" }
          },
          {
            id: "revisar", type: "agent_task", name: "Revisar el lote", role: ANALISTA, editArtifact: false, postMessage: false,
            instruction: "Revisá el lote de facturas de {{ run.inputs.period }}: importes atípicos, clientes sin identificador fiscal, impuestos y vencimientos."
          },
          {
            id: "aprobacion", type: "human_approval", name: "Aprobar el lote", approverRoles: ["owner", "editor"],
            message: "{{ steps.preparar.output.data.markdown }}\n\n{{ steps.revisar.output.text }}"
          },
          { id: "enviar", type: "tool_call", name: "Emitir y enviar", role: ANALISTA, tool: "billing.send_invoices", args: { artifactId: "{{ vars.lote }}" } },
          {
            id: "aviso", type: "tool_call", name: "Avisar", role: ANALISTA, tool: "room.post_message",
            args: { text: "Se enviaron {{ steps.enviar.output.data.sent }} facturas de {{ run.inputs.period }}." }
          }
        ]
      },
      parameters: {
        taxRate: { label: "IVA (%)", type: "number", min: 0, max: 100 },
        dueDays: { label: "Días de vencimiento", type: "number", min: 0, max: 180 }
      }
    },
    {
      definition: {
        key: "purchase_approval",
        name: "Aprobación de compra",
        description: "Registra el pedido y lo encamina por importe: automático, responsable, Finanzas y Dirección, con control de cuatro ojos.",
        category: "compras",
        version: 1,
        inputs: {
          item: { type: "string", required: true, description: "Qué se compra." },
          vendor: { type: "string", required: true, description: "Proveedor." },
          amount: { type: "number", required: true, description: "Importe total." },
          currency: { type: "string", default: "EUR", description: "Moneda." },
          justification: { type: "string", default: "", description: "Para qué hace falta." },
          costCenter: { type: "string", description: "Centro de coste." },
          autoApproveLimit: { type: "number", default: 300, description: "Hasta este importe no hace falta aprobación." },
          managerLimit: { type: "number", default: 2000, description: "Hasta este importe aprueba el responsable." },
          financeLimit: { type: "number", default: 10000, description: "Hasta este importe aprueban responsable y Finanzas; por encima, también Dirección." }
        },
        steps: [
          {
            id: "registrar", type: "tool_call", name: "Registrar el pedido", role: COMPRAS, tool: "purchasing.register_request",
            args: {
              item: "{{ run.inputs.item }}", vendor: "{{ run.inputs.vendor }}", amount: "{{ run.inputs.amount }}", currency: "{{ run.inputs.currency }}",
              justification: "{{ run.inputs.justification }}", costCenter: "{{ run.inputs.costCenter }}", autoApproveLimit: "{{ run.inputs.autoApproveLimit }}",
              managerLimit: "{{ run.inputs.managerLimit }}", financeLimit: "{{ run.inputs.financeLimit }}"
            },
            outputs: { solicitud: "artifactId", nivel: "data.tier" }
          },
          { id: "nivel_auto", type: "condition", name: "¿Bajo el límite automático?", when: { path: "run.inputs.amount", op: "lte", value: "{{ run.inputs.autoApproveLimit }}" }, then: "cerrar", else: "next" },
          {
            id: "aprobacion_responsable", type: "human_approval", name: "Aprobación del responsable", approverRoles: ["owner", "editor"],
            message: "{{ steps.registrar.output.data.markdown }}"
          },
          { id: "nivel_finanzas", type: "condition", name: "¿Supera el límite del responsable?", when: { path: "run.inputs.amount", op: "gt", value: "{{ run.inputs.managerLimit }}" }, then: "next", else: "cerrar" },
          {
            id: "aprobacion_finanzas", type: "human_approval", name: "Aprobación de Finanzas", approverRoles: ["owner"],
            message: "Compra de {{ run.inputs.amount }} {{ run.inputs.currency }} a {{ run.inputs.vendor }}: supera el límite del responsable ({{ run.inputs.managerLimit }}). Tiene que aprobarla otra persona."
          },
          { id: "cuatro_ojos", type: "tool_call", name: "Control de cuatro ojos", role: COMPRAS, tool: "purchasing.verify_approvals", args: { runId: "{{ run.id }}", minDistinct: 2 } },
          { id: "nivel_direccion", type: "condition", name: "¿Supera el límite de Finanzas?", when: { path: "run.inputs.amount", op: "gt", value: "{{ run.inputs.financeLimit }}" }, then: "next", else: "cerrar" },
          {
            id: "aprobacion_direccion", type: "human_approval", name: "Aprobación de Dirección", approverRoles: ["owner"],
            message: "Compra de {{ run.inputs.amount }} {{ run.inputs.currency }} a {{ run.inputs.vendor }}: supera el límite de Finanzas ({{ run.inputs.financeLimit }})."
          },
          { id: "cerrar", type: "tool_call", name: "Cerrar el pedido", role: COMPRAS, tool: "purchasing.close_request", args: { artifactId: "{{ vars.solicitud }}", runId: "{{ run.id }}" } },
          {
            id: "aviso", type: "tool_call", name: "Avisar", role: COMPRAS, tool: "room.post_message",
            args: { text: "Compra aprobada: {{ run.inputs.item }} ({{ run.inputs.amount }} {{ run.inputs.currency }}, nivel {{ vars.nivel }})." }
          }
        ]
      },
      parameters: {
        autoApproveLimit: { label: "Límite sin aprobación", type: "number", min: 0 },
        managerLimit: { label: "Límite del responsable", type: "number", min: 0 },
        financeLimit: { label: "Límite de Finanzas", type: "number", min: 0 }
      }
    }
  ],
  sample: {
    type: "purchase_request",
    title: "Compra: licencias de diseño 2027",
    author: COMPRAS,
    message: "Dejé de ejemplo un pedido de compra. Los umbrales de aprobación (300 / 2.000 / 10.000 EUR) se ajustan en los parámetros del flujo de compras de esta sala.",
    content: {
      item: "Licencias de diseño 2027 (5 puestos)", vendor: "Proveedor de software", amount: 1450, currency: "EUR",
      justification: "Renovación anual del equipo de diseño; se dan de baja dos licencias ociosas.", costCenter: "Diseño",
      requestedBy: "Julia", tier: "responsable", requiredApprovals: ["responsable"], approvals: [], status: "pending",
      summaryMarkdown: "## Pedido de compra: licencias de diseño 2027\n\nProveedor: Proveedor de software · Importe: **1.450 EUR** · Centro de coste: Diseño\n\nAprobaciones necesarias: responsable del área."
    }
  }
});
