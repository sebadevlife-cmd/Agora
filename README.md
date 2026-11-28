# Ágora

Prototipo de salas de trabajo compartidas por personas y agentes especialistas. Cada sala reúne la conversación, el equipo y una pieza con historial de versiones. La sala inicial, **Lanzamiento Forma**, contiene una campaña de mobiliario ficticia.

## Abrir el prototipo

Desde esta carpeta, con Node.js instalado, ejecutá el siguiente comando.

```powershell
node servir.mjs
```

Abrí [Ágora en tu equipo](http://127.0.0.1:4187/). El servidor escucha en la interfaz local. Para detenerlo, usá Ctrl+C. Podés elegir otro puerto asignando `$env:PORT = '4190'` antes de arrancar.

También podés abrir `dist/index.html` con doble clic. Para probar la persistencia entre recargas conviene usar siempre la misma dirección HTTP y el mismo perfil del navegador. Cada navegador administra el almacenamiento de los archivos abiertos directamente de manera diferente.

## Recorrido de prueba

1. Entrá en **Lanzamiento Forma** y escribí **Cambiá el color a verde**. Observá el cambio en el cartel, la respuesta del agente y la nueva versión asociada.
2. Abrí el historial de la pieza. Restaurá la versión anterior y comprobá que el cartel recupera su aspecto y que el historial conserva el cambio en verde.
3. Creá una sala de proyecto con un documento de trabajo, convocá a alguien del directorio e incorporá un agente especialista. Agregá un punto al documento desde esa sala y volvé a Forma para comprobar que cada pieza conserva sus cambios.
4. Recargá la página y abrí ambas salas. Los mensajes, los miembros y las versiones se conservan en el almacenamiento local del navegador cuando este lo permite.

La demo funciona sin conexión a internet. La aplicación y las imágenes se sirven desde `dist/`. Los participantes del directorio y sus intervenciones son de demostración. Un motor de reglas local interpreta cambios de color y texto y la incorporación de puntos. Las invitaciones actualizan la lista de miembros dentro del prototipo. La colaboración entre usuarios conectados desde distintos equipos, la inferencia con modelos reales y los procesos multimedia corresponden al piloto de producción.

## API del piloto

La carpeta `server/` contiene la API (fase 0): salas, mensajes, piezas con revisiones, sesiones y eventos SSE. Funciona sin Docker gracias a un Postgres embebido. Las instrucciones están en `server/README.md`. El prototipo de `dist/` sigue funcionando por su cuenta.

## Arquitectura para el piloto

**Sala** sería la unidad común para los departamentos permanentes y los proyectos transversales. Cada sala pertenecería a una organización. Una membresía relacionaría a cada persona o agente con su rol. Los mensajes, las piezas y las ejecuciones tendrían identificadores propios para vincular una petición con el trabajo que desencadena y la versión que produce.

| Componente | Responsabilidad |
| --- | --- |
| Cliente web | Mostrar el envío de inmediato, confirmar su estado con la API y dibujar la pieza con un editor específico para su tipo. |
| API y PostgreSQL | Autorizar la operación y guardar juntos el mensaje o revisión y su evento en una tabla de salida transaccional (*outbox*). Comprobar la versión de partida al editar para detectar conflictos. |
| Cola y trabajadores | Ejecutar agentes y pasos deterministas en segundo plano. Usar una clave de idempotencia por paso y una restricción de unicidad al confirmar el resultado. Registrar progreso, errores y reintentos. |
| Canal de eventos | Entregar eventos por sala a través de SSE. Tras una desconexión, reanudar desde el último cursor. Si el cursor caducó, cargar una instantánea consistente y continuar desde su posición. |
| Almacenamiento de objetos | Conservar imágenes, audio, vídeo y archivos exportados. Guardar en PostgreSQL sus referencias, tipo y relación con la revisión. Emitir accesos temporales tras comprobar permisos. |

El servidor comprobaría organización, membresía y permisos de herramienta para cada lectura, ejecución y suscripción. Las claves de los proveedores quedarían en el gestor de secretos del servidor. Un adaptador de modelos aplicaría las reglas de seudonimización y limitaría los datos enviados a cada proveedor. El registro de auditoría guardaría el actor, la herramienta, la pieza y la revisión afectada.

## Pasar de la demo al primer equipo

1. **Probar un caso completo.** En una organización de piloto, dos personas y un agente de Marketing preparan un cartel desde dos sesiones autenticadas. Conectar primero identidad, salas, chat y versiones. La modificación de la creatividad es el primer trabajo en segundo plano.
2. **Conectar una instalación a la vez.** Mantener Core e ISED operativos mientras el piloto usa el nuevo modelo. Mapear los identificadores de miembros y salas por instalación. Importar una muestra autorizada con identificadores de origen estables y repetir la importación para comprobar que conserva una sola copia de cada registro. Comparar membresías y permisos con el origen antes de habilitar escrituras en la nueva sala.
3. **Ampliar por departamento.** Tras validar el piloto, acordar qué sistema admite escrituras en cada sala durante la transición y cómo volver al anterior. Incorporar los siguientes editores y conectores de uno en uno, según los proyectos elegidos por el equipo.

### Criterios de aceptación del piloto

- Dos sesiones autorizadas ven el mismo mensaje y la misma revisión del cartel. Una sesión que se desconecta, pierde varios eventos y vuelve a entrar recupera exactamente el estado de la otra.
- Si un trabajador cae después de producir la pieza y antes de confirmar el trabajo, el reintento deja una sola revisión publicada para esa petición.
- Restaurar una revisión crea una nueva entrada atribuida a su autor y conserva las versiones intermedias. Dos ediciones simultáneas sobre la misma revisión producen un conflicto recuperable.
- Un miembro de otra organización y un usuario ajeno a la sala carecen de acceso a los mensajes, eventos, piezas y archivos, incluso cuando conocen sus identificadores. Un agente con permiso de lectura tampoco puede editar la pieza ni invocar una herramienta de publicación.
