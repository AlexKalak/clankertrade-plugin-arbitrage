/**
 * Service-layer errors carrying an HTTP status. The controller's error handler
 * maps `statusCode`/`code` to the response; services stay transport-agnostic
 * (they throw these, they don't know about Fastify).
 */
export class AppError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
    readonly code: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

export class BadRequestError extends AppError {
  constructor(message = "bad request", details?: unknown) {
    super(message, 400, "bad_request", details);
  }
}

export class NotFoundError extends AppError {
  constructor(message = "not found") {
    super(message, 404, "not_found");
  }
}

export class ConflictError extends AppError {
  constructor(message = "conflict") {
    super(message, 409, "conflict");
  }
}
