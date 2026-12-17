// mistvault/testing records calls with vi.fn; in the browser the plain functions are enough.
export const vi = { fn: <T>(work: T): T => work }
