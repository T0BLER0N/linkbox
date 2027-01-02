import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export type WebhookLookupAddress = {
  address: string;
  family: number;
};

export type WebhookUrlPolicy = {
  allowHttp?: boolean;
  allowPrivate?: boolean;
  lookup?: (hostname: string) => Promise<WebhookLookupAddress[]>;
};

export class WebhookUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WebhookUrlError";
  }
}

const NON_PUBLIC_IPV4_RANGES: Array<[number, number]> = [
  [0x00000000, 0x00ffffff],
  [0x0a000000, 0x0affffff],
  [0x64400000, 0x647fffff],
  [0x7f000000, 0x7fffffff],
  [0xa9fe0000, 0xa9feffff],
  [0xac100000, 0xac1fffff],
  [0xc0000000, 0xc00000ff],
  [0xc0000200, 0xc00002ff],
  [0xc0a80000, 0xc0a8ffff],
  [0xc6120000, 0xc613ffff],
  [0xc6336400, 0xc63364ff],
  [0xcb007100, 0xcb0071ff],
  [0xe0000000, 0xefffffff],
  [0xf0000000, 0xffffffff],
];

function ipv4ToNumber(address: string): number | null {
  const parts = address.split(".");
  if (parts.length !== 4) {
    return null;
  }

  let result = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) {
      return null;
    }
    const value = Number(part);
    if (value < 0 || value > 255) {
      return null;
    }
    result = (result << 8) | value;
  }
  return result >>> 0;
}

function isNonPublicIpv4(address: string): boolean {
  const value = ipv4ToNumber(address);
  if (value === null) {
    return true;
  }
  return NON_PUBLIC_IPV4_RANGES.some(
    ([start, end]) => value >= start && value <= end,
  );
}

function isNonPublicIpv6(address: string): boolean {
  const value = address.toLowerCase();
  if (
    value === "::" ||
    value === "::1" ||
    value.startsWith("fc") ||
    value.startsWith("fd") ||
    value.startsWith("fe8") ||
    value.startsWith("fe9") ||
    value.startsWith("fea") ||
    value.startsWith("feb") ||
    value.startsWith("ff") ||
    value.startsWith("2001:db8:") ||
    value.startsWith("::ffff:")
  ) {
    return true;
  }
  return false;
}

export function isNonPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) {
    return isNonPublicIpv4(address);
  }
  if (family === 6) {
    return isNonPublicIpv6(address);
  }
  return true;
}

async function defaultLookup(hostname: string): Promise<WebhookLookupAddress[]> {
  return lookup(hostname, { all: true, verbatim: true });
}

export async function validateWebhookUrl(
  rawUrl: string,
  policy: WebhookUrlPolicy = {},
): Promise<URL> {
  if (rawUrl.length > 2048) {
    throw new WebhookUrlError("webhook URL is too long");
  }

  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new WebhookUrlError("invalid webhook URL");
  }

  if (
    url.protocol !== "https:" &&
    !(policy.allowHttp === true && url.protocol === "http:")
  ) {
    throw new WebhookUrlError("webhook URL must use https");
  }

  if (url.username !== "" || url.password !== "") {
    throw new WebhookUrlError("webhook URL must not contain credentials");
  }

  const hostname = url.hostname
    .replace(/^\[/, "")
    .replace(/\]$/, "")
    .replace(/\.$/, "")
    .toLowerCase();

  if (hostname === "") {
    throw new WebhookUrlError("webhook URL must contain a host");
  }

  if (policy.allowPrivate === true) {
    return url;
  }

  if (hostname === "localhost" || hostname.endsWith(".localhost")) {
    throw new WebhookUrlError("webhook URL host is not public");
  }

  const literalFamily = isIP(hostname);
  if (literalFamily !== 0) {
    if (isNonPublicAddress(hostname)) {
      throw new WebhookUrlError("webhook URL host is not public");
    }
    return url;
  }

  let addresses: WebhookLookupAddress[];
  try {
    addresses = await (policy.lookup ?? defaultLookup)(hostname);
  } catch {
    throw new WebhookUrlError("webhook URL host could not be resolved");
  }

  if (addresses.length === 0) {
    throw new WebhookUrlError("webhook URL host could not be resolved");
  }

  for (const address of addresses) {
    if (isNonPublicAddress(address.address)) {
      throw new WebhookUrlError("webhook URL host is not public");
    }
  }

  return url;
}
