# discordia-gateway — guía de archivos

Este documento explica qué hace cada archivo del repositorio.

## Resumen en una frase

`discordia-gateway` es el único punto de entrada del sistema: recibe
todas las requests de los clientes (web, mobile, backoffice), decide si
tienen permiso de pasar, y las reenvía al microservicio de backend
correspondiente. 

## Archivos de configuración del proyecto

### `package.json`
Declara el nombre del proyecto, los comandos disponibles (`npm run dev`,
`npm test`, etc.) y qué paquetes externos necesita: `express` (el
servidor HTTP), `jsonwebtoken` (para validar tokens), `redis` (para el
límite de intentos de login) y `http-proxy-middleware` (para reenviar
requests a otros servicios).

### `package-lock.json`
Congela la versión exacta de cada paquete instalado (y de sus propias
dependencias internas). Garantiza que, en cualquier máquina donde se
corra `npm ci`, se instale exactamente lo mismo — evita el clásico "en
mi computadora funciona".

### `tsconfig.json`
Configura cómo TypeScript traduce el código a JavaScript: dónde está el
código fuente (`src/`), dónde va el resultado compilado (`dist/`), y
qué tan estrictas son las validaciones de tipos.

### `.env.example`
Plantilla de las variables de entorno que el servicio necesita
(`PORT`, `JWT_SECRET`, `REDIS_URL`, las URLs de los otros servicios).
El archivo real (`.env`, con valores verdaderos) no se sube al
repositorio.

### `jest.config.js`
Configura cómo correr los tests automatizados: usa `ts-jest` para
entender TypeScript, y ejecuta `test/env.setup.ts` antes de cualquier
test.

### `Dockerfile`
Instrucciones para que Docker construya una imagen del servicio ya
lista para correr, sin depender de que la máquina destino tenga Node
instalado. Tiene dos etapas: una que compila el código (con todas las
herramientas de desarrollo) y otra final, más liviana, que solo
contiene lo necesario para ejecutar en producción.


## Código fuente (`src/`)

### `src/config.ts`
El único archivo que lee variables de entorno directamente. Si falta
`JWT_SECRET`, el programa se cae inmediatamente con un error claro, en
vez de arrancar a medias y fallar después de forma confusa. También
define `publicRoutes`: la lista de rutas que no necesitan un token para
acceder (registro, login, refresco de sesión, recupero de contraseña).

### `src/middleware/authenticate.ts`
El "portero" del sistema. Antes de dejar pasar una request a una ruta
protegida, exige el header `Authorization: Bearer <token>`, verifica
que la firma del token sea válida, que no haya expirado, y que sea específicamente un **access token** (`type: "access"`)
y no un refresh token. Si todo está en orden, identifica quién hace la
request (`req.user`) y la deja continuar. También define
`requireStaff`, que además exige que el usuario tenga rol de staff —
usado en las rutas del backoffice.

### `src/middleware/rateLimiter.ts`
Limita cuántas veces una misma IP puede intentar loguearse o pedir la
recuperación de contraseña en una ventana de tiempo, usando Redis como
contador compartido. Pasado el límite, responde `429` sin dejar pasar
el intento. Si Redis no está disponible, **falla abierto** (deja pasar
el request igual, priorizando que el login siga funcionando) en vez de
trabar la request indefinidamente — corregido el 14/09 después de
encontrar que, sin esto, `/readyz` con Redis caído se colgaba para
siempre en vez de responder rápido.

### `src/routes/proxy.ts`
Define hacia dónde se reenvía cada tipo de request: todo lo que empieza
con `/auth` o `/users` va hacia `discordia-users`; todo lo que empieza
con `/media` va hacia `discordia-media`. También le agrega a cada
request un identificador único (`x-trace-id`) para poder rastrear una
misma operación a través de varios servicios en los logs.

### `src/health.ts`
Expone dos endpoints de diagnóstico: `/livez` (¿el proceso está vivo?,
no consulta nada externo) y `/readyz` (¿el servicio puede cumplir su
función ahora mismo?, sí consulta si Redis está disponible).

### `src/index.ts`
El archivo que arranca todo. Junta cada pieza anterior en un orden
específico (identificador de rastreo → chequeos de salud → límite de
intentos → autenticación → reenvío al servicio correspondiente) y
levanta el servidor HTTP en el puerto configurado.

## Tests (`test/`)

### `test/env.setup.ts`
Configura variables de entorno falsas (un `JWT_SECRET` de prueba, etc.)
antes de que corra cualquier test, para que `config.ts` no se caiga por
falta de configuración real.

### `test/authenticate.test.ts`
Prueba automatizada del "portero": verifica que deje pasar rutas
públicas sin token, que rechace requests sin token o con token
inválido, que acepte un access token válido, y que **rechace un
refresh token usado como si fuera un access token**.

### `test/rateLimiter.test.ts`
Prueba automatizada del limitador de intentos: simula Redis y verifica
que deje pasar los primeros intentos y bloquee a partir del límite
configurado.

## Otros documentos de `docs/`

- **`docs/FILES.md`**: este mismo documento.
