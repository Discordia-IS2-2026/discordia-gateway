import "dotenv/config";
import { app } from "./app";
import { config } from "./config";
import { messagingProxy } from "./routes/proxy";

const server = app.listen(config.port, () => {
  console.log(`discordia-gateway escuchando en el puerto ${config.port}`);
});

server.on("upgrade", messagingProxy.upgrade);