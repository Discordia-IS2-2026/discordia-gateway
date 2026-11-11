import { randomUUID } from "crypto";
import express, { Router } from "express";
import { requireStaff, AuthenticatedRequest } from "./middleware/authenticate";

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

const incidents: PlatformIncident[] = [];

function currentStatus(): PlatformStatus {
  if (incidents.some((incident) => incident.status === "maintenance" && !incident.resolvedAt)) {
    return "maintenance";
  }
  return incidents.some((incident) => !incident.resolvedAt) ? "degraded" : "operational";
}

export function getPlatformStatus(): PlatformStatusResponse {
  return {
    status: currentStatus(),
    incidents: incidents.filter((incident) => !incident.resolvedAt),
  };
}

export function resetPlatformStatusForTests() {
  incidents.length = 0;
}

export const platformStatusRouter = Router();
platformStatusRouter.use(express.json());

platformStatusRouter.get("/status", (_req, res) => {
  res.json(getPlatformStatus());
});

platformStatusRouter.get("/incidents", requireStaff, (_req, res) => {
  res.json(incidents);
});

platformStatusRouter.delete("/incidents/:id", requireStaff, (req, res) => {
  const index = incidents.findIndex((incident) => incident.id === req.params.id);
  if (index === -1) return res.status(404).json({ detail: "Incidente no encontrado" });
  incidents.splice(index, 1);
  res.sendStatus(204);
});

platformStatusRouter.post("/incidents", requireStaff, (req: AuthenticatedRequest, res) => {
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
  incidents.unshift(incident);
  res.status(201).json(incident);
});

platformStatusRouter.post("/incidents/:id/resolve", requireStaff, (req: AuthenticatedRequest, res) => {
  const incident = incidents.find((candidate) => candidate.id === req.params.id && !candidate.resolvedAt);
  if (!incident) return res.status(404).json({ detail: "Incidente activo no encontrado" });

  incident.resolvedAt = new Date().toISOString();
  incident.resolvedBy = req.user!.id;
  res.json(incident);
});
