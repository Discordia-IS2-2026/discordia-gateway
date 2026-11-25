import { Response } from "express";
import jwt from "jsonwebtoken";
import { authenticate, requireStaff, AuthenticatedRequest } from "../src/middleware/authenticate";

function mockResponse(): Response {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res as Response;
}

describe("authenticate", () => {
  it("deja pasar rutas públicas sin exigir token", () => {
    const req = { path: "/auth/login", headers: {} } as AuthenticatedRequest;
    const res = mockResponse();
    const next = jest.fn();

    authenticate(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
  });

  it("/auth/login/2fa es pública (el mfa_token viaja en el body)", () => {
    const req = { path: "/auth/login/2fa", headers: {} } as AuthenticatedRequest;
    const res = mockResponse();
    const next = jest.fn();

    authenticate(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
  });

  it("/auth/2fa/setup no es pública: sin token responde 401", () => {
    const req = { path: "/auth/2fa/setup", headers: {} } as AuthenticatedRequest;
    const res = mockResponse();
    const next = jest.fn();

    authenticate(req, res, next);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();
  });

  it("lee el claim bot del access token (solo el booleano true)", () => {
    const run = (extra: Record<string, unknown>) => {
      const token = jwt.sign({ sub: "u", rol: "user", type: "access", ...extra }, process.env.JWT_SECRET!);
      const req = { path: "/channels/x", headers: { authorization: `Bearer ${token}` } } as AuthenticatedRequest;
      authenticate(req, mockResponse(), jest.fn());
      return req.user;
    };
    expect(run({ bot: true })).toEqual({ id: "u", rol: "user", bot: true });
    expect(run({})).toEqual({ id: "u", rol: "user" });
    expect(run({ bot: "true" })).toEqual({ id: "u", rol: "user" });
  });

  it("conserva bot y los tiempos de sesión staff del mismo JWT tras el merge", () => {
    const issuedAt = Math.floor(Date.now() / 1000);
    const expiresAt = issuedAt + 300;
    const token = jwt.sign({
      sub: "11111111-1111-4111-8111-111111111111", rol: "staff", type: "access",
      bot: true, iat: issuedAt, exp: expiresAt,
    }, process.env.JWT_SECRET!);
    const req = {
      path: "/billing/staff/users/22222222-2222-4222-8222-222222222222/wallet",
      headers: { authorization: `Bearer ${token}` },
    } as AuthenticatedRequest;
    const next = jest.fn();
    const res = mockResponse();

    authenticate(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
    expect(req.user).toEqual({ id: "11111111-1111-4111-8111-111111111111", rol: "staff", bot: true });
    expect(req.tokenIssuedAt).toBe(issuedAt);
    expect(req.tokenExpiresAt).toBe(expiresAt);
  });

  it('rechaza con 401 un token con type "mfa" en una ruta protegida', () => {
    const token = jwt.sign({ sub: "user-1", type: "mfa", jti: "j" }, process.env.JWT_SECRET!);
    const req = {
      path: "/users/me",
      headers: { authorization: `Bearer ${token}` },
    } as AuthenticatedRequest;
    const res = mockResponse();
    const next = jest.fn();

    authenticate(req, res, next);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();
    expect(req.user).toBeUndefined();
  });

  it("rechaza con 401 si no hay header Authorization", () => {
    const req = { path: "/users/me", headers: {} } as AuthenticatedRequest;
    const res = mockResponse();
    const next = jest.fn();

    authenticate(req, res, next);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();
  });

  it("rechaza con 401 si el token es inválido", () => {
    const req = {
      path: "/users/me",
      headers: { authorization: "Bearer token-falso" },
    } as AuthenticatedRequest;
    const res = mockResponse();
    const next = jest.fn();

    authenticate(req, res, next);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();
  });

  it("acepta un token de tipo access y deja el usuario en req.user", () => {
    const token = jwt.sign({ sub: "user-123", rol: "user", type: "access" }, "test-secret");
    const req = {
      path: "/users/me",
      headers: { authorization: `Bearer ${token}` },
    } as AuthenticatedRequest;
    const res = mockResponse();
    const next = jest.fn();

    authenticate(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(req.user).toEqual({ id: "user-123", rol: "user" });
  });

  it("rechaza con 401 un refresh token usado como access token (mismo secreto, type distinto)", () => {
    const refreshToken = jwt.sign({ sub: "user-123", rol: "user", type: "refresh" }, "test-secret");
    const req = {
      path: "/users/me",
      headers: { authorization: `Bearer ${refreshToken}` },
    } as AuthenticatedRequest;
    const res = mockResponse();
    const next = jest.fn();

    authenticate(req, res, next);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();
  });

  it("rechaza con 401 un token sin el campo type (formato antiguo, ya no válido)", () => {
    const tokenSinType = jwt.sign({ sub: "user-123", rol: "user" }, "test-secret");
    const req = {
      path: "/users/me",
      headers: { authorization: `Bearer ${tokenSinType}` },
    } as AuthenticatedRequest;
    const res = mockResponse();
    const next = jest.fn();

    authenticate(req, res, next);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();
  });

  it("deja pasar /auth/refresh sin token (bug corregido: antes exigía JWT)", () => {
    const req = { path: "/auth/refresh", headers: {} } as AuthenticatedRequest;
    const res = mockResponse();
    const next = jest.fn();

    authenticate(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
  });

  it("deja pasar las rutas de recupero de contraseña sin token", () => {
    for (const path of ["/auth/password/forgot", "/auth/password/reset"]) {
      const req = { path, headers: {} } as AuthenticatedRequest;
      const res = mockResponse();
      const next = jest.fn();

      authenticate(req, res, next);

      expect(next).toHaveBeenCalledTimes(1);
    }
  });

  it("exige token en /auth/logout (no es una ruta pública)", () => {
    const req = { path: "/auth/logout", headers: {} } as AuthenticatedRequest;
    const res = mockResponse();
    const next = jest.fn();

    authenticate(req, res, next);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();
  });
});

describe("requireStaff", () => {
  it("bloquea con 403 a un usuario que no es staff", () => {
    const req = { user: { id: "1", rol: "user" } } as AuthenticatedRequest;
    const res = mockResponse();
    const next = jest.fn();

    requireStaff(req, res, next);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });

  it("deja pasar a un usuario con rol staff", () => {
    const req = { user: { id: "1", rol: "staff" } } as AuthenticatedRequest;
    const res = mockResponse();
    const next = jest.fn();

    requireStaff(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
  });
});
