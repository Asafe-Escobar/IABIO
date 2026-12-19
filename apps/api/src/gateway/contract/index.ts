/**
 * @iabio/gateway-contract — HTTP API and webhooks between the CRM and the
 * WhatsApp gateway (docs/gateway-split.md). Copied as-is into both repos:
 * change it only with a version bump. Copied from iabio-whatsapp 1a66fcb.
 */
export const CONTRACT_VERSION = '1.0.0';
export * from './schemas.js';
export * from './signature.js';
