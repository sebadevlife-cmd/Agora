# Piloto del Director en Transfer

La configuración se lee al iniciar el servidor y los workers. Se necesita el UUID de la sala Transfer del espacio autorizado, obtenido del listado de salas con la sesión del responsable. Una sala con el mismo nombre nunca activa el piloto. Sin ID o sin modo se conserva el comportamiento actual. El piloto no requiere migraciones adicionales.

| Variante | DIRECTOR_PILOT_MODE | Encargos sin destinatario explícito |
|---|---|---|
| A | classic | Enrutamiento existente |
| B | skills | El Director usa las herramientas y skills que ya tiene asignadas |
| C | adaptive | Como B, con una consulta opcional de hasta dos análisis independientes |

Antes de activar, verificar el Director configurado y las skills habilitadas en Transfer. El piloto no concede permisos ni incorpora skills automáticamente. Si no hay un Director configurado se mantiene la selección existente por rol y orden de incorporación.

```dotenv
DIRECTOR_PILOT_ROOM_ID=<UUID de Transfer>
DIRECTOR_PILOT_MODE=adaptive
```

Aplicar la misma configuración a servidor y workers. Para volver al flujo original, dejar terminar los pedidos de prueba, cambiar el modo a classic y reiniciar los procesos. Los pedidos encolados conservan su asignación. Una instancia sin el piloto activo no ofrece nuevas consultas.

## Alcance

- El cambio se limita a mensajes humanos de trabajo y traslados confirmados desde Roomy. Se conservan las menciones explícitas, el silencio entre personas, las aprobaciones y los workflows existentes.
- El Director puede consultar una vez por turno. Cada análisis recibe un título y una consigna seudonimizada de hasta 1200 caracteres, sin chat, archivos, herramientas, memoria ni capacidad de subdelegar. El resultado plegado es texto, nunca una acción. El Director conserva la tarea y la síntesis.
- El proveedor, los permisos de sala y el registro de uso pasan por el runtime existente. El consumo se imputa al mismo job. Si hay max_cost o un límite duro aplicable, se comprueba el gasto entre consultas secuenciales. Sin esos límites se permite el paralelismo. La comprobación no reserva el coste de una llamada en curso.
- Se omiten los reintentos de seguimiento rutinarios del turno. Los objetivos programados explícitamente y los temporizadores previos siguen vigentes.

## Verificación

Desde server, con Node 24, dependencias instaladas y sin TEST_DATABASE_URL para usar una base temporal en memoria.

```sh
npm run typecheck
npm test -- test/director-pilot.test.ts test/roomy-handoff.test.ts
node --test ../scripts/roomy-panel.test.cjs
```

La última prueba usa Playwright y Chromium. El banco de server/test/transfer-cases.ts contiene 30 mensajes. El test los ejecuta en A, B y C con un proveedor simulado que selecciona acciones programadas. Comprueba enrutamiento, cantidad de llamadas, cierres y silencio. No mide la calidad del modelo ni el ahorro.

Para una comparación con modelo real, usar el mismo modelo, versión, presupuesto, skills y estado inicial aislado en las tres tandas. Desactivar los envíos externos. Empezar con un pedido simple, uno que necesite una skill y una comparación. Comprobar el acuse, la Mesa y el cierre en la sala y por Roomy. No forzar consultas en la comparación. Valorar cada resultado sin ver el modo según exactitud, evidencia y siguiente paso. Registrar fallos y detener el ensayo si aparece una acción sin aprobación, exposición de PII o actividad en otra sala.

Esta consulta de solo lectura agrupa las llamadas por pedido sin leer contenido. Pasar como parámetros el UUID de la sala y los extremos de la ventana de prueba. Etiquetar cada tanda por configuración, ya que las menciones explícitas conservan el enrutamiento clásico. Los mensajes humanos sin intervención no producen jobs. El coste del chat privado de Roomy se contabiliza aparte.

```sql
SELECT j.payload->>'messageId' AS pedido,
       count(DISTINCT j.id) AS trabajos,
       count(u.id) AS intentos_llm,
       coalesce(sum(u.input_tokens + u.output_tokens), 0) AS tokens,
       coalesce(sum(u.cost_usd), 0) AS coste_usd,
       max(j.finished_at) - min(j.created_at) AS duracion,
       bool_and(j.status = 'succeeded') AS trabajos_ok
FROM job j
LEFT JOIN llm_usage u ON u.job_id = j.id AND u.org_id = j.org_id
WHERE j.room_id = $1 AND j.kind = 'agent.reply' AND j.payload ? 'directorId'
  AND j.created_at >= $2 AND j.created_at < $3
GROUP BY j.payload->>'messageId';
```

Contrastar los trabajos con el cierre real. Una ejecución técnica correcta puede terminar por presupuesto o sin resolver el pedido.
