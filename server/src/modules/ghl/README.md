# Piloto de contactos GHL

Abrí una sala con una sesión de administración y elegí **GHL → Configurar conexión**. Ingresá el identificador de una subcuenta de prueba y su Private Integration Token. El servidor comprueba la identidad de la subcuenta y hace una búsqueda de solo lectura con una dirección reservada de ejemplo. La capacidad de escritura se comprueba durante el primer alta autorizada. Starter admite tokens privados sujeto a permisos por endpoint. [Documentación de planes](https://help.gohighlevel.com/support/solutions/articles/48001060529-highlevel-api)

| Operación | Contrato v3 | Scope |
|---|---|---|
| Verificar subcuenta | [GET locations/{locationId}](https://marketplace.gohighlevel.com/docs/ghl/locations/get-location/) | locations.readonly |
| Verificar contacto existente | [GET contacts/lookup](https://marketplace.gohighlevel.com/docs/ghl/contacts/lookup-contact/) | contacts.readonly |
| Crear contacto aprobado | [POST contacts](https://marketplace.gohighlevel.com/docs/ghl/contacts/create-contact/) | contacts.write |

En el panel, prepará una propuesta con nombre y correo. Una persona con rol de edición o propiedad puede aprobarla durante 30 minutos. Para corregir una propuesta, cancelala y prepará otra. La decisión queda vinculada al contenido persistido, la sala, la empresa y la generación de la conexión. Volver a conectar requiere propuestas nuevas.

El servidor guarda el token cifrado con la clave de la bóveda de Ágora. Las consultas y las altas salen únicamente hacia services.leadconnectorhq.com. Los datos del formulario permanecen fuera del contexto del modelo. El identificador devuelto por GHL queda en la tarjeta de la sala. Ante un resultado incierto, **Consultar resultado** busca el correo en la misma subcuenta. Una coincidencia acredita que el contacto existe. Para la prueba real usá una subcuenta con las automatizaciones de bienvenida desactivadas.

La migración aditiva `1240_ghl.sql` crea las tablas de conexión y propuesta. En desarrollo se aplica al arrancar. Para desplegar, respaldá la base y la clave de la bóveda y ejecutá `npm run migrate` desde server antes de servir la nueva versión. Para volver al código anterior conservá las tablas y su auditoría. Este recorrido usa petición y respuesta con token privado. OAuth, webhooks y mensajería corresponden a recorridos posteriores.
