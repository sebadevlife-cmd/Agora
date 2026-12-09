export class AppError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = "AppError";
  }
}

export const badRequest = (code: string, message: string, details?: Record<string, unknown>) =>
  new AppError(400, code, message, details);

export const unauthorized = (message = "Iniciá sesión para continuar.") =>
  new AppError(401, "unauthorized", message);

export const forbidden = (message = "No tenés permiso para hacer esto en la sala.") =>
  new AppError(403, "forbidden", message);

/**
 * Usá siempre notFound para recursos de otra organización o de salas donde el
 * principal no es miembro: no revelamos si el identificador existe.
 */
export const notFound = (message = "No encontramos lo que buscás.") =>
  new AppError(404, "not_found", message);

export const conflict = (code: string, message: string, details?: Record<string, unknown>) =>
  new AppError(409, code, message, details);
