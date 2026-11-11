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
