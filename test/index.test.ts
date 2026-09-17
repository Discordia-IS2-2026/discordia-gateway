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

describe("index.ts", () => {
  it("arranca el servidor Express en el puerto configurado", () => {
    const listenSpy = jest
      .spyOn(app, "listen")
      .mockImplementation(((..._args: unknown[]) => ({} as ReturnType<typeof app.listen>)) as typeof app.listen);

    require("../src/index");

    expect(listenSpy).toHaveBeenCalled();
    listenSpy.mockRestore();
  });
});
