import { readFile, writeFile } from "node:fs/promises";

export type Link = { id: number; url: string; title: string };

export class LinkStore {
  #file: string;
  #links: Link[] = [];

  constructor(file: string) {
    this.#file = file;
  }

  async load(): Promise<void> {
    try {
      const raw = await readFile(this.#file, "utf8");
      this.#links = JSON.parse(raw);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }

  #nextId(): number {
    const maxId = this.#links.reduce((max, link) => Math.max(max, link.id), 0);
    return maxId + 1;
  }

  async all(): Promise<Link[]> {
    return this.#links.map((link) => ({ ...link }));
  }

  async add(url: string, title = ""): Promise<Link> {
    const link = { id: this.#nextId(), url, title };
    this.#links.push(link);
    await writeFile(this.#file, JSON.stringify(this.#links, null, 2));
    return link;
  }

  async remove(id: number): Promise<boolean> {
    const index = this.#links.findIndex((link) => link.id === id);
    if (index === -1) return false;
    this.#links.splice(index, 1);
    await writeFile(this.#file, JSON.stringify(this.#links, null, 2));
    return true;
  }
}
