# Cómo probar discordia-gateway antes de hacer commit

## 1. Verificación estática (antes de correr nada)

```bash
npx tsc --noEmit    
npm run lint          
```

Rápido y gratis — atrapa errores de sintaxis o de tipos sin necesitar
levantar nada.

## 2. Tests automatizados con cobertura

```bash
npm run test:coverage
```

Confirma que la lógica de cada pieza (middlewares, principalmente)
sigue comportándose como se espera, y que la cobertura no bajó del
umbral. 

## 3. Build real

Antes del build, verificar las cuotas de compras y ajustes staff con Redis real:

```bash
npm run test:integration
```

Requiere Docker. El runner crea y elimina un Redis temporal sin utilizar
`REDIS_URL` de desarrollo ni datos existentes. Las pruebas usan HTTP y JWT reales
con dos instancias lógicas y clientes Redis independientes, sin pagos reales.
Incluye revocación fail-closed del subárbol administrativo de Billing.

```bash
npm run build
```

Corre `tsc` de punta a punta y genera `dist/`. Confirma que el mismo
comando que usa el `Dockerfile` funciona antes de subir el cambio —
`tsc --noEmit` del paso 1 puede pasar y aun así el build fallar por
detalles de configuración distintos.

## 4. Correrlo de verdad y pegarle con `curl`

Esto es lo que **no se puede reemplazar con tests**: levantar el
proceso real y mandarle requests reales.

```bash
JWT_SECRET=dev-secret-change-me \
REDIS_URL=redis://localhost:6379 \
USERS_SERVICE_URL=http://localhost:9999 \
MEDIA_SERVICE_URL=http://localhost:9998 \
node dist/index.js
```

(Los puertos de `USERS_SERVICE_URL`/`MEDIA_SERVICE_URL` no necesitan
apuntar a algo real para probar el Gateway en sí — alcanza con que el
Gateway arranque.)

En otra terminal:

```bash
# Health checks
curl http://localhost:3000/livez
curl http://localhost:3000/readyz

# Ruta protegida sin token -> debe dar 401
curl -i http://localhost:3000/users/me

# Ruta pública sin token -> debe dejar pasar (aunque el body
# devuelva error porque discordia-users no existe en este ejemplo)
curl -i -X POST http://localhost:3000/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email":"test@test.com","password":"x"}'
```

si querés probar el rate limiting de verdad (no solo el fail-open), levantá un Redis real antes:
```bash
docker run -d -p 6379:6379 redis:7-alpine
```

## 5. Probar la autenticación con tokens reales, sin depender de `discordia-users`

Como `discordia-users` todavía no existe en este proyecto, hace falta
una forma de generar tokens válidos para probar `authenticate.ts` de
punta a punta. Para eso está `scripts/generate-test-token.js`:

```bash
# Access token normal
TOKEN=$(JWT_SECRET=dev-secret-change-me node scripts/generate-test-token.js)
curl -i http://localhost:3000/users/me -H "Authorization: Bearer $TOKEN"
# Esperado: pasa la autenticación (después falla al reenviar a
# discordia-users si no está corriendo, pero eso es esperado)

# Token de rol staff, para probar rutas de backoffice
STAFF_TOKEN=$(JWT_SECRET=dev-secret-change-me node scripts/generate-test-token.js staff)
curl -i http://localhost:3000/admin/ping -H "Authorization: Bearer $STAFF_TOKEN"
# Esperado: 200 { "ok": true }

# Token normal (no staff) contra la misma ruta
curl -i http://localhost:3000/admin/ping -H "Authorization: Bearer $TOKEN"
# Esperado: 403

# Refresh token usado como si fuera access token -> debe rechazarse
REFRESH=$(JWT_SECRET=dev-secret-change-me node scripts/generate-test-token.js user refresh)
curl -i http://localhost:3000/users/me -H "Authorization: Bearer $REFRESH"
# Esperado: 401 (protección agregada el 14/09 contra confusión de tipos)
```

## Checklist resumido, en orden, antes de cada commit

1. `npx tsc --noEmit`
3. `npm run test:coverage`
4. `npm run build`
5. Levantar el servidor a mano y probar con `curl`: health checks, ruta
   protegida sin token, y al menos un token generado con
   `scripts/generate-test-token.js` (access válido, rol staff, y un
   refresh token usado como access para confirmar que se rechaza)
