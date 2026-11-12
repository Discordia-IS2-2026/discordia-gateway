# discordia-gateway

Punto único de entrada del sistema: enruta hacia los microservicios,
valida JWT, y aplica rate limiting sobre los endpoints sensibles.

## Setup local

Los incidentes se guardan en Cassandra, en `discordia_platform.incidents`.
El gateway crea el keyspace y la tabla al primer acceso. Configurar
`CASSANDRA_CONTACT_POINTS`, `CASSANDRA_PORT` y `CASSANDRA_LOCAL_DATACENTER`
según [.env.example](./.env.example). El usuario de Cassandra debe poder crear
el esquema y leer/escribir esa tabla.

Activos y resueltos sobreviven al reinicio del gateway y de infraestructura
mientras se conserve el volumen `cassandra_data` (no usar `docker compose down -v`
si se quieren conservar los datos). Los incidentes de la versión anterior en memoria
no se migran automáticamente. Si Cassandra no está disponible, la API responde 503.

Verificación real entre procesos: `npm run build` y `node test/incidentPersistence.cjs`
con Cassandra disponible. Crea y elimina únicamente un incidente temporal.

### Actualización de incidentes en tiempo real

Después de una publicación, resolución o eliminación, el gateway guarda un
`notification_id` en la misma escritura condicional de Cassandra. Un worker envía
`platform.status.updated` al exchange topic durable `discordia.platform` y espera
la confirmación de RabbitMQ antes de limpiar esa marca. Si el broker falla, el
pendiente sobrevive al reinicio y se reintenta. Los cambios sucesivos de un mismo
incidente pueden agruparse en una sola invalidación del estado actual.

La eliminación es lógica hasta confirmar el evento; recién entonces se borra la fila.
El esquema existente se amplía automáticamente con `notification_id` y `deleted`;
la cuenta de Cassandra necesita permiso para alterar la tabla.

Configurar `RABBITMQ_URL` (ver [.env.example](./.env.example)). El gateway declara
la cola durable `discordia-notifications.platform` antes de publicar para conservar
eventos aunque notifications no esté arrancado. Ese servicio deduplica por `eventId`
y emite por su WebSocket autenticado; la web vuelve a consultar el snapshot REST.
No se envían títulos, descripciones ni datos de staff por RabbitMQ.

La web consulta al abrir, recibir un evento, reconectar o volver a la pestaña;
no consulta periódicamente. El worker del backend revisa los pendientes cada segundo.

Prueba manual del flujo real: compilar gateway y `discordia-notifications`, configurar
`JWT_SECRET`, `DATABASE_URL` (de notifications), `RABBITMQ_URL` y `REDIS_URL`, y ejecutar
`node test/incidentRealtime.cjs`. Usa un incidente y una cola temporal, con limpieza al terminar.

```bash
npm install
cp .env.example .env   # y completar los valores reales
npm run dev
```

## Scripts disponibles

| Comando | Qué hace |
|---|---|
| `npm run dev` | Levanta el servidor con recarga automática |
| `npm run build` | Compila TypeScript a `dist/` |
| `npm start` | Corre la versión ya compilada |
| `npm run lint` | Corre ESLint sobre `src/` |
| `npm test` | Corre los tests con Jest |
| `npm run test:coverage` | Corre los tests con reporte de cobertura |

## Antes de hacer commit

Ver [`docs/TEST-GUIDE.md`](./docs/TEST-GUIDE.md) para el checklist
completo de verificación (más allá de los tests automatizados).

## Estructura del repo

Ver [`docs/FILES.md`](./docs/FILES.md) para una descripción de qué hace
cada archivo.
