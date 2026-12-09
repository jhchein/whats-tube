export class AppError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function requireInput(condition, message) {
  if (!condition) throw new AppError(400, message);
}
