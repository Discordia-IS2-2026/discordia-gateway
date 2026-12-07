import http from "http";
import request from "supertest";
import jwt from "jsonwebtoken";

jest.mock("redis", () => {
  const client = {
    connect: jest.fn().mockResolvedValue(undefined),
    on: jest.fn(),
    incr: jest.fn().mockResolvedValue(1),
    expire: jest.fn().mockResolvedValue(undefined),
    pTTL: jest.fn().mockResolvedValue(240_000),
    ping: jest.fn().mockResolvedValue("PONG"),
    get: jest.fn().mockResolvedValue(null),
  };
  return { createClient: jest.fn(() => client) };
});

import { app } from "../src/app";

function signToken(sub: string) {
  return jwt.sign({ sub, rol: "user", type: "access" }, "test-secret");
}

describe("POST /music/join hacia discordia-music", () => {
  let musicServer: http.Server;
  let lastMusicRequest: {
    url?: string;
    method?: string;
    headers?: http.IncomingHttpHeaders;
    body?: string;
  } = {};

  beforeAll((done) => {
    musicServer = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        lastMusicRequest = {
          url: req.url,
          method: req.method,
          headers: req.headers,
          body,
        };
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ serverId: "server-1", alreadyMember: false }));
      });
    });
    musicServer.listen(34577, done);
  });

  afterAll((done) => {
    musicServer.close(done);
  });

  beforeEach(() => {
    lastMusicRequest = {};
  });

  it("reenvía el código con la identidad autenticada y el token interno", async () => {
    const res = await request(app)
      .post("/music/join")
      .set("Authorization", `Bearer ${signToken("owner-1")}`)
      .set("x-user-id", "forged-user")
      .send({ code: "invite-code" });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ serverId: "server-1", alreadyMember: false });
    expect(lastMusicRequest.url).toBe("/music/join");
    expect(lastMusicRequest.method).toBe("POST");
    expect(lastMusicRequest.headers?.["x-user-id"]).toBe("owner-1");
    expect(lastMusicRequest.headers?.["x-internal-token"]).toBe("test-internal-token");
    expect(JSON.parse(lastMusicRequest.body!)).toEqual({ code: "invite-code" });
  });

  it("exige autenticación", async () => {
    expect((await request(app).post("/music/join").send({ code: "invite-code" })).status).toBe(
      401
    );
    expect(
      (
        await request(app)
          .post("/music/join")
          .set("Authorization", "Bearer invalid")
          .send({ code: "invite-code" })
      ).status
    ).toBe(401);
  });
});
