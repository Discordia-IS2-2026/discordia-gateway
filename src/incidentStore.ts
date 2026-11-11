import { Client, types } from "cassandra-driver";
import type { PlatformIncident } from "./platformStatus";

const client = new Client({
  contactPoints: (process.env.CASSANDRA_CONTACT_POINTS ?? "127.0.0.1").split(",").map((host) => host.trim()),
  localDataCenter: process.env.CASSANDRA_LOCAL_DATACENTER ?? "datacenter1",
  protocolOptions: { port: Number(process.env.CASSANDRA_PORT ?? 9042) },
});
const table = "discordia_platform.incidents";
let initialization: Promise<void> | undefined;

export function initializeIncidentStore(): Promise<void> {
  if (!initialization) {
    initialization = (async () => {
      await client.execute("CREATE KEYSPACE IF NOT EXISTS discordia_platform WITH replication = {'class': 'SimpleStrategy', 'replication_factor': 1}");
      // shortcut: una partición para el bajo volumen de avisos administrativos; particionar por período si crece el historial.
      await client.execute(`CREATE TABLE IF NOT EXISTS ${table} (
        platform text, id text, title text, description text, affected_services list<text>,
        status text, created_at timestamp, resolved_at timestamp, resolved_by text,
        PRIMARY KEY (platform, id))`);
    })().catch((error) => { initialization = undefined; throw error; });
  }
  return initialization;
}

function fromRow(row: types.Row): PlatformIncident {
  return {
    id: row.id, title: row.title, description: row.description,
    affectedServices: row.affected_services, status: row.status,
    createdAt: row.created_at.toISOString(), resolvedAt: row.resolved_at?.toISOString() ?? null,
    resolvedBy: row.resolved_by ?? null,
  };
}

export async function listIncidents(): Promise<PlatformIncident[]> {
  await initializeIncidentStore();
  const incidents: PlatformIncident[] = [];
  let pageState: string | undefined;
  do {
    const page = await client.execute(`SELECT * FROM ${table} WHERE platform = ?`, ["discordia"], { prepare: true, pageState });
    incidents.push(...page.rows.map(fromRow));
    pageState = page.pageState;
  } while (pageState);
  return incidents.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function saveIncident(incident: PlatformIncident): Promise<void> {
  await initializeIncidentStore();
  await client.execute(`INSERT INTO ${table} (platform, id, title, description, affected_services, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?) IF NOT EXISTS`,
    ["discordia", incident.id, incident.title, incident.description, incident.affectedServices, incident.status, new Date(incident.createdAt)], { prepare: true });
}

export async function deleteIncident(id: string): Promise<boolean> {
  await initializeIncidentStore();
  const result = await client.execute(`DELETE FROM ${table} WHERE platform = ? AND id = ? IF EXISTS`, ["discordia", id], { prepare: true });
  return result.wasApplied();
}

export async function resolveIncident(id: string, staffId: string): Promise<PlatformIncident | null> {
  await initializeIncidentStore();
  const result = await client.execute(`SELECT * FROM ${table} WHERE platform = ? AND id = ?`, ["discordia", id], { prepare: true });
  const row = result.first();
  if (!row || row.resolved_at) return null;
  const resolvedAt = new Date();
  const updated = await client.execute(`UPDATE ${table} SET resolved_at = ?, resolved_by = ?
    WHERE platform = ? AND id = ? IF resolved_at = null AND title = ?`,
    [resolvedAt, staffId, "discordia", id, row.title], { prepare: true });
  return updated.wasApplied() ? { ...fromRow(row), resolvedAt: resolvedAt.toISOString(), resolvedBy: staffId } : null;
}

export async function closeIncidentStore(): Promise<void> {
  await client.shutdown();
}
