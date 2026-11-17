# discordia-gateway

Punto único de entrada del sistema: enruta hacia los microservicios,
valida JWT, y aplica rate limiting sobre los endpoints sensibles.

## Insignia Premium pública

`GET /billing/users/:userId/premium-badge` pasa por JWT de acceso y revocación,
sobrescribe `x-user-id` con el actor autenticado y se reenvía al proxy Billing
existente. Usa un único contador Redis de 60 consultas/minuto por IP para todos
los usuarios consultados, con `429` y `Retry-After`; conserva el comportamiento
actual de fail-open del rate limiter si Redis falla. Los errores de Billing se
reenvían sin reinterpretarlos. No modifica las rutas de webhooks ni expone Billing
directamente. `BILLING_SERVICE_URL` mantiene la configuración existente.

El listado de miembros usa `POST /billing/users/premium-badges` con
`{ "userIds": ["uuid"] }`, bajo la misma autenticación y el mismo contador
compartido de 60 consultas/minuto por IP (individuales y batch). El proxy conserva
el body y no necesita interpretar información de pagos. Billing valida el límite
de 100 usuarios, UUIDs, duplicados y tamaño de JSON.

## Bot de música

`POST /music/join` permite que la web agregue el bot de `discordia-music` a un
servidor con una invitación. El gateway valida el JWT, sobrescribe `x-user-id` con
el actor autenticado y proxea a `MUSIC_SERVICE_URL` (por defecto
`http://localhost:4055`), agregando `x-internal-token` si `INTERNAL_SERVICE_TOKEN`
está configurado. El bot canjea el código con su propia cuenta y refresca su
membresía. No hay otras rutas de música expuestas.

## Setup local

Los endpoints de incidentes (/platform/*) se reenvían a discordia-notifications.
El gateway autentica y aplica el acceso de staff a /platform/incidents; no guarda
incidentes ni se conecta a Cassandra o RabbitMQ para gestionarlos.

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
