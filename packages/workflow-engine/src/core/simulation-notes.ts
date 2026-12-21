import type { Note } from "@mcp-moira/shared";
import type { NoteService, SaveNoteOptions } from "@mcp-moira/shared/services/note-service";
import { ReadNoteHandler } from "../handlers/read-note-handler.js";
import { UpsertNoteHandler } from "../handlers/upsert-note-handler.js";
import { WriteNoteHandler } from "../handlers/write-note-handler.js";
import type { GraphTemplateProcessor } from "../templates/graph-template-processor.js";

type NoteOperation = "read-note" | "write-note" | "upsert-note";

export interface NoteFixtures {
  entries?: Record<string, Omit<SaveNoteOptions, "key">>;
  fail?: NoteOperation;
}

/** One store per run. Initial notes are dated at zero, then each save advances the clock. */
export function simulationNotes(fixtures: NoteFixtures, templates: GraphTemplateProcessor) {
  const entries = new Map<string, Note>();
  let clock = 0;

  function put({ key, tags = [], value }: SaveNoteOptions) {
    const previous = entries.get(key);
    const note = {
      id: key,
      key,
      value,
      tags,
      size: Buffer.byteLength(value),
      version: (previous?.version ?? 0) + 1,
      createdAt: previous?.createdAt ?? clock,
      updatedAt: clock,
    };
    entries.set(key, note);
    return note;
  }

  for (const [key, entry] of Object.entries(fixtures.entries ?? {})) put({ ...entry, key });

  function lookup(key: string) {
    const note = entries.get(key);
    if (!note) throw new Error(`Missing note fixture for "${key}"`);
    return note;
  }

  function service(
    operation: NoteOperation,
  ): Pick<NoteService, "get" | "list" | "exists" | "save"> {
    function check() {
      if (fixtures.fail === operation) throw new Error(`Simulated ${operation} failure`);
    }

    return {
      async get(_userId, key) {
        check();
        return lookup(key);
      },
      async list(_userId, { tag, keySearch } = {}) {
        check();
        const notes = [...entries.values()]
          .filter(
            (n) => (!tag || n.tags.includes(tag)) && (!keySearch || n.key.includes(keySearch)),
          )
          .sort((a, b) => b.updatedAt - a.updatedAt)
          .map(({ value, version, ...note }) => ({
            ...note,
            currentVersion: version,
            preview: value.slice(0, 100),
          }));
        return { notes, total: notes.length, allTags: [...new Set(notes.flatMap((n) => n.tags))] };
      },
      async exists(_userId, key) {
        check();
        return entries.has(key);
      },
      async save(_userId, options) {
        check();
        clock++;
        const { id, version } = put(options);
        return { id, version };
      },
    };
  }

  return {
    value: (key: string) => lookup(key).value,
    handlers: [
      new ReadNoteHandler(service("read-note"), templates),
      new WriteNoteHandler(service("write-note"), templates),
      new UpsertNoteHandler(service("upsert-note"), templates),
    ],
  };
}
