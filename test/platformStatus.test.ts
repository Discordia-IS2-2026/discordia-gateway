import http from "http";
import request from "supertest";
import jwt from "jsonwebtoken";
import { app } from "../src/app";
jest.mock("redis", () => ({ createClient: jest.fn(() => ({ connect: jest.fn().mockResolvedValue(undefined), on: jest.fn(), get: jest.fn().mockResolvedValue(null) })) }));
let backend: http.Server;
let received: { path?: string; body?: string; userId?: string | string[]; authorization?: string };
const token = (rol: "user" | "staff") => jwt.sign({ sub: `${rol}-id`, rol, type: "access" }, "test-secret");
beforeAll(async () => {
  backend = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      received = { path: req.url, body, userId: req.headers["x-user-id"], authorization: req.headers.authorization };
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ proxied: true }));
    });
  });
  await new Promise<void>((resolve) => backend.listen(34572, "127.0.0.1", resolve));
});
afterAll(async () => { await new Promise<void>((resolve) => backend.close(() => resolve())); });
it("envía la consulta de estado al servicio de notificaciones", async () => {
  await request(app).get("/platform/status").set("Authorization", `Bearer ${token("user")}`).expect(200, { proxied: true });
  expect(received.path).toBe("/platform/status");
});
it("reenvía el body y la identidad firmada, sin procesar el incidente", async () => {
  const authorization = `Bearer ${token("staff")}`;
  await request(app).post("/platform/incidents").set("Authorization", authorization).set("x-user-id", "forged").send({ title: "Prueba" }).expect(200);
  expect(JSON.parse(received.body!)).toEqual({ title: "Prueba" });
  expect(received.userId).toBe("staff-id");
  expect(received.authorization).toBe(authorization);
});
it.each(["/platform/incidents", "/platform/incidents/id/resolve"])("rechaza escrituras sin rol staff: %s", async (path) => {
  await request(app).post(path).set("Authorization", `Bearer ${token("user")}`).expect(403);
});
it("rechaza historial y eliminación sin rol staff", async () => {
  await request(app).get("/platform/incidents").set("Authorization", `Bearer ${token("user")}`).expect(403);
  await request(app).delete("/platform/incidents/id").set("Authorization", `Bearer ${token("user")}`).expect(403);
  await request(app).get("/platform/status").expect(401);
});