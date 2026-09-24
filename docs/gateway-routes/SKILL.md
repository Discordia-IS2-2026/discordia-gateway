---
name: gateway-routes
description: >
  Usar al agregar una nueva ruta al Gateway (cuando un servicio nuevo
  necesita ser alcanzable desde los clientes), o al modificar el
  middleware de autenticación/rate limiting.
---

## Objetivo

Que agregar un servicio nuevo al sistema sea mecánico: un mapeo de ruta
más, sin tener que tocar la lógica de autenticación o rate limiting ya
existente.

## Workflow

1. Mapa `path prefix → servicio destino` centralizado en
   `src/routes/proxy.ts` — un `createProxyMiddleware` por servicio.
2. Middleware de JWT (`authenticate.ts`) corre para toda ruta que no
   esté en `publicRoutes`. Si un endpoint nuevo debe ser público,
   agregarlo explícitamente a esa lista, nunca al revés (todo privado
   por default).
3. Rate limit específico (con `rateLimit()`) solo en los endpoints que
   lo requieran por RNF (hoy: login, recupero), antes del middleware de
   autenticación.
4. `/livez` y `/readyz` del propio Gateway quedan siempre afuera de
   autenticación y rate limiting.
5. Circuit breaker (pendiente de implementar): ante fallos repetidos de
   un servicio destino, el Gateway debería dejar de reenviarle tráfico
   temporalmente en vez de esperar el timeout en cada request.

## Riesgos / edge cases

- No exponer rutas internas de un servicio (ej. `check-membership`,
  pensada para ser consumida por otro servicio, no por el cliente) sin
  evaluar si corresponde protegerla distinto.
- Reenviar siempre el `trace-id` (`attachTraceId`) hacia el servicio
  destino, incluso en rutas públicas.
