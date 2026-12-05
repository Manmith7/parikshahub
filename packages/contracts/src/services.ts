/** Every service that owns data and talks through the broker. */
export const SERVICES = [
  'gateway',
  'application',
  'payment',
  'allocation',
  'admitcard',
  'scan',
  'evaluation',
  'results',
  'notification',
  'lookup',
] as const;

export type ServiceName = (typeof SERVICES)[number];

export function isServiceName(value: string): value is ServiceName {
  return (SERVICES as readonly string[]).includes(value);
}

/** Services backed by their own PostgreSQL database (lookup keeps its read models in Redis only). */
export const SERVICES_WITH_DATABASE = SERVICES.filter((s) => s !== 'lookup');
