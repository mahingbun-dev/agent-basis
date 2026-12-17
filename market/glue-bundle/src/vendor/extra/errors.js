class ExtraConfigError extends Error {
  constructor(message) {
    super(`[extra] ${message}`);
    this.name = "ExtraConfigError";
  }
}
export {
  ExtraConfigError
};
