// oxlint-disable-next-line effecttsgo/node-builtin-import -- Check the owner before reading local queue data.
import * as NodeFSP from "node:fs/promises";
import { WorkloadSnapshot } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

const decode = Schema.decodeUnknownSync(Schema.fromJsonString(WorkloadSnapshot));

export function parseWorkload(text: string, now: number) {
  try {
    const data = decode(text);
    return data.updated <= now && now - data.updated < 20000 && data.jobs.length ? data : undefined;
  } catch {
    return undefined;
  }
}

export async function readWorkload(now: number) {
  if (!process.getuid) return undefined;
  const uid = process.getuid();
  const dir = "/tmp/workload-" + uid;
  try {
    const owner = await NodeFSP.lstat(dir);
    if (!owner.isDirectory() || owner.uid !== uid || owner.mode & 0o077) return undefined;
    const path = dir + "/queue.json";
    const file = await NodeFSP.lstat(path);
    if (!file.isFile() || file.size > 262144) return undefined;
    return parseWorkload(await NodeFSP.readFile(path, "utf8"), now);
  } catch {
    return undefined;
  }
}
