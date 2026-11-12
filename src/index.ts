import "dotenv/config";
import { app } from "./app";
import { config } from "./config";
import { handleUpgrade } from "./routes/upgrade";
import { closeIncidentStore } from "./incidentStore";
import { incidentEvents } from "./incidentEvents";

incidentEvents.start();

const server = app.listen(config.port, () => {
  console.log(`discordia-gateway escuchando en el puerto ${config.port}`);
});

//Un balanceador reusa conexiones: el keep-alive del gateway tiene que durar mas que el suyo
server.keepAliveTimeout = config.keepAliveTimeoutMs;
server.headersTimeout = config.keepAliveTimeoutMs + 1_000;

//Los PaaS (Render, Docker) mandan SIGTERM al desplegar o escalar: dejamos de aceptar
//conexiones nuevas y cerramos las inactivas. Los WebSocket abiertos se reconectan solos
//(Socket.IO) contra la instancia nueva. Si algo no cierra, se fuerza a los 10 s.
function shutdown(signal: string) {
  console.log(`discordia-gateway recibió ${signal}, cerrando`);
  server.close(() => { void incidentEvents.close().then(closeIncidentStore).finally(() => process.exit(0)); });
  server.closeIdleConnections?.();
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

server.on("upgrade", (req, socket, head) => {
  handleUpgrade(req, socket, head).catch(() => socket.destroy());
});
