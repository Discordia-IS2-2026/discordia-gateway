import { Response } from "express";
import { AuthenticatedRequest } from "../src/middleware/authenticate";
import { injectUserRole } from "../src/middleware/injectUserRole";

describe("injectUserRole", () => {
  it("pisa el x-user-role del cliente con el rol real del JWT", () => {
    const req = {
      user: { id: "1", rol: "user" },
      headers: { "x-user-role": "staff" },
    } as unknown as AuthenticatedRequest;
    const next = jest.fn();

    injectUserRole(req, {} as Response, next);

    expect(req.headers["x-user-role"]).toBe("user");
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("propaga el rol staff", () => {
    const req = { user: { id: "1", rol: "staff" }, headers: {} } as unknown as AuthenticatedRequest;
    const next = jest.fn();

    injectUserRole(req, {} as Response, next);

    expect(req.headers["x-user-role"]).toBe("staff");
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("en rutas publicas (sin usuario autenticado) descarta el x-user-role del cliente", () => {
    const req = { headers: { "x-user-role": "staff" } } as unknown as AuthenticatedRequest;
    const next = jest.fn();

    injectUserRole(req, {} as Response, next);

    expect(req.headers["x-user-role"]).toBeUndefined();
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("marca x-user-bot solo para cuentas de servicio y descarta el del cliente", () => {
    const bot = { user: { id: "1", rol: "user", bot: true }, headers: {} } as unknown as AuthenticatedRequest;
    const human = {
      user: { id: "2", rol: "user" },
      headers: { "x-user-bot": "true" },
    } as unknown as AuthenticatedRequest;
    const anonymous = { headers: { "x-user-bot": "true" } } as unknown as AuthenticatedRequest;

    injectUserRole(bot, {} as Response, jest.fn());
    injectUserRole(human, {} as Response, jest.fn());
    injectUserRole(anonymous, {} as Response, jest.fn());

    expect(bot.headers["x-user-bot"]).toBe("true");
    expect(human.headers["x-user-bot"]).toBeUndefined();
    expect(anonymous.headers["x-user-bot"]).toBeUndefined();
  });
});
