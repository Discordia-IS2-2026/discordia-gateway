import express from "express";
import { config } from "./config";
import { authenticate, requireStaff } from "./middleware/authenticate";
import { rateLimit } from "./middleware/rateLimiter";
import { attachTraceId, usersProxy, mediaProxy } from "./routes/proxy";
import { healthRouter } from "./health";

const app = express();

app.use(attachTraceId);
app.use(healthRouter);

//Rate limiting específico sobre los endpoints sensibles, antes de rutear.
app.use(
  "/auth/login",
  rateLimit({ windowSeconds: 300, maxAttempts: 10 }) // 10 intentos cada 5 min por IP
);
app.use(
  "/auth/password/forgot",
  rateLimit({ windowSeconds: 3600, maxAttempts: 5 }) // 5 intentos cada 1h por IP
);

// Validación de JWT para todo lo que no esté en publicRoutes.
app.use(authenticate);

// Ruteo hacia cada microservicio.
app.use("/auth", usersProxy);
app.use("/users", usersProxy);
app.use("/media", mediaProxy);

// Ejemplo de ruta reservada para el backoffice: exige además el rol staff.
app.get("/admin/ping", requireStaff, (_req, res) => {
  res.json({ ok: true });
});

app.listen(config.port, () => {
  console.log(`discordia-gateway escuchando en el puerto ${config.port}`);
});
