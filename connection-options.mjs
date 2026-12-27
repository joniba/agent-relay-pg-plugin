export function connectionOptions(env) {
  return {
    host: env.AGENT_RELAY_PG_HOST,
    user: env.AGENT_RELAY_PG_USER,
    database: env.AGENT_RELAY_PG_DB,
    port: env.AGENT_RELAY_PG_PORT ? Number(env.AGENT_RELAY_PG_PORT) : 5432,
    ssl: env.AGENT_RELAY_PG_SSL === "false" ? false : { rejectUnauthorized: true },
  };
}
