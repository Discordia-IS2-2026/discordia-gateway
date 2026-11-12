import { EventEmitter } from "events";
import { connect } from "amqplib";
import { IncidentEventsPublisher } from "../src/incidentEvents";
import { pendingIncidentNotifications, completeIncidentNotification } from "../src/incidentStore";

jest.mock("amqplib", () => ({ connect: jest.fn() }));
jest.mock("../src/incidentStore", () => ({ pendingIncidentNotifications: jest.fn(), completeIncidentNotification: jest.fn() }));

beforeEach(() => jest.resetAllMocks());

function broker(error?: Error) {
  const channel = Object.assign(new EventEmitter(), {
    assertExchange: jest.fn(), assertQueue: jest.fn(), bindQueue: jest.fn(),
    publish: jest.fn((_exchange, _key, _body, _options, confirm) => confirm(error)),
  });
  const connection = Object.assign(new EventEmitter(), { createConfirmChannel: async () => channel, close: jest.fn(async () => {}) });
  jest.mocked(connect).mockResolvedValue(connection as unknown as Awaited<ReturnType<typeof connect>>);
  return channel;
}

it("publica sin contenido privado y limpia el pendiente solo después de confirmación", async () => {
  const channel = broker();
  const event = { id: "incident", eventId: "event", deleted: false };
  jest.mocked(pendingIncidentNotifications).mockResolvedValue([event]);
  const publisher = new IncidentEventsPublisher();
  await publisher.flush();
  expect(channel.assertQueue).toHaveBeenCalledWith("discordia-notifications.platform", expect.objectContaining({ durable: true }));
  const [, key, body, options] = channel.publish.mock.calls[0];
  expect(key).toBe("platform.status.updated");
  expect(JSON.parse(body.toString())).toEqual({ eventId: "event", type: key, payload: {} });
  expect(options.persistent).toBe(true);
  expect(completeIncidentNotification).toHaveBeenCalledWith(event);
  await publisher.close();
});

it("conserva el pendiente para reintentar si RabbitMQ no confirma", async () => {
  broker(new Error("broker unavailable"));
  jest.mocked(pendingIncidentNotifications).mockResolvedValue([{ id: "incident", eventId: "event", deleted: true }]);
  const publisher = new IncidentEventsPublisher();
  await expect(publisher.flush()).rejects.toThrow("broker unavailable");
  expect(completeIncidentNotification).not.toHaveBeenCalled();
  await publisher.close();
});

it("no abre una conexión si no hay eventos pendientes", async () => {
  jest.mocked(pendingIncidentNotifications).mockResolvedValue([]);
  await new IncidentEventsPublisher().flush();
  expect(connect).not.toHaveBeenCalled();
});
