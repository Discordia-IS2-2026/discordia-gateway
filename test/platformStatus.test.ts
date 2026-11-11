import request from "supertest";
import jwt from "jsonwebtoken";
import { app } from "../src/app";
import { resetPlatformStatusForTests } from "../src/platformStatus";

function token(rol: "user" | "staff") {
  return jwt.sign({ sub: `${rol}-id`, rol, type: "access" }, "test-secret");
}

describe("estado de plataforma", () => {
  beforeEach(() => resetPlatformStatusForTests());

  it.each([false, true])("elimina incidentes activos y resueltos (resuelto: %s)", async (resolved) => {
    const auth = `Bearer ${token("staff")}`;
    const created = await request(app).post("/platform/incidents").set("Authorization", auth)
      .send({ title: "Prueba", description: "Detalle", affectedServices: ["web"], status: "degraded" });
    const path = `/platform/incidents/${created.body.id}`;
    expect((await request(app).delete(path).set("Authorization", `Bearer ${token("user")}`)).status).toBe(403);
    if (resolved) await request(app).post(`${path}/resolve`).set("Authorization", auth).expect(200);
    await request(app).delete(path).set("Authorization", auth).expect(204);
    const history = await request(app).get("/platform/incidents").set("Authorization", auth);
    expect(history.body).toEqual([]);
    const status = await request(app).get("/platform/status").set("Authorization", auth);
    expect(status.body).toEqual({ status: "operational", incidents: [] });
    await request(app).delete(path).set("Authorization", auth).expect(404);
  });

  it("permite consultar el estado a usuarios autenticados", async () => {
    const response = await request(app)
      .get("/platform/status")
      .set("Authorization", `Bearer ${token("user")}`);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ status: "operational", incidents: [] });
  });

  it("publica un incidente y lo expone como estado degradado", async () => {
    const response = await request(app)
      .post("/platform/incidents")
      .set("Authorization", `Bearer ${token("staff")}`)
      .send({
        title: "Mensajería intermitente",
        description: "Algunos mensajes pueden demorarse.",
        affectedServices: ["messaging"],
        status: "degraded",
      });

    expect(response.status).toBe(201);
    const status = await request(app)
      .get("/platform/status")
      .set("Authorization", `Bearer ${token("user")}`);
    expect(status.body.status).toBe("degraded");
    expect(status.body.incidents[0]).toMatchObject({ title: "Mensajería intermitente", resolvedAt: null });
  });

  it("resuelve un incidente y vuelve a operativo", async () => {
    const created = await request(app)
      .post("/platform/incidents")
      .set("Authorization", `Bearer ${token("staff")}`)
      .send({ title: "Mantenimiento", description: "Pausa breve", affectedServices: ["voice"], status: "maintenance" });

    const resolved = await request(app)
      .post(`/platform/incidents/${created.body.id}/resolve`)
      .set("Authorization", `Bearer ${token("staff")}`);
    expect(resolved.status).toBe(200);

    const status = await request(app)
      .get("/platform/status")
      .set("Authorization", `Bearer ${token("user")}`);
    expect(status.body).toEqual({ status: "operational", incidents: [] });
    const history = await request(app)
      .get("/platform/incidents")
      .set("Authorization", `Bearer ${token("staff")}`);
    expect(history.status).toBe(200);
    expect(history.body).toHaveLength(1);
    expect(history.body[0]).toMatchObject({ id: created.body.id, resolvedBy: "staff-id" });
    expect(history.body[0].resolvedAt).toEqual(expect.any(String));
  });

  it("rechaza publicar y resolver a un usuario sin rol staff", async () => {
    const history = await request(app)
      .get("/platform/incidents")
      .set("Authorization", `Bearer ${token("user")}`);
    expect(history.status).toBe(403);
    const created = await request(app)
      .post("/platform/incidents")
      .set("Authorization", `Bearer ${token("staff")}`)
      .send({ title: "No", description: "No", affectedServices: ["web"], status: "degraded" });

    const response = await request(app)
      .post("/platform/incidents")
      .set("Authorization", `Bearer ${token("user")}`)
      .send({ title: "No", description: "No", affectedServices: ["web"], status: "degraded" });

    expect(response.status).toBe(403);

    const resolveResponse = await request(app)
      .post(`/platform/incidents/${created.body.id}/resolve`)
      .set("Authorization", `Bearer ${token("user")}`);
    expect(resolveResponse.status).toBe(403);
  });
});
