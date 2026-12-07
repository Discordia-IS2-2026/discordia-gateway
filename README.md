# discordia-gateway

Punto único de entrada del sistema: enruta hacia los microservicios,
valida JWT, y aplica rate limiting sobre los endpoints sensibles.

## Ajustes administrativos de puntos

Todo `/billing/staff/*` exige `requireStaff` y verificación de sesión en Redis
**fail-closed**, antes del proxy genérico. Se preserva el Bearer original para que
Billing y Users lo verifiquen por su cuenta. Redis caído, timeout o marca de
revocación inválida: 503 sin reenviar a Billing. La autorización sigue el modelo
de suspensión: rol global del JWT y sesión no revocada, sin consultar el rol actual
en PostgreSQL desde Gateway.

Solo `POST /billing/staff/users/:userId/point-adjustments` consume una cuota
distribuida propia de **5 solicitudes por minuto por administrador** por defecto:

```dotenv
STAFF_POINT_ADJUSTMENT_RATE_LIMIT_MAX_ATTEMPTS=5
STAFF_POINT_ADJUSTMENT_RATE_LIMIT_WINDOW_SECONDS=60
```

Las lecturas de saldo/movimientos no consumen esa cuota, pero sí verifican staff
y revocación. Los reintentos con la misma clave cuentan y conservan la clave.
429 incluye `Retry-After`; CORS expone también `Idempotency-Replayed` para estas
rutas. No se crean excepciones públicas ni se exponen webhooks.

Contrato, rutas canónicas, pruebas y configuración pendiente de Infra:
[docs/staff-point-adjustments.md](docs/staff-point-adjustments.md).

## Inicio de compras de Puntos

Solo `POST /billing/me/point-purchases` tiene un límite específico **por usuario
autenticado**, después de validar JWT y revocación, antes del proxy a Billing.
No usa `x-user-id`, body, IP, `X-Forwarded-For` ni `Idempotency-Key` para elegir la
cuota: usa exclusivamente el `sub` UUID del JWT validado (`req.user.id`). Se
sobrescribe la identidad antes de reenviar, como en las demás rutas Billing.

Configuración (valores predeterminados):

```dotenv
POINT_PURCHASE_RATE_LIMIT_MAX_ATTEMPTS=5
POINT_PURCHASE_RATE_LIMIT_WINDOW_SECONDS=60
```

Es una ventana fija que comienza con el primer intento: hasta 5 requests en 60
segundos, sin una cuota adicional de burst. Se validan enteros positivos (máximo
10000 intentos y 86400 segundos); valores inválidos impiden el arranque y cero no
deshabilita la protección. Todas las réplicas deben usar la misma configuración,
el mismo Redis y la misma base lógica Redis.

El middleware existente incorpora una modalidad opt-in `scope: "user"`. Su
script Lua ejecuta incremento y vencimiento atómicamente sobre una sola clave:
`ratelimit:billing-point-purchases:user:<uuid-normalizado>`. Redis serializa los
intentos entre instancias; no hay contadores en memoria ni una carrera entre
INCR y EXPIRE. Un contador previo sin TTL se repara en el mismo script. Los
límites preexistentes por IP y su política de fallos no se modifican.

- Al exceder la cuota: **429**, `application/problem+json`, código
  `POINT_PURCHASE_RATE_LIMITED`, `Cache-Control: no-store` y `Retry-After` con los
  segundos restantes redondeados hacia arriba, mínimo 1. Los rechazos no prolongan
  la ventana. CORS permite leer `Retry-After` desde Web.
- Si Redis falla, devuelve un resultado inválido o no responde en 1 segundo:
  **503** `POINT_PURCHASE_RATE_LIMIT_UNAVAILABLE`, con `Retry-After: 1`, sin llegar
  a Billing. Esta cuota es fail-closed solo para este POST; las rutas staff tienen
  su propia política fail-closed, descrita arriba. El log nuevo registra un
  código fijo, no errores crudos, identidades, cuerpos ni secretos.
- Sin JWT de acceso válido o sin un `sub` UUID válido: 401, sin consumir cuota.
- GET de catálogo/compras/wallet/movimientos, operaciones Premium y webhooks
  conservan su tratamiento anterior. El listener webhook de Billing sigue
  separado; el Gateway sigue rechazando `/billing/webhooks`.

### Idempotencia y recuperación

`GET /billing/me/point-purchases?status=PENDING_PAYMENT&limit=20&cursor=...`
usa el proxy autenticado `/billing` existente, sin una ruta alternativa ni un
segundo proxy. Conserva los parámetros de paginación/filtro, sustituye `x-user-id`
por el actor del JWT y preserva Problem Details y `Cache-Control: no-store`.
No consume la cuota de creación de compras. Billing filtra por ese actor y solo
lee PostgreSQL; el listado no consulta Mercado Pago ni modifica operaciones.

**Todos** los POST cuentan, incluso si repiten `Idempotency-Key`: eximir claves
suministradas por el cliente permitiría eludir el límite. El Gateway no lee ni
consume el body, no cambia la clave, no genera otra y no reintenta el proxy.
Un 429/503 generado por el limiter no llegó a Billing. Respetar `Retry-After` y
reintentar con **la misma clave y parámetros**, no crear una clave nueva para
sortear un error. Puede consultarse el estado de la compra por GET mientras se
espera; los workers de recuperación de Billing no dependen de esta cuota.

La idempotencia de Billing, no el rate limiter, evita órdenes o créditos
duplicados. Si el contador Redis responde después de nuestro timeout, puede haber
consumido cuota aunque hayamos devuelto 503; no se envía luego la compra a Billing.
Una pérdida/failover de datos Redis puede reiniciar temporalmente la cuota, pero
no elimina las restricciones financieras persistentes de Billing. Esta entrega
no cambia políticas antiguas de revocación, healthchecks o fail-open de otras rutas.

### Verificación

```bash
npm test -- --runInBand
npm run test:integration
npx tsc --noEmit
npm run lint
npm run build
```

Los HTTP tests ejercitan JWT, proxy real a un Billing simulado, identidad,
preservación de claves/cuerpos y aislamiento de rutas. La integración requiere
Docker: levanta **su propio Redis 7 temporal**, enlazado a un puerto aleatorio de
loopback, sin volumen persistente; prueba dos instancias lógicas Express con dos
clientes Redis independientes, concurrencia, TTL, reintentos y fallos, y elimina
el contenedor. No usa el Redis habitual ni llama a Mercado Pago o Billing real.
La prueba no equivale a un despliegue productivo con balanceador/failover Redis.
Redis debe permitir EVAL y las operaciones INCR/PTTL/PEXPIRE del script.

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
| `npm run test:integration` | HTTP con dos instancias lógicas y Redis temporal en Docker |
| `npm run test:coverage` | Corre los tests con reporte de cobertura |

## Antes de hacer commit

Ver [`docs/TEST-GUIDE.md`](./docs/TEST-GUIDE.md) para el checklist
completo de verificación (más allá de los tests automatizados).

## Estructura del repo

Ver [`docs/FILES.md`](./docs/FILES.md) para una descripción de qué hace
cada archivo.
