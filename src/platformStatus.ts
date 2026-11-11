import { randomUUID } from "crypto";
import express, { Router } from "express";
import { requireStaff, AuthenticatedRequest } from "./middleware/authenticate";
import { listIncidents, saveIncident, deleteIncident, resolveIncident } from "./incidentStore";

export type PlatformStatus = "operational" | "degraded" | "maintenance";

export interface PlatformIncident {
  id: string;
  title: string;
  description: string;
  affectedServices: string[];
  status: Exclude<PlatformStatus, "operational">;
  createdAt: string;
  resolvedAt: string | null;
  resolvedBy: string | null;
}

export interface PlatformStatusResponse {
  status: PlatformStatus;
  incidents: PlatformIncident[];
}

function currentStatus(incidents: PlatformIncident[]): PlatformStatus {
  if (incidents.some((incident) => incident.status === "maintenance" && !incident.resolvedAt)) {
    return "maintenance";
  }
  return incidents.some((incident) => !incident.resolvedAt) ? "degraded" : "operational";
}

export async function getPlatformStatus(): Promise<PlatformStatusResponse> {
  const incidents = await listIncidents();
  return {
    status: currentStatus(incidents),
    incidents: incidents.filter((incident) => !incident.resolvedAt),
  };
}

export const platformStatusRouter = Router();
platformStatusRouter.use(express.json());

platformStatusRouter.get("/status", async (_req, res, next) => {
  try { res.json(await getPlatformStatus()); } catch (error) { next(error); }
});

platformStatusRouter.get("/incidents", requireStaff, async (_req, res, next) => {
  try { res.json(await listIncidents()); } catch (error) { next(error); }
});

platformStatusRouter.delete("/incidents/:id", requireStaff, async (req, res, next) => {
  try {
    if (!await deleteIncident(req.params.id)) return res.status(404).json({ detail: "Incidente no encontrado" });
    res.sendStatus(204);
  } catch (error) { next(error); }
});

platformStatusRouter.post("/incidents", requireStaff, async (req: AuthenticatedRequest, res, next) => {
  const { title, description, affectedServices, status } = req.body ?? {};
  if (
    typeof title !== "string" ||
    !title.trim() ||
    typeof description !== "string" ||
    !description.trim() ||
    !Array.isArray(affectedServices) ||
    affectedServices.length === 0 ||
    affectedServices.some((service: unknown) => typeof service !== "string" || !service.trim()) ||
    (status !== "degraded" && status !== "maintenance")
  ) {
    return res.status(400).json({ detail: "Título, descripción, servicios afectados y estado son obligatorios" });
  }

  const incident: PlatformIncident = {
    id: randomUUID(),
    title: title.trim(),
    description: description.trim(),
    affectedServices: affectedServices.map((service: string) => service.trim()),
    status,
    createdAt: new Date().toISOString(),
    resolvedAt: null,
    resolvedBy: null,
  };
  try {
    await saveIncident(incident);
    res.status(201).json(incident);
  } catch (error) { next(error); }
});

platformStatusRouter.post("/incidents/:id/resolve", requireStaff, async (req: AuthenticatedRequest, res, next) => {
  try {
    const incident = await resolveIncident(req.params.id, req.user!.id);
    if (!incident) return res.status(404).json({ detail: "Incidente activo no encontrado" });
    res.json(incident);
  } catch (error) { next(error); }
});

platformStatusRouter.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error("Almacenamiento de incidentes no disponible", error);
  res.status(503).json({ detail: "No se pudo acceder al almacenamiento de incidentes. Intentá nuevamente." });
});
