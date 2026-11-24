import type pino from "pino";

import { PushService, type PushPayload } from "./push-service.js";
import { PushTokenStore } from "./token-store.js";

export type { PushPayload };

const PUSH_TOKEN_LEASE_MS = 48 * 60 * 60 * 1000;

export interface PushNotifications {
  renew(token: string): void;
  revoke(token: string): void;
  send(payload: PushPayload): Promise<void>;
}

export type PushNotificationSender = Pick<PushNotifications, "send">;

export function createPushNotifications(options: {
  logger: pino.Logger;
  filePath: string;
  /** false turns push off: tokens are neither read nor stored, and nothing is delivered. */
  enabled?: boolean;
  now?: () => number;
  deliver?: (tokens: string[], payload: PushPayload) => Promise<void>;
}): PushNotifications {
  if (options.enabled === false) {
    options.logger.info("Push notifications are turned off (daemon.push.enabled is false)");
    return {
      renew() {},
      revoke() {},
      async send() {},
    };
  }
  const now = options.now ?? Date.now;
  const store = new PushTokenStore(options.logger, options.filePath, now, PUSH_TOKEN_LEASE_MS);
  const service = new PushService(options.logger, (token) => store.revokeToken(token));
  const deliver =
    options.deliver ??
    ((tokens: string[], payload: PushPayload) => service.sendPush(tokens, payload));

  return {
    renew(token) {
      store.renewToken(token);
    },
    revoke(token) {
      store.revokeToken(token);
    },
    async send(payload) {
      const tokens = store.getActiveTokens();
      options.logger.info({ tokenCount: tokens.length }, "Sending push notification");
      if (tokens.length === 0) return;
      await deliver(tokens, payload);
    },
  };
}

/**
 * The daemon's push wiring. `enabled` defaults to true; when false, an injected
 * sender is bypassed as well, so nothing reaches Expo on any path.
 */
export function createDaemonPushNotifications(options: {
  logger: pino.Logger;
  filePath: string;
  enabled: boolean | undefined;
  sender: PushNotificationSender | undefined;
}): { notifications: PushNotifications; sender: PushNotificationSender } {
  const enabled = options.enabled !== false;
  const notifications = createPushNotifications({
    logger: options.logger,
    filePath: options.filePath,
    enabled,
  });
  return { notifications, sender: (enabled ? options.sender : undefined) ?? notifications };
}
