export type Link = {
  id: number;
  url: string;
  title: string;
};

export type PublicUser = {
  id: number;
  email: string;
};

export type UserRecord = {
  id: number;
  email: string;
  passwordHash: string;
};

export type Webhook = {
  id: number;
  url: string;
  secret: string;
  createdAt: string;
};

export type WebhookSummary = {
  id: number;
  url: string;
  createdAt: string;
};

export type WebhookDeliveryStatus =
  | "pending"
  | "retrying"
  | "delivered"
  | "failed";

export type WebhookDelivery = {
  id: string;
  webhookId: number;
  eventId: string;
  eventType: string;
  payload: unknown;
  status: WebhookDeliveryStatus;
  attempts: number;
  nextAttemptAt: string;
  lastStatusCode: number | null;
  lastError: string | null;
  createdAt: string;
  deliveredAt: string | null;
};
