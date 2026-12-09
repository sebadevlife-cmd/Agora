import type { FastifyInstance } from "fastify";
import type { RoomRole, RoomRow } from "./access.ts";
import type { Config } from "./config.ts";
import type { Db, Queryable } from "./db.ts";
import type { EventDispatcher } from "./dispatcher.ts";
import type { Actor } from "./principal.ts";

export interface ModuleContext {
  config: Config;
  db: Db;
  dispatcher: EventDispatcher;
  modules: readonly AgoraModule[];
}

export interface RoomSnapshotScope {
  actor: Actor;
  room: RoomRow;
  role: RoomRole;
}

/**
 * Contrato de un módulo. Cada carpeta src/modules/<nombre>/ exporta por defecto
 * un AgoraModule desde module.ts; el cargador los descubre solo, así que sumar un
 * módulo no toca archivos compartidos.
 */
export interface AgoraModule {
  name: string;
  /** Orden de registro (menor primero). Núcleo: 0–90. Módulos nuevos: 100+. */
  order?: number;
  /** Rutas bajo /api/v1. La sesión ya está resuelta (request.auth) salvo config.public. */
  routes?(api: FastifyInstance, ctx: ModuleContext): void | Promise<void>;
  /**
   * Aporte a la instantánea consistente de una sala (SSE "snapshot" y GET /snapshot).
   * Corre dentro de una transacción con el stream de la sala bloqueado. Devolvé claves
   * propias del módulo (p. ej. { soul: ... }).
   */
  roomSnapshot?(q: Queryable, scope: RoomSnapshotScope): Promise<Record<string, unknown>>;
}

export const defineModule = (module: AgoraModule): AgoraModule => module;
