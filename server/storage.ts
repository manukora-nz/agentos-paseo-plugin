import { lstat, opendir, realpath, statfs } from "node:fs/promises";
import path from "node:path";

const gib = 1024 ** 3;
const lowSpace = 5 * gib;

export function storageText(bytes: number, free: number, complete: boolean) {
  const size = (n: number) => n >= gib ? `${(n / gib).toFixed(1)} GiB` : `${Math.ceil(n / 1024 ** 2)} MiB`;
  const warning = free < lowSpace ? " Low disk space (below 5 GiB)." : "";
  const available = free < lowSpace && size(free) === size(lowSpace) ? "<5 GiB" : size(free);
  return `AgentOS files: ${size(bytes)}${complete ? "" : " (partial scan)"}. Disk space available: ${available}.${warning}`;
}

export async function measureStorage(folder: string) {
  // Only inspect the installed workspace. The client cannot supply an arbitrary path.
  folder = await realpath(folder);
  const root = await lstat(folder);
  if (!root.isDirectory() || !(await lstat(path.join(folder, "AGENTS.md"))).isFile()) {
    throw new Error("AgentOS folder unavailable");
  }
  const volume = await statfs(folder);
  const directories = [{ path: folder, inode: root.ino }];
  async function stillHere(directory: { path: string; inode: number }) {
    const now = await lstat(directory.path);
    return now.isDirectory() && now.ino === directory.inode && now.dev === root.dev &&
      await realpath(directory.path) === directory.path;
  }
  const deadline = Date.now() + 10_000;
  let bytes = 0;
  let complete = true;
  while (directories.length) {
    if (Date.now() >= deadline) {
      complete = false;
      break;
    }
    const directory = directories.pop()!;
    try {
      if (!(await stillHere(directory))) {
        complete = false;
        continue;
      }
      let localBytes = 0;
      const children = [];
      for await (const entry of await opendir(directory.path)) {
        if (Date.now() >= deadline) {
          complete = false;
          break;
        }
        if (entry.isSymbolicLink()) continue;
        try {
          const child = path.join(directory.path, entry.name);
          const info = await lstat(child);
          if (info.dev !== root.dev) continue;
          if (info.isDirectory()) children.push({ path: child, inode: info.ino });
          else if (info.isFile()) localBytes += info.size;
        } catch {
          complete = false;
        }
      }
      if (await stillHere(directory)) {
        bytes += localBytes;
        for (const child of children) directories.push(child);
      } else {
        complete = false;
      }
    } catch {
      complete = false;
    }
  }
  return storageText(bytes, volume.bavail * volume.bsize, complete);
}
