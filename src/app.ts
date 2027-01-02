import type { IncomingMessage, ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import { hashPassword, hashToken, newToken, verifyPassword } from "./auth.ts";
import type { HealthCheckLike } from "./health.ts";
import { FixedWindowRateLimiter } from "./rate-limit.ts";
import type {
  Link,
  PublicUser,
  UserRecord,
  Webhook,
  WebhookDelivery,
  WebhookSummary,
} from "./types.ts";
import {
  validateWebhookUrl,
  WebhookUrlError,
  type WebhookUrlPolicy,
} from "./webhook-url.ts";
import {
  WebhookDuplicateError,
  WebhookLimitError,
} from "./webhook-store.ts";

export type LinkStoreLike = {
  all(userId: number): Promise<Link[]>;
  add(userId: number, url: string, title?: string): Promise<Link>;
  remove(userId: number, id: number): Promise<boolean>;
};

export type UserStoreLike = {
  create(email: string, passwordHash: string): Promise<PublicUser>;
  findByEmail(email: string): Promise<UserRecord | null>;
};

export type SessionStoreLike = {
  create(tokenHash: string, userId: number, ttlDays: number): Promise<void>;
  findUserId(tokenHash: string): Promise<number | null>;
  remove(tokenHash: string): Promise<boolean>;
};

export type WebhookStoreLike = {
  create(userId: number, url: string, secret: string): Promise<Webhook>;
  list(userId: number): Promise<WebhookSummary[]>;
  remove(userId: number, id: number): Promise<boolean>;
  listDeliveries(
    userId: number,
    webhookId: number,
    limit?: number,
  ): Promise<WebhookDelivery[] | null>;
};

export type AppDeps = {
  links: LinkStoreLike;
  users: UserStoreLike;
  sessions: SessionStoreLike;
  health: HealthCheckLike;
  webhooks: WebhookStoreLike;
  webhookUrlPolicy?: WebhookUrlPolicy;
};

export const SESSION_TTL_DAYS = 1;

export const LOGIN_RATE_LIMIT = 10;
export const LOGIN_RATE_WINDOW_MS = 5 * 60 * 1000;
export const REGISTER_RATE_LIMIT = 5;
export const REGISTER_RATE_WINDOW_MS = 60 * 60 * 1000;
export const HEALTH_RATE_LIMIT = 60;
export const HEALTH_RATE_WINDOW_MS = 60 * 1000;
export const LINK_MUTATION_RATE_LIMIT = 60;
export const LINK_MUTATION_RATE_WINDOW_MS = 60 * 1000;
export const WEBHOOK_RATE_LIMIT = 60;
export const WEBHOOK_RATE_WINDOW_MS = 60 * 1000;

type JsonObject = Record<string, unknown>;

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  res.statusCode = statusCode;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(body));
}

function sendError(res: ServerResponse, statusCode: number, error: string): void {
  sendJson(res, statusCode, { error });
}

async function readJsonBody(
  req: IncomingMessage,
): Promise<{ ok: true; value: unknown } | { ok: false; message: string }> {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
  }

  try {
    return { ok: true, value: JSON.parse(body) };
  } catch {
    return { ok: false, message: "invalid JSON body" };
  }
}

function getBearerToken(req: IncomingMessage): string | null {
  const header = req.headers.authorization;
  if (typeof header !== "string") {
    return null;
  }

  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match ? match[1] : null;
}

function getClientIp(req: IncomingMessage): string {
  // The app is only reachable through Caddy (the Docker port is bound to
  // 127.0.0.1). Caddy overwrites X-Forwarded-For, but take the last entry so a
  // proxy that appends the client IP cannot be bypassed with a forged prefix.
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string") {
    const parts = forwarded
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    const last = parts[parts.length - 1];
    if (last) {
      return last;
    }
  }

  return req.socket.remoteAddress ?? "unknown";
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: string }).code === "23505"
  );
}

type AuthContext = {
  userId: number;
  tokenHash: string;
};

async function authenticate(
  req: IncomingMessage,
  sessions: SessionStoreLike,
): Promise<AuthContext | null> {
  const token = getBearerToken(req);
  if (!token) {
    return null;
  }

  const tokenHash = hashToken(token);
  const userId = await sessions.findUserId(tokenHash);
  if (userId === null) {
    return null;
  }

  return { userId, tokenHash };
}

export function createApp({
  links,
  users,
  sessions,
  health,
  webhooks,
  webhookUrlPolicy,
}: AppDeps) {
  const loginRateLimiter = new FixedWindowRateLimiter(
    LOGIN_RATE_LIMIT,
    LOGIN_RATE_WINDOW_MS,
  );
  const registerRateLimiter = new FixedWindowRateLimiter(
    REGISTER_RATE_LIMIT,
    REGISTER_RATE_WINDOW_MS,
  );
  const healthRateLimiter = new FixedWindowRateLimiter(
    HEALTH_RATE_LIMIT,
    HEALTH_RATE_WINDOW_MS,
  );
  const linkMutationRateLimiter = new FixedWindowRateLimiter(
    LINK_MUTATION_RATE_LIMIT,
    LINK_MUTATION_RATE_WINDOW_MS,
  );
  const webhookRateLimiter = new FixedWindowRateLimiter(
    WEBHOOK_RATE_LIMIT,
    WEBHOOK_RATE_WINDOW_MS,
  );

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      const url = req.url ?? "";

      if (req.method === "GET" && url === "/health") {
        const clientIp = getClientIp(req);
        const limit = healthRateLimiter.consume(clientIp);
        if (!limit.allowed) {
          res.setHeader("retry-after", String(limit.retryAfterSeconds));
          sendError(res, 429, "too many requests");
          return;
        }

        res.setHeader("cache-control", "no-store");
        if (await health.check()) {
          sendJson(res, 200, { status: "ok" });
        } else {
          sendJson(res, 503, {
            status: "error",
            error: "database unavailable",
          });
        }
        return;
      }

      if (req.method === "POST" && url === "/auth/register") {
        const clientIp = getClientIp(req);
        const limit = registerRateLimiter.consume(clientIp);
        if (!limit.allowed) {
          res.setHeader("retry-after", String(limit.retryAfterSeconds));
          sendError(res, 429, "too many requests");
          return;
        }

        const parsed = await readJsonBody(req);
        if (!parsed.ok) {
          sendError(res, 400, parsed.message);
          return;
        }
        if (!isJsonObject(parsed.value)) {
          sendError(res, 400, "request body must be a JSON object");
          return;
        }

        const { email, password } = parsed.value;
        if (typeof email !== "string" || email.trim() === "") {
          sendError(res, 400, "`email` must be a non-empty string");
          return;
        }
        if (typeof password !== "string" || password.length < 8) {
          sendError(
            res,
            400,
            "`password` must be a string with at least 8 characters",
          );
          return;
        }

        const normalizedEmail = email.trim().toLowerCase();
        const passwordHash = await hashPassword(password);

        try {
          const user = await users.create(normalizedEmail, passwordHash);
          sendJson(res, 201, user);
        } catch (error) {
          if (isUniqueViolation(error)) {
            sendError(res, 409, "email already registered");
            return;
          }
          throw error;
        }
        return;
      }

      if (req.method === "POST" && url === "/auth/login") {
        const clientIp = getClientIp(req);
        const limit = loginRateLimiter.consume(clientIp);
        if (!limit.allowed) {
          res.setHeader("retry-after", String(limit.retryAfterSeconds));
          sendError(res, 429, "too many requests");
          return;
        }

        const parsed = await readJsonBody(req);
        if (!parsed.ok) {
          sendError(res, 400, parsed.message);
          return;
        }
        if (!isJsonObject(parsed.value)) {
          sendError(res, 400, "request body must be a JSON object");
          return;
        }

        const { email, password } = parsed.value;
        if (typeof email !== "string" || email.trim() === "") {
          sendError(res, 400, "`email` must be a non-empty string");
          return;
        }
        if (typeof password !== "string") {
          sendError(res, 400, "`password` must be a string");
          return;
        }

        const normalizedEmail = email.trim().toLowerCase();
        const user = await users.findByEmail(normalizedEmail);
        if (!user) {
          sendError(res, 401, "invalid email or password");
          return;
        }

        const passwordOk = await verifyPassword(password, user.passwordHash);
        if (!passwordOk) {
          sendError(res, 401, "invalid email or password");
          return;
        }

        const token = newToken();
        await sessions.create(hashToken(token), user.id, SESSION_TTL_DAYS);
        loginRateLimiter.reset(clientIp);
        sendJson(res, 200, { token });
        return;
      }

      if (req.method === "POST" && url === "/auth/logout") {
        const auth = await authenticate(req, sessions);
        if (!auth) {
          sendError(res, 401, "unauthorized");
          return;
        }

        await sessions.remove(auth.tokenHash);
        res.statusCode = 204;
        res.end();
        return;
      }

      const isLinksUrl = url === "/links" || url.startsWith("/links/");
      if (isLinksUrl) {
        const isLinkMutation =
          (req.method === "POST" && url === "/links") ||
          (req.method === "DELETE" && /^\/links\/\d+$/.test(url));
        if (isLinkMutation) {
          const clientIp = getClientIp(req);
          const limit = linkMutationRateLimiter.consume(clientIp);
          if (!limit.allowed) {
            res.setHeader("retry-after", String(limit.retryAfterSeconds));
            sendError(res, 429, "too many requests");
            return;
          }
        }

        const auth = await authenticate(req, sessions);
        if (!auth) {
          sendError(res, 401, "unauthorized");
          return;
        }

        if (req.method === "GET" && url === "/links") {
          sendJson(res, 200, await links.all(auth.userId));
          return;
        }

        if (req.method === "POST" && url === "/links") {
          const parsed = await readJsonBody(req);
          if (!parsed.ok) {
            sendError(res, 400, parsed.message);
            return;
          }
          if (!isJsonObject(parsed.value)) {
            sendError(res, 400, "request body must be a JSON object");
            return;
          }

          const { url: linkUrl, title } = parsed.value;
          if (typeof linkUrl !== "string" || linkUrl.trim() === "") {
            sendError(res, 400, "`url` must be a non-empty string");
            return;
          }
          if (title !== undefined && typeof title !== "string") {
            sendError(res, 400, "`title` must be a string");
            return;
          }

          const link = await links.add(auth.userId, linkUrl, title);
          sendJson(res, 201, link);
          return;
        }

        if (req.method === "DELETE") {
          const match = /^\/links\/(\d+)$/.exec(url);
          if (match) {
            const removed = await links.remove(auth.userId, Number(match[1]));
            if (removed) {
              res.statusCode = 204;
              res.end();
            } else {
              sendError(res, 404, "link not found");
            }
            return;
          }
        }

        sendError(res, 404, "not found");
        return;
      }

      const isWebhooksUrl =
        url === "/webhooks" || url.startsWith("/webhooks/");
      if (isWebhooksUrl) {
        const clientIp = getClientIp(req);
        const limit = webhookRateLimiter.consume(clientIp);
        if (!limit.allowed) {
          res.setHeader("retry-after", String(limit.retryAfterSeconds));
          sendError(res, 429, "too many requests");
          return;
        }

        const auth = await authenticate(req, sessions);
        if (!auth) {
          sendError(res, 401, "unauthorized");
          return;
        }

        if (req.method === "POST" && url === "/webhooks") {
          const parsed = await readJsonBody(req);
          if (!parsed.ok) {
            sendError(res, 400, parsed.message);
            return;
          }
          if (!isJsonObject(parsed.value)) {
            sendError(res, 400, "request body must be a JSON object");
            return;
          }

          const rawUrl = parsed.value.url;
          if (typeof rawUrl !== "string" || rawUrl.trim() === "") {
            sendError(res, 400, "`url` must be a non-empty string");
            return;
          }

          let targetUrl: URL;
          try {
            targetUrl = await validateWebhookUrl(
              rawUrl,
              webhookUrlPolicy,
            );
          } catch (error) {
            if (error instanceof WebhookUrlError) {
              sendError(res, 400, error.message);
              return;
            }
            throw error;
          }

          const secret = randomBytes(32).toString("hex");
          try {
            const created = await webhooks.create(
              auth.userId,
              targetUrl.toString(),
              secret,
            );
            sendJson(res, 201, created);
          } catch (error) {
            if (error instanceof WebhookLimitError) {
              sendError(res, 409, "webhook limit reached");
              return;
            }
            if (error instanceof WebhookDuplicateError) {
              sendError(res, 409, "webhook already exists");
              return;
            }
            throw error;
          }
          return;
        }

        if (req.method === "GET" && url === "/webhooks") {
          sendJson(res, 200, await webhooks.list(auth.userId));
          return;
        }

        const deliveriesMatch = /^\/webhooks\/(\d+)\/deliveries$/.exec(
          url,
        );
        if (req.method === "GET" && deliveriesMatch) {
          const deliveries = await webhooks.listDeliveries(
            auth.userId,
            Number(deliveriesMatch[1]),
          );
          if (deliveries === null) {
            sendError(res, 404, "webhook not found");
            return;
          }
          sendJson(res, 200, deliveries);
          return;
        }

        const webhookMatch = /^\/webhooks\/(\d+)$/.exec(url);
        if (req.method === "DELETE" && webhookMatch) {
          const removed = await webhooks.remove(
            auth.userId,
            Number(webhookMatch[1]),
          );
          if (removed) {
            res.statusCode = 204;
            res.end();
          } else {
            sendError(res, 404, "webhook not found");
          }
          return;
        }

        sendError(res, 404, "not found");
        return;
      }

      sendError(res, 404, "not found");
    } catch (err) {
      console.error(err);
      if (!res.headersSent) {
        sendError(res, 500, "internal server error");
      } else {
        res.end();
      }
    }
  };
}
