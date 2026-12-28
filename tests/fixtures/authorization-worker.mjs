import { createAzureEntraCredentials } from "../../credentials/azure/credentials.mjs";

if (process.send) {
  const dataDir = process.argv[2];
  const provider = createAzureEntraCredentials({
    dataDir,
    env: { AZURE_CONFIG_DIR: dataDir, AGENT_RELAY_AZURE_ACCOUNT: "fixture@example.invalid" },
    credential: {
      async getToken() {
        return new Promise(resolve => {
          process.once("message", action => {
            if (action === "exit") process.exit(0);
            resolve({ token: "fixture" });
          });
          process.send("acquired");
        });
      },
    },
  });
  await provider.get();
  await provider.close();
  process.disconnect();
}
