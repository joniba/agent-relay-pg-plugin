const driverKeys = {
  PGOPTIONS: "options", PGAPPNAME: "application_name", PGCLIENT_ENCODING: "client_encoding",
  PGSSLNEGOTIATION: "sslnegotiation", PGREPLICATION: "replication",
};

export const driverEnvironmentKeys = Object.keys(driverKeys);

export function driverOptions(env) {
  return Object.fromEntries(Object.entries(driverKeys)
    .filter(([key]) => env[key] !== undefined)
    .map(([key, option]) => [option, env[key]]));
}

export function connectionOptions(env) {
  return {
    host: env.AGENT_RELAY_PG_HOST,
    user: env.AGENT_RELAY_PG_USER,
    database: env.AGENT_RELAY_PG_DB,
    port: env.AGENT_RELAY_PG_PORT ? Number(env.AGENT_RELAY_PG_PORT) : 5432,
    ssl: env.AGENT_RELAY_PG_SSL === "false" ? false : { rejectUnauthorized: true },
  };
}
