import { buildHealthResponse, type DependencyCheck, type HealthResponse } from "@e-gaop/shared";

const SERVICE_VERSION = process.env.SERVICE_VERSION || "1.0.0";
const healthStartTime = new Date();

export function buildSecretStoreHealthResponse(checks: DependencyCheck[] = []): HealthResponse {
  return buildHealthResponse("secret-store", SERVICE_VERSION, healthStartTime, checks);
}
