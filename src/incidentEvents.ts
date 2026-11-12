import { connect, ChannelModel, ConfirmChannel } from "amqplib";
import { config } from "./config";
import { pendingIncidentNotifications, completeIncidentNotification } from "./incidentStore";

const EXCHANGE = "discordia.platform";
const QUEUE = "discordia-notifications.platform";
const EVENT = "platform.status.updated";

/** La notificación pendiente se guarda atómicamente en la misma fila que el cambio. */
export class IncidentEventsPublisher {
  private connection?: ChannelModel;
  private channel?: ConfirmChannel;
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = true;
  private running?: Promise<void>;

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    this.tick();
  }

  private tick() {
    this.running = this.flush().catch((error) => {
      console.error("No se pudieron publicar los eventos de incidentes; se reintentará", error);
    }).finally(() => {
      if (!this.stopped) this.timer = setTimeout(() => this.tick(), 1000);
    });
  }

  async flush() {
    const pending = await pendingIncidentNotifications();
    if (!pending.length) return;
    const channel = await this.getChannel();
    for (const event of pending) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("RabbitMQ confirm timeout")), 10_000);
        channel.publish(EXCHANGE, EVENT, Buffer.from(JSON.stringify({
          eventId: event.eventId, type: EVENT, payload: {},
        })), { persistent: true, contentType: "application/json", messageId: event.eventId },
        (error) => { clearTimeout(timer); if (error) reject(error); else resolve(); });
      });
      await completeIncidentNotification(event);
    }
  }

  private async getChannel(): Promise<ConfirmChannel> {
    if (this.channel) return this.channel;
    const connection = await connect(config.rabbitmqUrl, { timeout: 5000 });
    this.connection = connection;
    connection.on("error", () => {});
    connection.on("close", () => { if (this.connection === connection) { this.connection = undefined; this.channel = undefined; } });
    try {
      const channel = await connection.createConfirmChannel();
      channel.on("error", () => {});
      channel.on("close", () => { if (this.channel === channel) { this.channel = undefined; void connection.close().catch(() => {}); } });
      await channel.assertExchange(EXCHANGE, "topic", { durable: true });
      // Declarar la cola antes del publish conserva eventos aunque notifications esté apagado.
      await channel.assertQueue(QUEUE, { durable: true, deadLetterExchange: "discordia.notifications.dlx", deadLetterRoutingKey: QUEUE });
      await channel.bindQueue(QUEUE, EXCHANGE, EVENT);
      this.channel = channel;
      return channel;
    } catch (error) { await connection.close().catch(() => {}); throw error; }
  }

  async close() {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.connection?.close().catch(() => {});
    await this.running;
    await this.connection?.close().catch(() => {});
  }
}

export const incidentEvents = new IncidentEventsPublisher();
