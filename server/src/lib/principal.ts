import { z } from "zod";

export const principalTypes = ["human", "agent"] as const;
export type PrincipalType = (typeof principalTypes)[number];

/** Quien participa en una sala: una persona (app_user) o un agente (agent). */
export interface Principal {
  type: PrincipalType;
  id: string;
}

/**
 * Quién ejecuta una operación de servicio. Las rutas HTTP lo arman desde la sesión;
 * el runtime de agentes (fase 1) lo arma con principal.type = "agent".
 */
export interface Actor {
  orgId: string;
  principal: Principal;
}

export const principalSchema = z.object({
  type: z.enum(principalTypes),
  id: z.string().uuid()
});

export const samePrincipal = (a: Principal, b: Principal): boolean => a.type === b.type && a.id === b.id;
