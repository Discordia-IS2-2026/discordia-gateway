jest.mock("redis", () => {
  const client = {
    connect: jest.fn().mockResolvedValue(undefined),
    on: jest.fn(),
    incr: jest.fn().mockResolvedValue(1),
    expire: jest.fn().mockResolvedValue(undefined),
    ping: jest.fn().mockResolvedValue("PONG"),
  };
  return { createClient: jest.fn(() => client) };
});

import { app } from "../src/app";
import { incidentEvents } from "../src/incidentEvents";

jest.mock("../src/incidentEvents", () => ({
  incidentEvents: { start: jest.fn(), close: jest.fn().mockResolvedValue(undefined) },
}));

describe("index.ts", () => {
  it("arranca el servidor Express en el puerto configurado", () => {
    const fakeServer = { on: jest.fn() };
    const listenSpy = jest
      .spyOn(app, "listen")
      .mockImplementation(((..._args: unknown[]) => fakeServer as unknown as ReturnType<typeof app.listen>) as typeof app.listen);

    require("../src/index");

    expect(listenSpy).toHaveBeenCalled();
    expect(incidentEvents.start).toHaveBeenCalledTimes(1);
    expect(fakeServer.on).toHaveBeenCalledWith("upgrade", expect.any(Function));
    listenSpy.mockRestore();
  });
});
