/**
 * Where the running system is. Defaults work from the host against `docker compose up`;
 * inside the compose network (tests / runner containers) the service names are used.
 */
export const env = {
  gatewayUrl: process.env.GATEWAY_URL ?? 'http://localhost:8080',
  simGatewayUrl: process.env.SIM_GATEWAY_URL ?? 'http://localhost:8090',
  simSmsUrl: process.env.SIM_SMS_URL ?? 'http://localhost:8091',
  simWhatsappUrl: process.env.SIM_WHATSAPP_URL ?? 'http://localhost:8092',
  demoPassword: process.env.DEMO_PASSWORD ?? 'demo-pass-2026',
  checkerUrlTemplate:
    process.env.PH_CHECKER_URL_TEMPLATE ?? 'postgres://ph_checker:ph-dev-checker@localhost:55432/{db}',
  s3Endpoint: process.env.S3_ENDPOINT ?? 'http://localhost:8333',
  s3AccessKey: process.env.S3_ACCESS_KEY ?? 'ph-dev',
  s3SecretKey: process.env.S3_SECRET_KEY ?? 'ph-dev-secret',
};
