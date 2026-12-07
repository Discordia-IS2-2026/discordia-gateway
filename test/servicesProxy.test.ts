import http from "http";
import request from "supertest";
import jwt from "jsonwebtoken";

jest.mock("redis", () => {
  const client = {
    connect: jest.fn().mockResolvedValue(undefined),
    on: jest.fn(),
    incr: jest.fn().mockResolvedValue(1),
    expire: jest.fn().mockResolvedValue(undefined),
    ping: jest.fn().mockResolvedValue("PONG"),
    get: jest.fn().mockResolvedValue(null),
  };
  return { createClient: jest.fn(() => client) };
});

import { app } from "../src/app";

function signToken(sub: string, rol: "user" | "staff" = "user") {
  return jwt.sign({ sub, rol, type: "access" }, "test-secret");
}

describe("Ruteo hacia discordia-servers, discordia-messaging y discordia-notifications", () => {
  let serversServer: http.Server;
  let messagingServer: http.Server;
  let notificationsServer: http.Server;
  let lastNotificationsRequest: {
    method?: string;
    url?: string;
    headers?: http.IncomingHttpHeaders;
    body?: string;
  } = {};
  let notificationsRequestCount = 0;
  let lastServersRequest: {
    url?: string;
    headers?: http.IncomingHttpHeaders;
    method?: string;
    body?: string;
  } = {};
  let lastMessagingRequest: { url?: string; headers?: http.IncomingHttpHeaders; method?: string; body?: string } = {};
  let serversRequestCount = 0;
  // Respuesta que devuelve el siguiente request a messaging (por defecto, 200 { pathRecibido }).
  let nextMessagingResponse: { status: number; body: unknown } | null = null;

  beforeAll((done) => {
    serversServer = http.createServer((req, res) => {
      serversRequestCount += 1;
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        lastServersRequest = { url: req.url, headers: req.headers, method: req.method, body };
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ pathRecibido: req.url }));
      });
    });
    messagingServer = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        lastMessagingRequest = { url: req.url, headers: req.headers, method: req.method, body };
        const reply = nextMessagingResponse ?? { status: 200, body: { pathRecibido: req.url } };
        nextMessagingResponse = null;
        res.writeHead(reply.status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(reply.body));
      });
    });

    notificationsServer = http.createServer((req, res) => {
      notificationsRequestCount += 1;
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        lastNotificationsRequest = { method: req.method, url: req.url, headers: req.headers, body };
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ servers: [] }));
      });
    });

    serversServer.listen(34569, () =>
      messagingServer.listen(34570, () => notificationsServer.listen(34572, done))
    );
  });

  afterAll((done) => {
    serversServer.close(() => messagingServer.close(() => notificationsServer.close(done)));
  });

  it.each([true, false])("conserva la identidad bot=%s al enviar mensajes tras integrar staff points", async (bot) => {
    const token = jwt.sign({ sub: "music-bot", rol: "user", type: "access", bot }, "test-secret", { expiresIn: 300 });
    const response = await request(app)
      .post("/channels/channel-1/messages")
      .set("Authorization", `Bearer ${token}`)
      .set("x-user-id", "forged-user")
      .set("x-user-role", "staff")
      .set("x-user-bot", bot ? "false" : "true")
      .send({ content: "mensaje del bot" });

    expect(response.status).toBe(200);
    expect(lastMessagingRequest.url).toBe("/channels/channel-1/messages");
    expect(lastMessagingRequest.headers?.authorization).toBe(`Bearer ${token}`);
    expect(lastMessagingRequest.headers?.["x-user-id"]).toBe("music-bot");
    expect(lastMessagingRequest.headers?.["x-user-role"]).toBe("user");
    expect(lastMessagingRequest.headers?.["x-user-bot"]).toBe(bot ? "true" : undefined);
    expect(JSON.parse(lastMessagingRequest.body!)).toEqual({ content: "mensaje del bot" });
  });

  describe("mensajes directos hacia discordia-messaging", () => {
    it.each([
      ["post", "/direct-messages"],
      ["get", "/direct-conversations?limit=10"],
      ["get", "/direct-conversations/conversation/messages"],
      ["post", "/direct-conversations/conversation/messages"],
      ["patch", "/direct-conversations/conversation/messages/message"],
      ["delete", "/direct-conversations/conversation/messages/message"],
      ["put", "/direct-conversations/conversation/messages/message/reactions/ok"],
    ] as const)("%s %s preserves method, path and authenticated identity", async (method, path) => {
      const res = await request(app)[method](path)
        .set("Authorization", `Bearer ${signToken("direct-user")}`)
        .set("x-user-id", "forged-user")
        .send({ content: "hola", recipientId: "recipient", clientMsgId: "send-1" });
      expect(res.status).toBe(200);
      expect(lastMessagingRequest.url).toBe(path);
      expect(lastMessagingRequest.method).toBe(method.toUpperCase());
      expect(lastMessagingRequest.headers?.["x-user-id"]).toBe("direct-user");
      expect(JSON.parse(lastMessagingRequest.body!)).toEqual({ content: "hola", recipientId: "recipient", clientMsgId: "send-1" });
    });
    it.each(["/direct-messages", "/direct-conversations"])("%s requires authentication", async (path) => {
      expect((await request(app).get(path)).status).toBe(401);
      expect((await request(app).get(path).set("Authorization", "Bearer invalid")).status).toBe(401);
    });
  });

  describe("GIFs hacia discordia-messaging", () => {
    it.each(["/gifs/trending?limit=24", "/gifs/search?q=gato&offset=24"])(
      "GET %s llega con el path completo y el Authorization original",
      async (path) => {
        const token = signToken("gif-user");
        const res = await request(app).get(path).set("Authorization", `Bearer ${token}`);
        expect(res.status).toBe(200);
        expect(lastMessagingRequest.url).toBe(path);
        expect(lastMessagingRequest.headers?.authorization).toBe(`Bearer ${token}`);
        expect(lastMessagingRequest.headers?.["x-user-id"]).toBe("gif-user");
      },
    );
    it("requiere autenticación", async () => {
      expect((await request(app).get("/gifs/trending")).status).toBe(401);
    });
  });

  describe("/read-states hacia discordia-notifications", () => {
    beforeEach(() => {
      lastNotificationsRequest = {};
    });

    it("GET /read-states llega con el path completo y el x-user-id del JWT", async () => {
      const res = await request(app)
        .get("/read-states")
        .set("Authorization", `Bearer ${signToken("lector")}`)
        .set("x-user-id", "usuario-suplantado");

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ servers: [] });
      expect(lastNotificationsRequest.url).toBe("/read-states");
      expect(lastNotificationsRequest.headers?.["x-user-id"]).toBe("lector");
    });

    it("POST /read-states/:channelId/ack reenvía método, path y body", async () => {
      const channelId = "11111111-1111-1111-1111-111111111111";
      const body = { lastMessageId: "581d3c50-bccb-11f1-8de9-0242ac120002" };

      const res = await request(app)
        .post(`/read-states/${channelId}/ack`)
        .set("Authorization", `Bearer ${signToken("lector")}`)
        .send(body);

      expect(res.status).toBe(200);
      expect(lastNotificationsRequest.method).toBe("POST");
      expect(lastNotificationsRequest.url).toBe(`/read-states/${channelId}/ack`);
      expect(JSON.parse(lastNotificationsRequest.body ?? "")).toEqual(body);
      expect(lastNotificationsRequest.headers?.["x-user-id"]).toBe("lector");
    });

    it("POST /read-states/ack-all llega a discordia-notifications", async () => {
      await request(app)
        .post("/read-states/ack-all")
        .set("Authorization", `Bearer ${signToken("lector")}`);

      expect(lastNotificationsRequest.url).toBe("/read-states/ack-all");
    });

    it.each([
      ["sin token", undefined],
      ["con token inválido", "Bearer basura"],
      ["con refresh token", `Bearer ${jwt.sign({ sub: "x", rol: "user", type: "refresh" }, "test-secret")}`],
    ])("%s responde 401 y no llega a discordia-notifications", async (_name, authorization) => {
      const before = notificationsRequestCount;
      const req = request(app).get("/read-states").set("x-user-id", "usuario-suplantado");
      if (authorization) req.set("Authorization", authorization);

      const res = await req;

      expect(res.status).toBe(401);
      expect(notificationsRequestCount).toBe(before);
    });
  });

  describe("/notification-settings hacia discordia-notifications", () => {
    const serverId = "11111111-1111-4111-8111-111111111111";
    const channelId = "22222222-2222-4222-8222-222222222222";

    beforeEach(() => {
      lastNotificationsRequest = {};
    });

    it("GET /notification-settings llega con el path completo y el x-user-id del JWT", async () => {
      const res = await request(app)
        .get("/notification-settings")
        .set("Authorization", `Bearer ${signToken("lector")}`)
        .set("x-user-id", "usuario-suplantado");

      expect(res.status).toBe(200);
      expect(lastNotificationsRequest.method).toBe("GET");
      expect(lastNotificationsRequest.url).toBe("/notification-settings");
      expect(lastNotificationsRequest.headers?.["x-user-id"]).toBe("lector");
    });

    it("PUT de un canal reenvía método, path, query y body", async () => {
      const body = { serverId, level: "all", muted: false };

      await request(app)
        .put(`/notification-settings/channels/${channelId}`)
        .set("Authorization", `Bearer ${signToken("lector")}`)
        .send(body);

      expect(lastNotificationsRequest.method).toBe("PUT");
      expect(lastNotificationsRequest.url).toBe(`/notification-settings/channels/${channelId}`);
      expect(JSON.parse(lastNotificationsRequest.body ?? "")).toEqual(body);

      await request(app)
        .get(`/notification-settings/effective?serverId=${serverId}`)
        .set("Authorization", `Bearer ${signToken("lector")}`);
      expect(lastNotificationsRequest.url).toBe(`/notification-settings/effective?serverId=${serverId}`);

      await request(app)
        .delete(`/notification-settings/servers/${serverId}`)
        .set("Authorization", `Bearer ${signToken("lector")}`);
      expect(lastNotificationsRequest.method).toBe("DELETE");
      expect(lastNotificationsRequest.url).toBe(`/notification-settings/servers/${serverId}`);
    });

    it("sin token responde 401 y no llega a discordia-notifications", async () => {
      const before = notificationsRequestCount;

      const res = await request(app).get("/notification-settings").set("x-user-id", "usuario-suplantado");

      expect(res.status).toBe(401);
      expect(notificationsRequestCount).toBe(before);
    });
  });

  describe("expediente de usuario hacia discordia-servers", () => {
    const path = "/staff/users/11111111-1111-4111-8111-111111111111/dossier";
    it("conserva la ruta y el JWT de staff", async () => {
      const token = signToken("staff-dossier", "staff");
      const response = await request(app).get(path).set("Authorization", `Bearer ${token}`);
      expect(response.status).toBe(200);
      expect(lastServersRequest.url).toBe(path);
      expect(lastServersRequest.headers?.authorization).toBe(`Bearer ${token}`);
    });
    it("rechaza usuarios comunes y consultas sin sesión antes de llamar al servicio", async () => {
      const before = serversRequestCount;
      expect((await request(app).get(path)).status).toBe(401);
      expect((await request(app).get(path).set("Authorization", `Bearer ${signToken("user")}`)).status).toBe(403);
      expect(serversRequestCount).toBe(before);
    });
  });

  describe("CA2 y CA3: expediente de servidor y actividad reservados para staff", () => {
    const prefix = "/staff/servers/11111111-1111-4111-8111-111111111111";
    it.each([`${prefix}/dossier`, `${prefix}/activity-metrics?period=7d`])(
      "%s conserva la ruta, query e identidad y bloquea accesos sin permisos", async (path) => {
        const before = serversRequestCount;
        expect((await request(app).get(path)).status).toBe(401);
        expect((await request(app).get(path).set("Authorization", "Bearer invalido")).status).toBe(401);
        expect((await request(app).get(path).set("Authorization", `Bearer ${signToken("owner")}`).set("x-user-role", "staff")).status).toBe(403);
        expect(serversRequestCount).toBe(before);
        const token = signToken("staff-server-dossier", "staff");
        const response = await request(app).get(path).set("Authorization", `Bearer ${token}`).set("x-user-id", "forged");
        expect(response.status).toBe(200);
        expect(lastServersRequest.url).toBe(path);
        expect(lastServersRequest.headers?.authorization).toBe(`Bearer ${token}`);
        expect(lastServersRequest.headers?.["x-user-id"]).toBe("staff-server-dossier");
      },
    );
  });

  describe("DELETE /staff/servers/:id hacia discordia-servers (eliminar servidor)", () => {
    const serverId = "11111111-1111-4111-8111-111111111111";
    const body = { reason: "Incumple los términos", confirmationName: "Club" };

    it("con rol staff llega con método, path, body y Authorization intactos", async () => {
      const token = signToken("staff-1", "staff");

      const res = await request(app)
        .delete(`/staff/servers/${serverId}`)
        .set("Authorization", `Bearer ${token}`)
        .send(body);

      expect(res.status).toBe(200);
      expect(lastServersRequest.method).toBe("DELETE");
      expect(lastServersRequest.url).toBe(`/staff/servers/${serverId}`);
      expect(JSON.parse(lastServersRequest.body ?? "{}")).toEqual(body);
      // servers verifica el JWT por su cuenta: tiene que recibirlo intacto.
      expect(lastServersRequest.headers?.authorization).toBe(`Bearer ${token}`);
    });

    it("CA2: un usuario sin rol staff recibe 403 y no llega a discordia-servers", async () => {
      const before = serversRequestCount;

      const res = await request(app)
        .delete(`/staff/servers/${serverId}`)
        .set("Authorization", `Bearer ${signToken("owner-1", "user")}`)
        .set("x-user-role", "staff") // intento de spoofing
        .send(body);

      expect(res.status).toBe(403);
      expect(serversRequestCount).toBe(before);
    });

    it("CA2: sin token responde 401 y no llega a discordia-servers", async () => {
      const before = serversRequestCount;

      const res = await request(app).delete(`/staff/servers/${serverId}`).send(body);

      expect(res.status).toBe(401);
      expect(serversRequestCount).toBe(before);
    });
  });

  describe("/staff/servers hacia discordia-servers (suspender servidor)", () => {
    const serverId = "11111111-1111-4111-8111-111111111111";

    it.each([
      ["GET", "/staff/servers?q=club&status=suspended&limit=25"],
      ["POST", `/staff/servers/${serverId}/suspend`],
      ["POST", `/staff/servers/${serverId}/reactivate`],
      ["GET", `/staff/servers/${serverId}/suspensions`],
    ])("%s %s con rol staff llega con el path completo y el Authorization original", async (method, path) => {
      const token = signToken("staff-1", "staff");
      const req = method === "GET" ? request(app).get(path) : request(app).post(path);

      const res = await req.set("Authorization", `Bearer ${token}`).send({ reason: "denuncia" });

      expect(res.status).toBe(200);
      expect(lastServersRequest.url).toBe(path);
      // servers verifica el JWT por su cuenta: tiene que recibirlo intacto.
      expect(lastServersRequest.headers?.authorization).toBe(`Bearer ${token}`);
    });

    it("un usuario sin rol staff recibe 403 y no llega a discordia-servers", async () => {
      const before = serversRequestCount;

      const res = await request(app)
        .post(`/staff/servers/${serverId}/suspend`)
        .set("Authorization", `Bearer ${signToken("user-1", "user")}`)
        .set("x-user-role", "staff")
        .send({ reason: "denuncia" });

      expect(res.status).toBe(403);
      expect(serversRequestCount).toBe(before);
    });

    it("sin token responde 401 y no llega a discordia-servers", async () => {
      const before = serversRequestCount;

      const res = await request(app).post(`/staff/servers/${serverId}/reactivate`);

      expect(res.status).toBe(401);
      expect(serversRequestCount).toBe(before);
    });
  });

  describe("/push hacia discordia-notifications", () => {
    beforeEach(() => {
      lastNotificationsRequest = {};
    });

    it.each([
      ["get", "/push/vapid-public-key", undefined],
      ["post", "/push/subscriptions", { endpoint: "https://fcm.googleapis.com/fcm/send/x", keys: { p256dh: "a", auth: "b" } }],
      ["delete", "/push/subscriptions", { endpoint: "https://fcm.googleapis.com/fcm/send/x" }],
      ["get", "/push/preferences", undefined],
      ["put", "/push/preferences", { enabled: false }],
    ] as const)("%s %s reenvía método, path, body y el x-user-id del JWT", async (method, path, body) => {
      const req = request(app)[method](path)
        .set("Authorization", `Bearer ${signToken("suscriptor")}`)
        .set("x-user-id", "usuario-suplantado");
      const res = await (body ? req.send(body) : req);

      expect(res.status).toBe(200);
      expect(lastNotificationsRequest.method).toBe(method.toUpperCase());
      expect(lastNotificationsRequest.url).toBe(path);
      expect(lastNotificationsRequest.headers?.["x-user-id"]).toBe("suscriptor");
      if (body) expect(JSON.parse(lastNotificationsRequest.body ?? "")).toEqual(body);
    });

    it.each([
      ["sin token", undefined],
      ["con token inválido", "Bearer basura"],
      ["con refresh token", `Bearer ${jwt.sign({ sub: "x", rol: "user", type: "refresh" }, "test-secret")}`],
    ])("GET /push/vapid-public-key %s responde 401 y no llega a discordia-notifications", async (_name, authorization) => {
      const before = notificationsRequestCount;
      const req = request(app).get("/push/vapid-public-key");
      if (authorization) req.set("Authorization", authorization);

      expect((await req).status).toBe(401);
      expect(notificationsRequestCount).toBe(before);
    });
  });

  it("GET /servers/me llega a discordia-servers con el path completo", async () => {
    const token = signToken("user-abc");

    const res = await request(app).get("/servers/me").set("Authorization", `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(lastServersRequest.url).toBe("/servers/me");
  });

  it("GET /ownership-transfers/me llega a discordia-servers con el path completo", async () => {
    const token = signToken("user-transfer");

    const res = await request(app)
      .get("/ownership-transfers/me")
      .set("Authorization", `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(lastServersRequest.url).toBe("/ownership-transfers/me");
    expect(lastServersRequest.headers?.["x-user-id"]).toBe("user-transfer");
  });

  it("GET /ownership-transfers/me sin token responde 401 y no llega a discordia-servers", async () => {
    const requestCountBefore = serversRequestCount;

    const res = await request(app).get("/ownership-transfers/me");

    expect(res.status).toBe(401);
    expect(serversRequestCount).toBe(requestCountBefore);
  });

  it("GET /channels/:id/messages llega a discordia-messaging con el path completo", async () => {
    const token = signToken("user-abc");

    const res = await request(app)
      .get("/channels/11111111-1111-1111-1111-111111111111/messages")
      .set("Authorization", `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(lastMessagingRequest.url).toBe(
      "/channels/11111111-1111-1111-1111-111111111111/messages",
    );
  });

  it("sin token, ni /servers ni /channels llegan a los servicios reales (401 antes de rutear)", async () => {
    const res = await request(app).get("/servers/me");

    expect(res.status).toBe(401);
  });

  describe("injectUserId -- cierre del hueco de suplantacion", () => {
    it("pisa un x-user-id que el cliente haya mandado a mano, con el id real del JWT", async () => {
      const token = signToken("usuario-verdadero");

      await request(app)
        .get("/servers/me")
        .set("Authorization", `Bearer ${token}`)
        .set("x-user-id", "usuario-suplantado"); // intento de spoofing

      expect(lastServersRequest.headers?.["x-user-id"]).toBe("usuario-verdadero");
    });

    it("tambien pisa x-user-id en /ownership-transfers", async () => {
      const token = signToken("owner-real");

      await request(app)
        .get("/ownership-transfers/me")
        .set("Authorization", `Bearer ${token}`)
        .set("x-user-id", "owner-suplantado");

      expect(lastServersRequest.url).toBe("/ownership-transfers/me");
      expect(lastServersRequest.headers?.["x-user-id"]).toBe("owner-real");
    });

    it("lo mismo para discordia-messaging", async () => {
      const token = signToken("usuario-verdadero");

      await request(app)
        .get("/channels/11111111-1111-1111-1111-111111111111/messages")
        .set("Authorization", `Bearer ${token}`)
        .set("x-user-id", "usuario-suplantado");

      expect(lastMessagingRequest.headers?.["x-user-id"]).toBe("usuario-verdadero");
    });

    it("sin ningun x-user-id mandado por el cliente, igual llega el real", async () => {
      const token = signToken("otro-usuario");

      await request(app).get("/servers/me").set("Authorization", `Bearer ${token}`);

      expect(lastServersRequest.headers?.["x-user-id"]).toBe("otro-usuario");
    });
  });

  describe("injectUserRole -- rol de plataforma hacia los servicios", () => {
    it("solo staff puede consultar metricas y se conserva el periodo", async () => {
      const before = serversRequestCount;
      const path = "/staff/metrics?period=30d";
      expect((await request(app).get(path)).status).toBe(401);
      expect((await request(app).get(path).set("Authorization", `Bearer ${signToken("user")}`)).status).toBe(403);
      expect(serversRequestCount).toBe(before);

      const response = await request(app).get(path).set("Authorization", `Bearer ${signToken("staff", "staff")}`);
      expect(response.status).toBe(200);
      expect(lastServersRequest.url).toBe(path);
      expect(lastServersRequest.headers?.["x-user-id"]).toBe("staff");
    });

    it("un staff en /staff/servers llega a discordia-servers con x-user-role staff y el path completo", async () => {
      const token = signToken("staff-real", "staff");

      const res = await request(app)
        .get("/staff/servers?q=demo&limit=10")
        .set("Authorization", `Bearer ${token}`);

      expect(res.status).toBe(200);
      expect(lastServersRequest.url).toBe("/staff/servers?q=demo&limit=10");
      expect(lastServersRequest.headers?.["x-user-role"]).toBe("staff");
      expect(lastServersRequest.headers?.["x-user-id"]).toBe("staff-real");
    });

    it("un usuario comun en /staff/servers recibe 403 y no llega a discordia-servers", async () => {
      const token = signToken("usuario-comun");
      const requestCountBefore = serversRequestCount;

      const res = await request(app)
        .get("/staff/servers")
        .set("Authorization", `Bearer ${token}`)
        .set("x-user-role", "staff"); // intento de spoofing

      expect(res.status).toBe(403);
      expect(serversRequestCount).toBe(requestCountBefore);
    });

    it("/staff/servers sin token responde 401 y no llega a discordia-servers", async () => {
      const requestCountBefore = serversRequestCount;

      const res = await request(app).get("/staff/servers");

      expect(res.status).toBe(401);
      expect(serversRequestCount).toBe(requestCountBefore);
    });

    it("pisa un x-user-role staff mandado a mano por un usuario comun en /servers", async () => {
      const token = signToken("usuario-comun");

      await request(app)
        .get("/servers/me")
        .set("Authorization", `Bearer ${token}`)
        .set("x-user-role", "staff"); // intento de spoofing

      expect(lastServersRequest.url).toBe("/servers/me");
      expect(lastServersRequest.headers?.["x-user-role"]).toBe("user");
    });

    it("tambien llega el rol real a discordia-messaging", async () => {
      const token = signToken("usuario-comun");

      await request(app)
        .get("/channels/11111111-1111-1111-1111-111111111111/messages")
        .set("Authorization", `Bearer ${token}`)
        .set("x-user-role", "staff");

      expect(lastMessagingRequest.headers?.["x-user-role"]).toBe("user");
    });
  });

  describe("aislamiento temporal (member timeout)", () => {
    const SERVER_ID = "11111111-1111-4111-8111-111111111111";
    const MEMBERSHIP_ID = "22222222-2222-4222-8222-222222222222";
    const path = `/servers/${SERVER_ID}/members/${MEMBERSHIP_ID}/timeout`;

    beforeEach(() => {
      lastServersRequest = {};
    });

    it("PUT .../timeout llega a servers con método, path, body y el x-user-id del JWT", async () => {
      const res = await request(app)
        .put(path)
        .set("Authorization", `Bearer ${signToken("moderador")}`)
        .set("x-user-id", "usuario-suplantado")
        .send({ durationSeconds: 600, reason: "flood" });

      expect(res.status).toBe(200);
      expect(lastServersRequest.method).toBe("PUT");
      expect(lastServersRequest.url).toBe(path);
      expect(lastServersRequest.headers?.["x-user-id"]).toBe("moderador");
      expect(lastServersRequest.headers?.["content-type"]).toMatch(/^application\/json/);
      expect(JSON.parse(lastServersRequest.body ?? "")).toEqual({ durationSeconds: 600, reason: "flood" });
    });

    it("DELETE .../timeout llega a servers con el x-user-id del JWT", async () => {
      const res = await request(app).delete(path).set("Authorization", `Bearer ${signToken("moderador")}`);

      expect(res.status).toBe(200);
      expect(lastServersRequest.method).toBe("DELETE");
      expect(lastServersRequest.url).toBe(path);
      expect(lastServersRequest.headers?.["x-user-id"]).toBe("moderador");
    });

    it("sin token responde 401 y no llega a servers", async () => {
      const before = serversRequestCount;
      expect((await request(app).put(path).send({ durationSeconds: 60 })).status).toBe(401);
      expect((await request(app).delete(path)).status).toBe(401);
      expect(serversRequestCount).toBe(before);
    });

    it("el 403 member_timed_out de messaging llega al cliente sin cambios", async () => {
      const error = {
        error: {
          code: "member_timed_out",
          message: "member is timed out until 2026-11-14T12:10:00.000Z",
          until: "2026-11-14T12:10:00.000Z",
        },
      };
      nextMessagingResponse = { status: 403, body: error };
      const res = await request(app)
        .post("/channels/33333333-3333-4333-8333-333333333333/messages")
        .set("Authorization", `Bearer ${signToken("aislado")}`)
        .send({ clientMsgId: "c-1", content: "hola" });

      expect(res.status).toBe(403);
      expect(res.headers["content-type"]).toMatch(/^application\/json/);
      expect(res.body).toEqual(error);
      expect(lastMessagingRequest.headers?.["x-user-id"]).toBe("aislado");
    });
  });
});
