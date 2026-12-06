import "dotenv/config";

if (process.env["TOOLBRIDGE_GATEWAY"] === "true") {
  const { startGateway } = await import("./gateway/start.js");
  startGateway();
} else {
  await import("./legacy.js");
}
