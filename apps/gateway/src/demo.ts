import { demoProviders } from "./demo-providers.js";
import { createGatewayServer } from "./gateway.js";

// Separate entry point so no environment file or model clients are needed.
const gateway = await createGatewayServer({
  host: "127.0.0.1",
  port: 8799,
  allowedOrigins: ["http://127.0.0.1:3399"],
  providers: demoProviders,
  ttsFormat: "wav",
  healthDetails: { demo: true }
});

console.log("Local demo at http://127.0.0.1:3399 — simulated providers, no model calls.");
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => void gateway.close());
}
