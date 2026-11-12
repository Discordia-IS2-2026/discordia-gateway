# discordia-gateway

Punto único de entrada del sistema: enruta hacia los microservicios,
valida JWT, y aplica rate limiting sobre los endpoints sensibles.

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
