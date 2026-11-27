# Seguridad del proxy administrativo de puntos

## Ownership y contrato

Gateway protege el acceso HTTP. Billing conserva las reglas financieras,
idempotencia, compensaciones y transacciones. Users verifica la sesión y consulta
al destinatario mediante su contrato privado. Gateway no consulta bases de otros
servicios, no calcula saldos ni genera operaciones financieras.

Rutas actuales, siempre autenticadas:

- `GET /billing/staff/users/:userId/wallet`
- `GET /billing/staff/users/:userId/wallet/movements`
- `POST /billing/staff/users/:userId/point-adjustments`

Todas las rutas del subárbol `/billing/staff`, incluso futuras o desconocidas y
otros métodos, pasan por `requireStaff` y revocación fail-closed. No hay fallback
al proxy genérico que pueda evitar los controles. OPTIONS de preflight conserva
el middleware CORS existente y no llega a Billing ni ejecuta operaciones.

## Flujo

1. CORS/tracing y comprobación de ruta canónica.
2. Autenticación del JWT de acceso con la clave configurada.
3. `requireStaff`: el rol de plataforma debe ser `staff` en el JWT validado.
4. UUID e `iat` válidos y consulta Redis de `password_revoked:<uuid>`.
   La expiración la verifica `jwt.verify()` en `authenticate`, igual que en las
   rutas staff existentes; no se agrega `tokenExpiresAt` ni otra comprobación
   exclusiva de `exp`. Billing y Users mantienen su validación independiente.
5. Solo para POST de ajustes: contador Lua atómico por administrador.
6. Sustitución de headers de identidad por la identidad del JWT y proxy a Billing.

La ruta staff se monta antes de `checkRevocation` legacy, que conserva su política
previa en las demás rutas. Así no se consulta dos veces Redis por cada operación
administrativa. Se mantienen íntegros Authorization, Idempotency-Key, body y query.
No hay reintentos automáticos de POST por parte de Gateway.

El JWT representa el rol al emitirse. No se reconsulta PostgreSQL para el actor;
un cambio de rol o estado exige revocar la sesión para cortar el acceso inmediato.
Es el modelo acordado con Users para suspensión y ajustes. No se otorga autoridad
por `x-user-id`, `x-user-role`, IP, body, UUID destinatario ni Idempotency-Key.

## Fallos y rate limiting

Configuración independiente de las compras de puntos:

```dotenv
STAFF_POINT_ADJUSTMENT_RATE_LIMIT_MAX_ATTEMPTS=5
STAFF_POINT_ADJUSTMENT_RATE_LIMIT_WINDOW_SECONDS=60
```

Enteros positivos; máximos 10000 solicitudes y 86400 segundos. Una configuración
inválida impide iniciar Gateway; cero no desactiva la protección. Todas las réplicas
deben compartir configuración, Redis y la misma base lógica Redis.

Cuota de ventana fija, desde el primer intento:

`ratelimit:billing-staff-point-adjustments:user:<sub-uuid-normalizado>`

El script existente ejecuta INCR, PTTL y PEXPIRE en una operación Redis. Repara
contadores sin TTL. No hay cuota por destinatario ni contadores locales; múltiples
instancias y solicitudes concurrentes comparten la misma cuota. Necesita permisos
Redis para GET, EVAL y los comandos del script. No usa RabbitMQ ni otra base.

| HTTP | Código/resultado | Se reenvía a Billing |
| --- | --- | --- |
| 400 | INVALID_BILLING_PATH (ruta ambigua) | No |
| 401 | JWT ausente/inválido, identidad inválida o sesión revocada | No |
| 403 | requireStaff: JWT sin rol staff | No |
| 429 | STAFF_POINT_ADJUSTMENT_RATE_LIMITED | No |
| 503 | STAFF_SESSION_VERIFICATION_UNAVAILABLE | No |
| 503 | STAFF_POINT_ADJUSTMENT_RATE_LIMIT_UNAVAILABLE | No |
| HTTP de Billing | Respuesta y Problem Details originales | Sí |

Revocación y contador tienen timeout de un segundo cada uno. Redis caído, marca
de revocación malformada, respuesta de contador inválida o timeout fallan cerrados.
429 devuelve Retry-After con segundos restantes, redondeados arriba y mínimo uno.
Los 503 de estas verificaciones devuelven Retry-After: 1. Logs con códigos fijos,
sin JWT, URLs Redis, errores crudos ni datos del ajuste.

La cuota cuenta todos los intentos que llegan al contador, incluyendo replays y
rechazos de negocio de Billing. Eximir Idempotency-Key permitiría evadir el límite.
Tras 429/503 conservar la misma clave y parámetros y respetar Retry-After. Lecturas
staff verifican revocación pero no consumen esa cuota. Premium y compras de puntos
mantienen sus límites y tratamiento anteriores.

Si Redis aplica un incremento después del timeout puede consumir cuota sin haber
reenviado la solicitud; no se ejecuta luego el proxy en segundo plano. La cuota no
reemplaza la idempotencia de Billing. Un failover con pérdida de datos Redis podría
reiniciar la cuota, pero no modifica el ledger ni el registro idempotente de Billing.

## Rutas alternativas y CORS

Se rechazan rutas Billing con escapes porcentuales en el path, dobles barras,
backslashes, segmentos `.`/`..`, punto y coma o formas absolutas ambiguas. También
se rechazan variantes de mayúsculas de los prefijos Billing/staff. No se normaliza
ni redirige una operación financiera: el cliente debe enviar la ruta canónica.
La codificación de query strings (por ejemplo el cursor) no cambia.

Prefijos raíz codificados que no coinciden con `/billing` no tienen proxy y no se
reenvían. No se interpretan headers de reescritura ni overrides de método como
autorización. El proxy conserva el JWT para la segunda verificación en Billing.

Cache-Control: no-store en el subárbol. CORS conserva los orígenes configurados y
expone Retry-After e Idempotency-Replayed para que Backoffice pueda manejar esperas
y replays. No expone credenciales internas al navegador. El bloqueo de
`/billing/webhooks` permanece; sus listeners siguen separados de Gateway.

## Pendientes de Infra e interfaz

Esta entrega no modifica Infra ni despliega:

- Pasar las dos variables STAFF_POINT_ADJUSTMENT_RATE_LIMIT_* al contenedor Gateway
  en los Compose apropiados; agregar su valor al `.env` no lo pasa automáticamente.
- Confirmar REDIS_URL y base lógica compartidos por todas las réplicas y con Users,
  que escribe las marcas password_revoked; Gateway no debe usar otro Redis para
  esa verificación.
- Mantener JWT_SECRET consistente con Users y Billing y BILLING_SERVICE_URL privado.
- Habilitar/configurar la funcionalidad staff de Billing por separado, con su URL
  privada de Users y el INTERNAL_SERVICE_TOKEN compartido de al menos 32 caracteres.
- No exponer los puertos privados de Billing ni `/internal/billing` de Users.
- Implementar después Backoffice: confirmación explícita, motivo y mantenimiento de
  clave por operación ante timeout/reintentos. No se agrega UI en esta entrega.

La descripción antigua de Billing que exigía reconsultar el rol actual del actor
en Users debe alinearse con la decisión posterior JWT + revocación; el cliente
HTTP ya es compatible con la forma de respuesta de Users. No se modifica Billing.

## Verificación sin operaciones reales

```bash
npm test -- --runInBand
npm run test:integration
npx tsc --noEmit
npm run lint
npm run build
git diff --check
```

HTTP tests usan un Billing simulado y verifican también paths crudos (para evitar
que el cliente de tests normalice antes los segmentos de traversal). La integración
usa un Redis temporal propio con dos routers Express y conexiones Redis
independientes. Comprueba cuota común, concurrencia, TTL, nuevas instancias,
revocaciones y fallos; no equivale a un despliegue con balanceador o failover real.
El runner elimina su contenedor y nunca usa Redis o Billing habituales ni Mercado
Pago. No ejecutar ajustes reales como healthcheck: consultar una wallet con GET.
