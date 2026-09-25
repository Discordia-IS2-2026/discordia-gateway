import "dotenv/config";
import { app } from "./app";
import { config } from "./config";
import { handleUpgrade } from "./routes/upgrade";

const server = app.listen(config.port, () => {
  console.log(`discordia-gateway escuchando en el puerto ${config.port}`);
});

server.on("upgrade", (req, socket, head) => {
  handleUpgrade(req, socket, head).catch(() => socket.destroy());
});