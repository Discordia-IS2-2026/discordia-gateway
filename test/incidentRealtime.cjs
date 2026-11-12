// Manual: compilar gateway y notifications; requiere Cassandra, PostgreSQL y RabbitMQ locales.
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { createServer } = require('node:http');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const path = require('node:path');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const { connect } = require('amqplib');
const store = require('../dist/incidentStore.js');
const { IncidentEventsPublisher } = require('../dist/incidentEvents.js');
const notifications = path.resolve(__dirname, '../../discordia-notifications');
const load = (file) => import(pathToFileURL(path.join(notifications, 'dist', file)).href);

(async () => {
  const { createSocketServer, SOCKET_PATH } = await load('realtime/socket-server.js');
  const { createRealtimeNotifier } = await load('realtime/notifier.js');
  const { platformConsumer } = await load('consumers/platform.consumer.js');
  const { prisma, disconnectPrisma } = await load('infra/database/prisma.js');
  const { loggerFor } = await load('logging/logger.js');
  const { io: connectSocket } = createRequire(path.join(notifications, 'package.json'))('socket.io-client');
  const queue = `discordia-notifications.test-platform-${randomUUID()}`;
  const logger = loggerFor('incident-integration');
  const server = createServer();
  const io = createSocketServer({ jwtSecret: process.env.JWT_SECRET,
    isTokenRevoked: async () => false, listServerIds: async () => [], logger });
  io.attach(server);
  const publisher = new IncidentEventsPublisher();
  const connection = await connect(process.env.RABBITMQ_URL);
  const channel = await connection.createChannel();
  const eventIds = [];
  const incident = { id: randomUUID(), title: 'Integración temporal', description: 'Prueba',
    affectedServices: ['test'], status: 'degraded', createdAt: new Date().toISOString(), resolvedAt: null, resolvedBy: null };
  let socket;
  try {
    await platformConsumer({ db: prisma, realtime: createRealtimeNotifier(io, logger), logger, queue })(channel);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const token = jwt.sign({ sub: randomUUID(), type: 'access', rol: 'user' }, process.env.JWT_SECRET);
    socket = connectSocket(`http://127.0.0.1:${server.address().port}`, { path: SOCKET_PATH,
      transports: ['websocket'], auth: { token }, autoConnect: false });
    const connected = once(socket, 'connect', { signal: AbortSignal.timeout(5000) });
    socket.connect();
    await connected;
    async function deliver() {
      const pending = (await store.pendingIncidentNotifications()).find((item) => item.id === incident.id);
      assert.ok(pending);
      eventIds.push(pending.eventId);
      const received = once(socket, 'platform.status.updated', { signal: AbortSignal.timeout(5000) });
      await publisher.flush();
      assert.deepEqual(await received, [{}]);
    }
    await store.saveIncident(incident);
    await deliver();
    assert.ok((await store.listIncidents()).find((item) => item.id === incident.id));
    await store.resolveIncident(incident.id, 'test-staff');
    await deliver();
    assert.ok((await store.listIncidents()).find((item) => item.id === incident.id).resolvedAt);
    await store.deleteIncident(incident.id);
    await deliver();
    assert.equal((await store.listIncidents()).some((item) => item.id === incident.id), false);
    console.log('Cassandra → RabbitMQ → notifications → WebSocket autenticado: OK (publicar, resolver, eliminar)');
  } finally {
    socket?.disconnect();
    await publisher.close();
    await store.deleteIncident(incident.id);
    for (const event of await store.pendingIncidentNotifications()) {
      if (event.id === incident.id) await store.completeIncidentNotification(event);
    }
    await store.closeIncidentStore();
    await channel.deleteQueue(queue).catch(() => {});
    await channel.deleteQueue(`${queue}.dlq`).catch(() => {});
    await connection.close();
    await io.close();
    await prisma.processedEvent.deleteMany({ where: { eventId: { in: eventIds } } });
    await disconnectPrisma();
  }
})().catch((error) => { console.error(error); process.exit(1); });
