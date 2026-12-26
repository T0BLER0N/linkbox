import type { IncomingMessage, ServerResponse } from "node:http";
import type { Link } from "./types.ts";

export type LinkStoreLike = {
  all(): Promise<Link[]>;
  add(url: string, title?: string): Promise<Link>;
  remove(id: number): Promise<boolean>;
};

export function createApp(store: LinkStoreLike) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      if (req.method === "GET" && req.url === "/links") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(await store.all()));
        return;
      }

      if (req.method === "POST" && req.url === "/links") {
        let body = "";
        for await (const chunk of req) body += chunk;

        let parsed: unknown;
        try {
          parsed = JSON.parse(body);
        } catch {
          res.statusCode = 400;
          res.end("invalid JSON body");
          return;
        }

        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          res.statusCode = 400;
          res.end("request body must be a JSON object");
          return;
        }

        const { url, title } = parsed as { url?: unknown; title?: unknown };
        if (typeof url !== "string" || url.trim() === "") {
          res.statusCode = 400;
          res.end("`url` must be a non-empty string");
          return;
        }

        if (title !== undefined && typeof title !== "string") {
          res.statusCode = 400;
          res.end("`title` must be a string");
          return;
        }

        const link = await store.add(url, title);
        res.statusCode = 201;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(link));
        return;
      }

      if (req.method === "DELETE") {
        const match = /^\/links\/(\d+)$/.exec(req.url ?? "");
        if (match) {
          const id = Number(match[1]);
          const removed = await store.remove(id);
          if (removed) {
            res.statusCode = 204;
            res.end();
          } else {
            res.statusCode = 404;
            res.end("link not found");
          }
          return;
        }
      }

      res.statusCode = 404;
      res.end("not found");
    } catch (err) {
      console.error(err);
      if (!res.headersSent) {
        res.statusCode = 500;
        res.end("internal server error");
      } else {
        res.end();
      }
    }
  };
}
