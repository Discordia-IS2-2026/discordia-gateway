import express from "express";
import cors from "cors";
import { authenticate, requireStaff } from "./middleware/authenticate";
import { rateLimit } from "./middleware/rateLimiter";
import { injectUserId } from "./middleware/injectUserId";
import { injectUserRole } from "./middleware/injectUserRole";
import { checkRevocation } from "./middleware/revocation";
import {
  attachTraceId,
  usersProxy,
  mediaProxy,
  serversProxy,
  billingProxy,
  messagingProxy,
  notificationsProxy,
  voiceProxy,
  musicProxy,
} from "./routes/proxy";
import { healthRouter } from "./health";
import { config } from "./config";
import { billingStaffRouter, canonicalBillingPath } from "./routes/billingStaff";

export const app = express();
app.set("trust proxy", config.trustProxy);

app.use(
  cors({
    origin: config.corsAllowedOrigins,
    credentials: true,
    exposedHeaders: ["Retry-After"],
  })
);

app.use(attachTraceId);
app.use(healthRouter);
app.use(canonicalBillingPath);

// Provider callbacks use Billing's separate authenticated listener, never JWT
// exceptions or the private /billing proxy (also deny for logged-in clients).
app.use("/billing/webhooks", (_req, res) => {
  res.status(404).json({ detail: "Ruta no encontrada" });
});

// Rate limiting específico sobre los endpoints sensibles, ANTES de rutear. Rutas
// EXACTAS (app.all, no app.use): con un prefijo, el límite de /auth/login también
// correría sobre /auth/login/2fa. Cada ruta tiene su propio contador por IP.
app.all(
  "/auth/login",
  rateLimit({ windowSeconds: 300, maxAttempts: 10 }) // 10 intentos cada 5 min por IP
);
// Segundo paso del login con 2FA. Contra la fuerza bruta de códigos de 6 dígitos
// esto es solo la primera barrera: discordia-users además corta a los 5 fallos por
// mfa_token y a los 10 por cuenta cada 15 min.
app.all(
  "/auth/login/2fa",
  rateLimit({ windowSeconds: 300, maxAttempts: 10 }) // 10 intentos cada 5 min por IP
);
app.all(
  "/auth/password/forgot",
  rateLimit({ windowSeconds: 3600, maxAttempts: 5 }) // 5 intentos cada 1h por IP
);
// Cubre /auth/google, /auth/google/username-check y /auth/google/complete; cada
// uno con su propio contador (el chequeo de nombre se llama mientras se tipea).
app.use(
  "/auth/google",
  rateLimit({ windowSeconds: 300, maxAttempts: 30 }) // 30 intentos cada 5 min por IP
);

// Callback OAuth de Spotify: es público, así que se limita por IP.
app.all(
  "/users/connections/spotify/callback",
  rateLimit({ windowSeconds: 300, maxAttempts: 30 }) // 30 intentos cada 5 min por IP
);

// Validación de JWT para todo lo que no esté en publicRoutes.
app.use(authenticate);
// Administrative Billing owns its whole subtree before legacy fail-open
// revocation and the generic proxy. Bearer JWT is forwarded unchanged.
app.use("/billing/staff", billingStaffRouter());
app.use(checkRevocation);
app.use(injectUserRole);

// El servicio de notificaciones gestiona los incidentes y sus eventos.
app.use("/platform/incidents", requireStaff);
app.use("/platform", injectUserId, notificationsProxy);

// Ruteo hacia cada microservicio.
app.use("/auth", usersProxy);
app.use("/users", usersProxy);
// Borrar archivos de media es interno: lo hacen users, servers y messaging por
// la red de Docker al reemplazar una imagen o eliminar un mensaje. Desde afuera,
// cualquier usuario logueado podría borrar avatares o adjuntos ajenos.
app.delete("/media/*", (_req, res) => {
  res.status(404).json({ detail: "Ruta no encontrada" });
});
// Copiar adjuntos también es interno (messaging, al reenviar un mensaje): desde
// afuera serviría para duplicar archivos ajenos en el bucket.
app.post("/media/copy", (_req, res) => {
  res.status(404).json({ detail: "Ruta no encontrada" });
});
// injectUserId: media consulta a billing con ese usuario para saber si el límite
// de adjuntos es de 10 MB o de 50 MB (Premium) al firmar la subida.
app.use("/media", injectUserId, mediaProxy);

app.use("/servers", injectUserId, serversProxy);
app.get("/billing/users/:userId/premium-badge", rateLimit({
  windowSeconds: 60, maxAttempts: 60, bucket: "billing-premium-badges",
}));
app.post("/billing/users/premium-badges", rateLimit({
  windowSeconds: 60, maxAttempts: 60, bucket: "billing-premium-badges",
}));
// Only this POST: JWT/revocation already ran. Never key by client identity or idempotency headers.
app.post("/billing/me/point-purchases", rateLimit({
  ...config.pointPurchaseRateLimit, bucket: "billing-point-purchases", scope: "user",
}));
app.use("/billing", injectUserId, billingProxy);
app.use("/invites", injectUserId, serversProxy);
app.use("/ownership-transfers", injectUserId, serversProxy);
app.use("/channels", injectUserId, messagingProxy);
app.use("/messages", injectUserId, messagingProxy);
app.use("/direct-messages", injectUserId, messagingProxy);
app.use("/direct-conversations", injectUserId, messagingProxy);
// GIFs (búsqueda en GIPHY): messaging pone la API key. La cuota de GIPHY es de
// toda la app, así que se limita por IP; el picker busca con debounce.
app.use("/gifs", rateLimit({ windowSeconds: 60, maxAttempts: 60, bucket: "gifs" }));
app.use("/gifs", injectUserId, messagingProxy);
// Backoffice: listado, suspensión y reactivación de servidores. requireStaff es la
// primera barrera; discordia-servers vuelve a verificar el JWT (Authorization se
// reenvía tal cual) y el rol, sin depender de headers inyectados.
app.use("/staff/servers", requireStaff, injectUserId, serversProxy);
app.use("/staff/users", requireStaff, injectUserId, serversProxy);
app.use("/staff/metrics", requireStaff, injectUserId, serversProxy);
app.use("/read-states", injectUserId, notificationsProxy);
// Push (suscripciones, preferencias y clave VAPID): misma autenticación que /read-states.
app.use("/push", injectUserId, notificationsProxy);
// Preferencias de notificación (silenciar y nivel por canal o servidor): misma autenticación.
app.use("/notification-settings", injectUserId, notificationsProxy);

// Voz. El webhook de LiveKit (/voice/webhooks/*) lo llama el SFU DIRECTO al servicio
// de voz (se autentica por firma, no por JWT): nunca debe ser alcanzable desde afuera
// a traves del gateway.
app.use("/voice/webhooks", (_req, res) => {
  res.status(404).json({ detail: "Ruta no encontrada" });
});
app.use("/voice", voiceProxy);

// Bot de música: solo este endpoint; el bot no expone otras rutas por el gateway.
app.use("/music", injectUserId, musicProxy);

// Ejemplo de ruta reservada para el backoffice: exige además el rol staff.
app.get("/admin/ping", requireStaff, (_req, res) => {
  res.json({ ok: true });
});

// Endpoints de staff (listado de usuarios, etc.): mismo requireStaff y
// se reenvian a discordia-users con el path completo.
app.use("/admin", requireStaff, usersProxy);
