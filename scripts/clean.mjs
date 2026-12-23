import { rm } from "node:fs/promises";
import { resolve, sep } from "node:path";

const root = resolve(import.meta.dirname, "..");
const target = resolve(root, "dist");
if (target !== `${root}${sep}dist`) throw new Error("Refusing to clean outside the repository dist directory");
await rm(target, { recursive: true, force: true });
