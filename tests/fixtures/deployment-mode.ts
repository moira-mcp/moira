import { afterEach, beforeEach } from "@jest/globals";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Keep the first lazy config read independent of .env and persisted self-host secrets. */
export function isolateDeploymentMode(): void {
  const original = process.env;
  beforeEach(() => {
    const empty = join(tmpdir(), randomUUID());
    process.env = { ...original, ENV_FILE_FOLDER: empty, DB_PATH: join(empty, "moira.db") };
  });
  afterEach(() => {
    process.env = original;
  });
}
