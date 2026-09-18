import "dotenv/config";
import { app } from "./app";
import { config } from "./config";

app.listen(config.port, () => {
  console.log(`discordia-gateway escuchando en el puerto ${config.port}`);
});
