/**
 * Environment → Config. Every value is checked here, once, at start; the service refuses
 * to start on anything it does not understand.
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface Config {
  token: string;
  port: number;
  container: string;
  dockerSocket: string;
  readOnly: boolean;
  maxDeletesPerHour: number;
  trashRetentionDays: number;
  backupKeep: number;
  dkimKeyBits: number;
  logLevel: LogLevel;
}

/** Every problem the environment has, all at once. */
export class ConfigError extends Error {
  readonly problems: string[];

  constructor(problems: string | string[]) {
    const list = typeof problems === 'string' ? [problems] : problems;
    super(list.join('; '));
    this.name = 'ConfigError';
    this.problems = list;
  }
}

const LOG_LEVELS: readonly LogLevel[] = ['debug', 'info', 'warn', 'error'];
/** Docker's own rule for container names. */
const CONTAINER_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const TCP_SOCKET = /^tcp:\/\/[a-zA-Z0-9.-]+:\d{1,5}$/;

function integer(env: NodeJS.ProcessEnv, problems: string[], name: string, fallback: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < min || value > max) {
    problems.push(`${name} must be a whole number between ${min} and ${max}`);
    return fallback;
  }
  return value;
}

/** Checks every variable and throws one ConfigError naming all problems. */
export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const problems: string[] = [];

  const token = env.WORKER_TOKEN ?? '';
  // The token's value never appears in a message, only its length rule.
  if (token.length < 32) problems.push('WORKER_TOKEN is required and must be at least 32 characters');
  else if (token.length > 1024 || !/^[\x21-\x7e]+$/.test(token)) problems.push('WORKER_TOKEN must be printable ASCII without spaces, at most 1024 characters');

  // Required since 0.2.0: the worker carries no name of any one installation.
  const container = env.MAILSERVER_CONTAINER ?? '';
  if (container === '') problems.push('MAILSERVER_CONTAINER is required: the name of the docker-mailserver container');
  else if (!CONTAINER_NAME.test(container)) problems.push('MAILSERVER_CONTAINER is not a valid container name');

  const dockerSocket = env.DOCKER_SOCKET || '/var/run/docker.sock';
  if (!(dockerSocket.startsWith('/') || TCP_SOCKET.test(dockerSocket))) problems.push('DOCKER_SOCKET must be an absolute socket path or tcp://host:port');

  const logLevel = (env.LOG_LEVEL || 'info') as LogLevel;
  if (!LOG_LEVELS.includes(logLevel)) problems.push(`LOG_LEVEL must be one of ${LOG_LEVELS.join(', ')}`);

  const dkimKeyBits = integer(env, problems, 'DKIM_KEY_BITS', 2048, 2048, 4096);
  if (dkimKeyBits % 1024 !== 0) problems.push('DKIM_KEY_BITS must be 2048, 3072 or 4096');

  const config: Config = {
    token,
    port: integer(env, problems, 'PORT', 8081, 1, 65535),
    container,
    dockerSocket,
    // Anything but the literal 'false' keeps the switch on.
    readOnly: env.WORKER_READ_ONLY !== 'false',
    maxDeletesPerHour: integer(env, problems, 'MAX_DELETES_PER_HOUR', 10, 0, 100000),
    trashRetentionDays: integer(env, problems, 'TRASH_RETENTION_DAYS', 14, 1, 3650),
    backupKeep: integer(env, problems, 'BACKUP_KEEP', 50, 1, 10000),
    dkimKeyBits,
    logLevel,
  };
  if (problems.length > 0) throw new ConfigError(problems);
  return config;
}
