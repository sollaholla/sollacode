// @effect-diagnostics nodeBuiltinImport:off globalDate:off - a standalone node:sqlite CLI that must run with plain node on a host, not inside an Effect runtime.
/**
 * Measures what fills a Solla Code `state.sqlite`, without ever reading the
 * live file's pages under a running server for longer than a header query.
 *
 *   node scripts/measure-state-db.ts <path/to/state.sqlite> [--snapshot-dir <dir>] [--json]
 *        [--top <n>] [--keep-snapshot]
 *
 * 1. Reads the source's page counters (page size, page count, free pages,
 *    auto_vacuum) and the size of its `-wal` file through a read-only
 *    connection. A snapshot has no free pages and no WAL, so these come from
 *    the source.
 * 2. Writes a `VACUUM INTO` snapshot (consistent even while a server is
 *    writing) into `--snapshot-dir` (default: the system temp directory),
 *    after checking that volume has room for it.
 * 3. On the snapshot only: per-table and per-index sizes from `dbstat`, row
 *    counts, the largest row groups (events by type, activities by kind,
 *    threads by event bytes), event bytes per day, bytes per turn and per Vibe
 *    review round, and large payloads stored more than once.
 * 4. Removes the snapshot unless `--keep-snapshot` is given.
 *
 * Nothing here writes to the source. Run it with the repository's Node (24.13+),
 * which runs TypeScript directly and has node:sqlite with dbstat.
 * See docs/user/storage.md#measuring-what-fills-the-database.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

type Row = Record<string, unknown>;

export interface SourceFacts {
  readonly fileBytes: number;
  readonly walBytes: number;
  readonly pageSize: number;
  readonly pageCount: number;
  readonly freePageCount: number;
  readonly freeBytes: number;
  /** Pages holding data: about the size after compaction. */
  readonly liveBytes: number;
  readonly autoVacuum: "none" | "full" | "incremental";
  readonly journalMode: string;
}

export interface ObjectSize {
  readonly name: string;
  readonly type: "table" | "index";
  /** The table an index belongs to; the table itself for tables. */
  readonly table: string;
  readonly bytes: number;
  /** Bytes of row content, excluding page headers and unused space. */
  readonly payloadBytes: number;
  readonly rows: number | null;
}

export interface RowGroup {
  readonly table: string;
  readonly groupBy: string;
  readonly key: string;
  readonly rows: number;
  readonly bytes: number;
  readonly maxRowBytes: number;
}

export interface DuplicatePayloads {
  readonly table: string;
  readonly groupBy: string;
  readonly key: string;
  /** Rows whose payload is byte-for-byte the same as an earlier row's. */
  readonly duplicateRows: number;
  readonly duplicateBytes: number;
}

export interface GrowthPerUnit {
  readonly unit: "turn" | "vibe-review-round";
  readonly units: number;
  readonly table: string;
  readonly bytes: number;
  readonly bytesPerUnit: number;
}

export interface MeasurementReport {
  readonly measuredAt: string;
  readonly source: SourceFacts;
  readonly snapshotBytes: number;
  readonly objects: ReadonlyArray<ObjectSize>;
  readonly rowGroups: ReadonlyArray<RowGroup>;
  readonly eventBytesByDay: ReadonlyArray<{ day: string; rows: number; bytes: number }>;
  readonly growth: ReadonlyArray<GrowthPerUnit>;
  readonly duplicates: ReadonlyArray<DuplicatePayloads>;
}

export interface MeasureOptions {
  readonly dbPath: string;
  readonly snapshotDir?: string;
  readonly keepSnapshot?: boolean;
  readonly top?: number;
  /** Payloads at least this large are hashed to find copies. */
  readonly duplicateFloorBytes?: number;
  /** Replaces the free-disk reading; tests use it to prove the space check. */
  readonly freeDiskBytes?: (directory: string) => number | null;
}

const AUTO_VACUUM = ["none", "full", "incremental"] as const;
const SNAPSHOT_HEADROOM_BYTES = 512 * 1024 * 1024;

const num = (row: Row | undefined, key: string): number => {
  const value = row?.[key];
  return typeof value === "number" ? value : typeof value === "bigint" ? Number(value) : 0;
};
const str = (row: Row | undefined, key: string): string => {
  const value = row?.[key];
  return typeof value === "string"
    ? value
    : value === null || value === undefined
      ? ""
      : String(value);
};
const quoteIdentifier = (name: string) => `"${name.replaceAll('"', '""')}"`;
const quoteLiteral = (text: string) => `'${text.replaceAll("'", "''")}'`;

function fileSize(path: string): number {
  try {
    return NodeFS.statSync(path).size;
  } catch {
    return 0;
  }
}

function defaultFreeDiskBytes(directory: string): number | null {
  try {
    const stats = NodeFS.statfsSync(directory);
    return Number(stats.bavail) * Number(stats.bsize);
  } catch {
    return null;
  }
}

/** Header values from the source. Constant-time: reads page 1 and the -wal size only. */
export function readSourceFacts(dbPath: string): SourceFacts {
  const db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const pragma = (name: string) => num(db.prepare(`PRAGMA ${name}`).get() as Row, name);
    const pageSize = pragma("page_size");
    const pageCount = pragma("page_count");
    const freePageCount = pragma("freelist_count");
    return {
      fileBytes: fileSize(dbPath),
      walBytes: fileSize(`${dbPath}-wal`),
      pageSize,
      pageCount,
      freePageCount,
      freeBytes: freePageCount * pageSize,
      liveBytes: (pageCount - freePageCount) * pageSize,
      autoVacuum: AUTO_VACUUM[pragma("auto_vacuum")] ?? "none",
      journalMode: str(db.prepare("PRAGMA journal_mode").get() as Row, "journal_mode"),
    };
  } finally {
    db.close();
  }
}

function tableColumns(db: NodeSqlite.DatabaseSync, table: string): ReadonlySet<string> {
  const rows = db.prepare(`PRAGMA table_info(${quoteIdentifier(table)})`).all() as Row[];
  return new Set(rows.map((row) => str(row, "name")));
}

function hasColumns(
  db: NodeSqlite.DatabaseSync,
  table: string,
  columns: ReadonlyArray<string>,
): boolean {
  const present = tableColumns(db, table);
  return present.size > 0 && columns.every((column) => present.has(column));
}

function measureObjects(db: NodeSqlite.DatabaseSync): ObjectSize[] {
  const schema = db
    .prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE type IN ('table', 'index')")
    .all() as Row[];
  const owner = new Map(schema.map((row) => [str(row, "name"), row]));
  const sizes = db
    .prepare(
      "SELECT name, sum(pgsize) AS bytes, sum(payload) AS payload FROM dbstat('main', 1) GROUP BY name",
    )
    .all() as Row[];
  return sizes
    .map((row): ObjectSize => {
      const name = str(row, "name");
      const entry = owner.get(name);
      const type = str(entry, "type") === "index" ? "index" : "table";
      const sql = str(entry, "sql");
      const countable =
        type === "table" && entry !== undefined && !/^\s*CREATE\s+VIRTUAL\s+TABLE/i.test(sql);
      return {
        name,
        type,
        table: entry === undefined ? name : str(entry, "tbl_name"),
        bytes: num(row, "bytes"),
        payloadBytes: num(row, "payload"),
        rows: countable
          ? num(db.prepare(`SELECT count(*) AS n FROM ${quoteIdentifier(name)}`).get() as Row, "n")
          : null,
      };
    })
    .toSorted((left, right) => right.bytes - left.bytes);
}

/** `octet_length` needs SQLite 3.43; `length(CAST(x AS BLOB))` works everywhere. */
const byteLength = (column: string) => `length(CAST(${column} AS BLOB))`;

function groupRows(
  db: NodeSqlite.DatabaseSync,
  table: string,
  groupBy: string,
  keyExpression: string,
  sizeExpression: string,
  top: number,
  where = "1",
): RowGroup[] {
  const rows = db
    .prepare(
      `SELECT ${keyExpression} AS k, count(*) AS n, sum(${sizeExpression}) AS b, max(${sizeExpression}) AS m
       FROM ${quoteIdentifier(table)} WHERE ${where} GROUP BY 1 ORDER BY b DESC LIMIT ${top}`,
    )
    .all() as Row[];
  return rows.map((row) => ({
    table,
    groupBy,
    key: str(row, "k"),
    rows: num(row, "n"),
    bytes: num(row, "b"),
    maxRowBytes: num(row, "m"),
  }));
}

function measureRowGroups(db: NodeSqlite.DatabaseSync, top: number): RowGroup[] {
  const groups: RowGroup[] = [];
  if (hasColumns(db, "orchestration_events", ["event_type", "payload_json", "metadata_json"])) {
    const size = `${byteLength("payload_json")} + ${byteLength("metadata_json")}`;
    groups.push(...groupRows(db, "orchestration_events", "event_type", "event_type", size, top));
    if (hasColumns(db, "orchestration_events", ["stream_id", "aggregate_kind"])) {
      groups.push(
        ...groupRows(
          db,
          "orchestration_events",
          "thread",
          "stream_id",
          size,
          top,
          "aggregate_kind = 'thread'",
        ),
      );
    }
  }
  if (hasColumns(db, "projection_thread_activities", ["kind", "payload_json"])) {
    groups.push(
      ...groupRows(
        db,
        "projection_thread_activities",
        "kind",
        "kind",
        byteLength("payload_json"),
        top,
      ),
    );
  }
  if (hasColumns(db, "projection_thread_messages", ["role", "text"])) {
    groups.push(
      ...groupRows(db, "projection_thread_messages", "role", "role", byteLength("text"), top),
    );
  }
  return groups;
}

function measureEventBytesByDay(db: NodeSqlite.DatabaseSync, days: number) {
  if (!hasColumns(db, "orchestration_events", ["occurred_at", "payload_json"])) return [];
  const rows = db
    .prepare(
      `SELECT substr(occurred_at, 1, 10) AS day, count(*) AS n, sum(${byteLength("payload_json")}) AS b
       FROM orchestration_events GROUP BY 1 ORDER BY 1 DESC LIMIT ${days}`,
    )
    .all() as Row[];
  return rows.map((row) => ({ day: str(row, "day"), rows: num(row, "n"), bytes: num(row, "b") }));
}

/**
 * How much each history table grows per turn, and how much Vibe threads
 * (a builder chat `vibe-item:<item>:…` plus its reviewers' chats) grow per
 * review round. Event bytes per thread are attributed by stream id.
 */
function measureGrowth(
  db: NodeSqlite.DatabaseSync,
  objects: ReadonlyArray<ObjectSize>,
): GrowthPerUnit[] {
  const growth: GrowthPerUnit[] = [];
  const tableBytes = new Map<string, number>();
  for (const object of objects) {
    tableBytes.set(object.table, (tableBytes.get(object.table) ?? 0) + object.bytes);
  }
  if (hasColumns(db, "projection_turns", ["turn_id"])) {
    const turns = num(
      db
        .prepare("SELECT count(*) AS n FROM projection_turns WHERE turn_id IS NOT NULL")
        .get() as Row,
      "n",
    );
    if (turns > 0) {
      for (const table of [
        "orchestration_events",
        "projection_thread_activities",
        "projection_thread_messages",
        "orchestration_command_receipts",
        "activity_full_outputs",
      ]) {
        const bytes = tableBytes.get(table);
        if (bytes === undefined) continue;
        growth.push({
          unit: "turn",
          units: turns,
          table,
          bytes,
          bytesPerUnit: Math.round(bytes / turns),
        });
      }
    }
  }
  if (hasColumns(db, "vibe_reviews", ["item_id", "round", "reviewer_thread_id"])) {
    const rounds = num(
      db
        .prepare("SELECT count(*) AS n FROM (SELECT DISTINCT item_id, round FROM vibe_reviews)")
        .get() as Row,
      "n",
    );
    // Builder chats are `vibe-item:<item>:…`; reviewer chats are whatever
    // vibe_reviews names, minus any that are builder chats too.
    const builderRange = (column: string) =>
      `(${column} >= 'vibe-item:' AND ${column} < 'vibe-item;')`;
    const sources = [
      {
        table: "orchestration_events",
        thread: "stream_id",
        size: `${byteLength("payload_json")} + ${byteLength("metadata_json")}`,
        columns: ["stream_id", "aggregate_kind", "payload_json", "metadata_json"],
        where: "aggregate_kind = 'thread'",
      },
      {
        table: "projection_thread_activities",
        thread: "thread_id",
        size: byteLength("payload_json"),
        columns: ["thread_id", "payload_json"],
        where: "1",
      },
      {
        table: "projection_thread_messages",
        thread: "thread_id",
        size: byteLength("text"),
        columns: ["thread_id", "text"],
        where: "1",
      },
    ];
    for (const source of rounds > 0 ? sources : []) {
      if (!hasColumns(db, source.table, source.columns)) continue;
      const sum = (filter: string) =>
        num(
          db
            .prepare(
              `SELECT sum(${source.size}) AS b FROM ${quoteIdentifier(source.table)}
               WHERE ${source.where} AND ${filter}`,
            )
            .get() as Row,
          "b",
        );
      const builder = sum(builderRange(source.thread));
      const reviewer = sum(
        `${source.thread} IN (SELECT reviewer_thread_id FROM vibe_reviews) AND NOT ${builderRange(source.thread)}`,
      );
      for (const [role, bytes] of [
        ["builder", builder],
        ["reviewer", reviewer],
      ] as const) {
        growth.push({
          unit: "vibe-review-round",
          units: rounds,
          table: `${source.table} (Vibe ${role} chats)`,
          bytes,
          bytesPerUnit: Math.round(bytes / rounds),
        });
      }
    }
  }
  return growth;
}

/**
 * Large payloads stored more than once in the same table: the same tool
 * output or review prompt written again each round would show up here.
 * Streams rows (never loads a table) and keeps only one hash per payload.
 */
function measureDuplicates(
  db: NodeSqlite.DatabaseSync,
  floorBytes: number,
  top: number,
): DuplicatePayloads[] {
  const sources: Array<{ table: string; groupBy: string; key: string; payload: string }> = [];
  if (hasColumns(db, "orchestration_events", ["event_type", "payload_json"])) {
    sources.push({
      table: "orchestration_events",
      groupBy: "event_type",
      key: "event_type",
      payload: "payload_json",
    });
  }
  if (hasColumns(db, "projection_thread_activities", ["kind", "payload_json"])) {
    sources.push({
      table: "projection_thread_activities",
      groupBy: "kind",
      key: "kind",
      payload: "payload_json",
    });
  }
  if (hasColumns(db, "projection_thread_messages", ["role", "text"])) {
    sources.push({
      table: "projection_thread_messages",
      groupBy: "role",
      key: "role",
      payload: "text",
    });
  }
  if (hasColumns(db, "vibe_reviews", ["status", "evidence_json"])) {
    sources.push({
      table: "vibe_reviews",
      groupBy: "status",
      key: "status",
      payload: "evidence_json",
    });
  }
  const results: DuplicatePayloads[] = [];
  for (const source of sources) {
    const seen = new Set<string>();
    const byKey = new Map<string, { rows: number; bytes: number }>();
    const statement = db.prepare(
      `SELECT ${source.key} AS k, ${source.payload} AS p FROM ${quoteIdentifier(source.table)}
       WHERE ${byteLength(source.payload)} >= ${floorBytes}`,
    );
    for (const row of statement.iterate() as Iterable<Row>) {
      const payload = str(row, "p");
      const hash = NodeCrypto.createHash("sha256").update(payload).digest("base64");
      if (!seen.has(hash)) {
        seen.add(hash);
        continue;
      }
      const key = str(row, "k");
      const entry = byKey.get(key) ?? { rows: 0, bytes: 0 };
      entry.rows += 1;
      entry.bytes += Buffer.byteLength(payload);
      byKey.set(key, entry);
    }
    for (const [key, entry] of byKey) {
      results.push({
        table: source.table,
        groupBy: source.groupBy,
        key,
        duplicateRows: entry.rows,
        duplicateBytes: entry.bytes,
      });
    }
  }
  return results
    .toSorted((left, right) => right.duplicateBytes - left.duplicateBytes)
    .slice(0, top);
}

export class MeasurementError extends Error {}

export function measureStateDatabase(options: MeasureOptions): MeasurementReport {
  const dbPath = NodePath.resolve(options.dbPath);
  const stat = NodeFS.statSync(dbPath, { throwIfNoEntry: false });
  if (stat === undefined || !stat.isFile()) {
    throw new MeasurementError(`${dbPath} is not a database file.`);
  }
  const top = Math.max(1, options.top ?? 15);
  const source = readSourceFacts(dbPath);

  const snapshotDir = NodePath.resolve(options.snapshotDir ?? NodeOS.tmpdir());
  NodeFS.mkdirSync(snapshotDir, { recursive: true });
  const required = Math.ceil(source.liveBytes * 1.1) + SNAPSHOT_HEADROOM_BYTES;
  const available = (options.freeDiskBytes ?? defaultFreeDiskBytes)(snapshotDir);
  if (available !== null && available < required) {
    throw new MeasurementError(
      `The snapshot needs about ${formatBytes(required)} free in ${snapshotDir} and ${formatBytes(available)} is free. Pass --snapshot-dir on a volume with more room.`,
    );
  }
  const snapshotPath = NodePath.join(
    snapshotDir,
    `state-measure-${process.pid}-${Date.now()}.sqlite`,
  );
  if (NodePath.resolve(snapshotPath) === dbPath)
    throw new MeasurementError("Refusing to overwrite the source.");

  const removeSnapshot = () => {
    if (options.keepSnapshot) return;
    for (const suffix of ["", "-journal", "-wal", "-shm"]) {
      NodeFS.rmSync(`${snapshotPath}${suffix}`, { force: true });
    }
  };
  // A Ctrl-C during a long VACUUM INTO must not leave a multi-gigabyte copy behind.
  const onSignal = () => {
    removeSnapshot();
    process.exit(130);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    const reader = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      reader.exec("PRAGMA busy_timeout = 5000");
      reader.exec(`VACUUM INTO ${quoteLiteral(snapshotPath)}`);
    } finally {
      reader.close();
    }
    const snapshot = new NodeSqlite.DatabaseSync(snapshotPath, { readOnly: true });
    try {
      const objects = measureObjects(snapshot);
      return {
        measuredAt: new Date().toISOString(),
        source,
        snapshotBytes: fileSize(snapshotPath),
        objects,
        rowGroups: measureRowGroups(snapshot, top),
        eventBytesByDay: measureEventBytesByDay(snapshot, 14),
        growth: measureGrowth(snapshot, objects),
        duplicates: measureDuplicates(snapshot, options.duplicateFloorBytes ?? 16_384, top),
      };
    } finally {
      snapshot.close();
    }
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    removeSnapshot();
  }
}

export function formatBytes(bytes: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (Math.abs(value) >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}

export function formatReport(report: MeasurementReport, top = 15): string {
  const { source } = report;
  const pad = (text: string, width: number) => text.padEnd(width);
  const lines: string[] = [];
  const percent = (part: number, whole: number) =>
    whole > 0 ? `${Math.round((part / whole) * 100)}%` : "0%";
  lines.push(`Measured ${report.measuredAt}`);
  lines.push("");
  lines.push("Source file");
  lines.push(`  database file    ${formatBytes(source.fileBytes)}`);
  lines.push(`  write-ahead log  ${formatBytes(source.walBytes)}`);
  lines.push(
    `  free pages       ${formatBytes(source.freeBytes)} (${percent(source.freeBytes, source.pageCount * source.pageSize)} of the file, ${source.freePageCount} pages)`,
  );
  lines.push(`  live pages       ${formatBytes(source.liveBytes)}`);
  lines.push(`  auto_vacuum      ${source.autoVacuum}   journal_mode ${source.journalMode}`);
  lines.push(`  snapshot         ${formatBytes(report.snapshotBytes)}`);

  const tables = new Map<string, { table: number; indexes: number; rows: number | null }>();
  for (const object of report.objects) {
    const entry = tables.get(object.table) ?? { table: 0, indexes: 0, rows: null };
    if (object.type === "index") entry.indexes += object.bytes;
    else {
      entry.table += object.bytes;
      if (object.name === object.table) entry.rows = object.rows;
    }
    tables.set(object.table, entry);
  }
  lines.push("");
  lines.push("Largest tables (table bytes + index bytes, from dbstat on the snapshot)");
  for (const [name, entry] of [...tables]
    .toSorted(
      (left, right) => right[1].table + right[1].indexes - (left[1].table + left[1].indexes),
    )
    .slice(0, top)) {
    lines.push(
      `  ${pad(name, 44)} ${pad(formatBytes(entry.table), 10)} + ${pad(formatBytes(entry.indexes), 10)} ${entry.rows === null ? "" : `${entry.rows.toLocaleString()} rows`}`,
    );
  }
  lines.push("");
  lines.push("Largest indexes");
  for (const object of report.objects.filter((entry) => entry.type === "index").slice(0, top)) {
    lines.push(`  ${pad(object.name, 56)} ${formatBytes(object.bytes)}  (${object.table})`);
  }
  const groupNames = [
    ...new Set(report.rowGroups.map((group) => `${group.table} by ${group.groupBy}`)),
  ];
  for (const name of groupNames) {
    lines.push("");
    lines.push(`Largest row groups: ${name}`);
    for (const group of report.rowGroups.filter(
      (entry) => `${entry.table} by ${entry.groupBy}` === name,
    )) {
      lines.push(
        `  ${pad(group.key, 56)} ${pad(formatBytes(group.bytes), 10)} ${pad(`${group.rows.toLocaleString()} rows`, 16)} max ${formatBytes(group.maxRowBytes)}`,
      );
    }
  }
  if (report.eventBytesByDay.length > 0) {
    lines.push("");
    lines.push("Event payload bytes per day (newest first)");
    for (const day of report.eventBytesByDay) {
      lines.push(
        `  ${day.day}  ${pad(formatBytes(day.bytes), 10)} ${day.rows.toLocaleString()} events`,
      );
    }
  }
  if (report.growth.length > 0) {
    lines.push("");
    lines.push("Growth per turn and per Vibe review round");
    for (const entry of report.growth) {
      lines.push(
        `  ${pad(entry.table, 48)} ${pad(formatBytes(entry.bytesPerUnit), 10)} per ${entry.unit} (${entry.units.toLocaleString()} ${entry.unit}s, ${formatBytes(entry.bytes)})`,
      );
    }
  }
  lines.push("");
  lines.push("Large payloads stored more than once in the same table");
  if (report.duplicates.length === 0) lines.push("  none found");
  for (const entry of report.duplicates) {
    lines.push(
      `  ${pad(`${entry.table} ${entry.groupBy}=${entry.key}`, 64)} ${pad(formatBytes(entry.duplicateBytes), 10)} in ${entry.duplicateRows.toLocaleString()} repeated rows`,
    );
  }
  return lines.join("\n");
}

interface CliArguments extends MeasureOptions {
  readonly json: boolean;
}

export function parseArguments(argv: ReadonlyArray<string>): CliArguments {
  let dbPath: string | undefined;
  let snapshotDir: string | undefined;
  let top: number | undefined;
  let json = false;
  let keepSnapshot = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]!;
    if (argument === "--json") json = true;
    else if (argument === "--keep-snapshot") keepSnapshot = true;
    else if (argument === "--snapshot-dir") snapshotDir = argv[++index];
    else if (argument === "--top") top = Number(argv[++index]);
    else if (argument.startsWith("--")) throw new MeasurementError(`Unknown option ${argument}.`);
    else if (dbPath === undefined) dbPath = argument;
    else throw new MeasurementError("Give exactly one database path.");
  }
  if (dbPath === undefined) {
    throw new MeasurementError(
      "Usage: node scripts/measure-state-db.ts <state.sqlite> [--snapshot-dir <dir>] [--json] [--top <n>] [--keep-snapshot]",
    );
  }
  if (top !== undefined && (!Number.isInteger(top) || top < 1 || top > 1000)) {
    throw new MeasurementError("--top takes a whole number from 1 to 1000.");
  }
  return {
    dbPath,
    json,
    keepSnapshot,
    ...(snapshotDir === undefined ? {} : { snapshotDir }),
    ...(top === undefined ? {} : { top }),
  };
}

// `import.meta.main` exists from Node 24.2; compare paths on anything older
// rather than silently doing nothing.
const runAsScript =
  (import.meta as { main?: boolean }).main ??
  (process.argv[1] !== undefined &&
    NodePath.resolve(process.argv[1]) === NodePath.resolve(NodeURL.fileURLToPath(import.meta.url)));

if (runAsScript) {
  try {
    const options = parseArguments(process.argv.slice(2));
    const report = measureStateDatabase(options);
    process.stdout.write(
      options.json
        ? `${JSON.stringify(report, null, 2)}\n`
        : `${formatReport(report, options.top)}\n`,
    );
  } catch (cause) {
    process.stderr.write(`${cause instanceof Error ? cause.message : String(cause)}\n`);
    process.exit(1);
  }
}
