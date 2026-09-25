/*
Genera un JWT de prueba firmado con JWT_SECRET, para probar
manualmente el Gateway con curl sin necesitar discordia-users
corriendo.
Uso:
 JWT_SECRET=dev-secret-change-me node scripts/generate-test-token.js [rol] [type]
*/

const jwt = require("jsonwebtoken");

const secret = process.env.JWT_SECRET;
if (!secret) {
  console.error("Falta JWT_SECRET. Ejemplo: JWT_SECRET=dev-secret-change-me node scripts/generate-test-token.js");
  process.exit(1);
}

const rol = process.argv[2] ?? "user";
const type = process.argv[3] ?? "access";

const token = jwt.sign(
  { sub: "test-user-id", rol, type },
  secret,
  { expiresIn: type === "access" ? "1h" : "7d" }
);

console.log(token);
