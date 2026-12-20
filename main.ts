import { createServer } from "node:http";
import { LinkStore } from "./store.ts";
import { createApp } from "./app.ts";

const file = process.argv[2] ?? "links.json";
const port = Number(process.env.PORT ?? 3000);

const store = new LinkStore(file);
await store.load();

const app = createApp(store);
const server = createServer(app);

server.listen(port, () => console.log(`http://localhost:${port}`));
