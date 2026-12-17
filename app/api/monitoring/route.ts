// Keep host routing ahead of the tunnel. The SDK forwards only envelopes
// addressed to the server's own Sentry project.
export { POST } from "@sentry/nextjs/tunnel";
