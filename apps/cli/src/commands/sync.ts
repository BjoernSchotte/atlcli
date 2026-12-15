import { readdir, writeFile, unlink, readFile } from "node:fs/promises";
import { assertCliAuthSupported } from "./session-guard.js";
import { FSWatcher, watch, existsSync } from "node:fs";
import { join, basename, extname, dirname, resolve } from "node:path";
import {
  ERROR_CODES,
  OutputOptions,
  ensureDir,
  fail,
  getActiveProfile,
  getFlag,
  getLogger,
  hasFlag,
  loadConfig,
  output,
  readTextFile,
  writeTextFile,
} from "@atlcli/core";
import {
  ConfluenceClient,
  ConfluenceFolder,
  SyncScope,
  ConfluencePoller,
  PollChangeEvent,
  hashContent,
  markdownToStorage,
  normalizeMarkdown,
  storageToMarkdown,
  ConversionOptions,
  threeWayMerge,
  hasConflictMarkers,
  WebhookServer,
  WebhookPayload,
  isLoopbackHost,
  parseFrontmatter,
  addFrontmatter,
  AtlcliFrontmatter,
  // Config & State
  readConfig,
  getConfigScope,
  initAtlcliDirV2,
  readState,
  writeState,
  escapeCqlValue,
  updatePageState,
  readBaseContent,
  writeBaseContent,
  AtlcliState,
  PageState,
  SyncState as StateSyncState,
  // Hierarchy
  computeFilePath,
  hasPageMoved,
  moveFile,
  PageHierarchyInfo,
  // Scope
  parseScope,
  // Ignore
  getRelativePath,
  loadIgnorePatterns,
  shouldIgnore,
  // Attachments
  extractAttachmentRefs,
  getAttachmentsDirName,
  AttachmentInfo,
  // Link storage
  storePageLinks,
} from "@atlcli/confluence/internal";
import type { Ignore } from "@atlcli/confluence/internal";

/**
 * Conflict-resolution modes accepted by `--on-conflict`.
 *
 * This is the single source of truth: {@link handleSync} validates the flag
 * against it, so an unknown spelling is rejected instead of silently falling
 * back to `merge`.
 */
const ON_CONFLICT_MODES = ["merge", "local", "remote"] as const;
type OnConflictMode = (typeof ON_CONFLICT_MODES)[number];

/** Sync daemon options */
interface SyncOptions {
  dir: string;
  scope: SyncScope;
  pollIntervalMs: number;
  onConflict: OnConflictMode;
  dryRun: boolean;
  noWatch: boolean;
  noPoll: boolean;
  json: boolean;
  autoCreate: boolean;
  webhookPort?: number;
  webhookUrl?: string;
  /** Interface the webhook server binds. */
  webhookHost?: string;
  /** Shared secret every webhook event must prove. */
  webhookSecret?: string;
  labelFilter?: string;
}

/**
 * @internal
 * Where the webhook server listens and what it demands of a caller. Without a
 * secret every caller is trusted, so the server may only bind a loopback
 * address; a tunnel or reverse proxy on the same machine still reaches it.
 */
export function webhookSettings(
  flags: { host?: string; secret?: string },
  env: Record<string, string | undefined> = process.env,
  flagNames: { host: string; secret: string } = { host: "--webhook-host", secret: "--webhook-secret" }
): { host: string; secret?: string } | { error: string } {
  const secret = flags.secret || env.ATLCLI_WEBHOOK_SECRET || undefined;
  const host = flags.host ?? "127.0.0.1";
  if (!secret && !isLoopbackHost(host)) {
    return {
      error:
        `${flagNames.host} ${host} needs a webhook secret (ATLCLI_WEBHOOK_SECRET or ${flagNames.secret}). ` +
        "Without a secret the webhook server only binds a loopback address.",
    };
  }
  return { host, secret };
}

/**
 * @internal
 * Whether `pageId` lies inside the sync scope, asked of Confluence. A webhook
 * request only names a page; what it claims about that page (space, title) is
 * never used to decide what the daemon pulls.
 */
export async function pageInScope(
  client: Pick<ConfluenceClient, "getPageMetadata">,
  scope: SyncScope,
  pageId: string
): Promise<boolean> {
  if (scope.type === "page") return pageId === scope.pageId;
  const page = await client.getPageMetadata(pageId);
  if (scope.type === "space") return page.spaceKey === scope.spaceKey;
  return pageId === scope.ancestorId || (page.ancestors ?? []).some((a) => String(a.id) === scope.ancestorId);
}

/** Sync event for output */
interface SyncEvent {
  type: "pull" | "push" | "conflict" | "error" | "status";
  file?: string;
  pageId?: string;
  message: string;
  details?: Record<string, unknown>;
}

/**
 * Parse a flag that must be a positive integer.
 *
 * `Number(undefined ?? fallback)` used to be applied straight to the raw flag,
 * so `--poll-interval abc` produced `NaN` and `setInterval(…, NaN)` — which Node
 * clamps to 1 ms, hammering the tenant with thousands of requests per second
 * under a status line reading `poll: NaNms`.
 *
 * @returns the parsed value, or `null` when the flag is present but not a
 * positive integer within `[min, max]`.
 */
function parsePositiveIntFlag(
  raw: string | undefined,
  fallback: number,
  bounds: { min: number; max: number }
): number | null {
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value)) return null;
  if (value < bounds.min || value > bounds.max) return null;
  return value;
}

export async function handleSync(
  args: string[],
  flags: Record<string, string | boolean | string[]>,
  opts: OutputOptions
): Promise<void> {
  // Show help if requested
  if (hasFlag(flags, "help") || hasFlag(flags, "h")) {
    output(syncHelp(), opts);
    return;
  }

  // Parse scope from flags or config
  const parsedScope = parseScope(flags);
  let scope: SyncScope;
  let resolvedSpaceKey: string | undefined;

  // Get directory path first to check for config
  // Resolved once: `join("./docs", "a.md")` normalizes to "docs/a.md", which no
  // longer starts with "./docs/", so relative paths computed against the raw
  // argument came out as "docs/a.md" and state pointed at docs/docs/a.md.
  const dir = resolve(args[0] ?? getFlag(flags, "dir") ?? ".");

  if (parsedScope) {
    // Use scope from flags
    scope = parsedScope.scope;
    resolvedSpaceKey = parsedScope.spaceKey;
  } else {
    // Try to read scope from .atlcli config in target directory
    // Note: Check target dir only, not walking up, to avoid global ~/.atlcli/
    const atlcliConfigPath = join(dir, ".atlcli", "config.json");
    if (existsSync(atlcliConfigPath)) {
      try {
        const dirConfig = await readConfig(dir);
        const configScope = getConfigScope(dirConfig);
        resolvedSpaceKey = dirConfig.space;

        // Convert ConfigScope to SyncScope
        if (configScope.type === "page") {
          scope = { type: "page", pageId: configScope.pageId };
        } else if (configScope.type === "tree") {
          scope = { type: "tree", ancestorId: configScope.ancestorId };
        } else {
          scope = { type: "space", spaceKey: resolvedSpaceKey };
        }
      } catch {
        fail(opts, 1, ERROR_CODES.USAGE, "One of --page-id, --ancestor, or --space is required (no valid config found).");
        return;
      }
    } else {
      fail(opts, 1, ERROR_CODES.USAGE, "One of --page-id, --ancestor, or --space is required.");
      return;
    }
  }

  const webhookPortStr = getFlag(flags, "webhook-port");
  const labelFilter = getFlag(flags, "label");

  // Validate enum/numeric flags up front: an unrecognized value must be an
  // error, never a silent fallback to the default mode/interval.
  const onConflictRaw = getFlag(flags, "on-conflict");
  if (onConflictRaw !== undefined && !ON_CONFLICT_MODES.includes(onConflictRaw as OnConflictMode)) {
    fail(
      opts,
      1,
      ERROR_CODES.USAGE,
      `Unknown --on-conflict "${onConflictRaw}". Expected one of: ${ON_CONFLICT_MODES.join(", ")}.`
    );
    return;
  }

  // The floor is deliberately low (100 ms): the goal is to reject garbage and
  // zero, not to second-guess someone who knowingly wants fast polling. What it
  // rules out is the accidental 1 ms storm that `NaN` produced.
  const pollIntervalMs = parsePositiveIntFlag(getFlag(flags, "poll-interval"), 30000, {
    min: 100,
    max: 24 * 60 * 60 * 1000,
  });
  if (pollIntervalMs === null) {
    fail(
      opts,
      1,
      ERROR_CODES.USAGE,
      `Invalid --poll-interval "${getFlag(flags, "poll-interval")}". Expected whole milliseconds between 100 and 86400000.`
    );
    return;
  }

  const webhookPort = parsePositiveIntFlag(webhookPortStr, 0, { min: 1, max: 65535 });
  if (webhookPort === null) {
    fail(
      opts,
      1,
      ERROR_CODES.USAGE,
      `Invalid --webhook-port "${webhookPortStr}". Expected a port between 1 and 65535.`
    );
    return;
  }

  const webhook = webhookSettings({
    host: getFlag(flags, "webhook-host"),
    secret: getFlag(flags, "webhook-secret"),
  });
  if (webhookPortStr && "error" in webhook) {
    fail(opts, 1, ERROR_CODES.USAGE, webhook.error);
    return;
  }

  const syncOpts: SyncOptions = {
    dir,
    scope,
    pollIntervalMs,
    onConflict: (onConflictRaw as OnConflictMode | undefined) ?? "merge",
    dryRun: hasFlag(flags, "dry-run"),
    noWatch: hasFlag(flags, "no-watch"),
    noPoll: hasFlag(flags, "no-poll"),
    json: opts.json,
    autoCreate: hasFlag(flags, "auto-create"),
    webhookPort: webhookPortStr ? webhookPort : undefined,
    webhookUrl: getFlag(flags, "webhook-url"),
    ...("error" in webhook ? {} : { webhookHost: webhook.host, webhookSecret: webhook.secret }),
    labelFilter,
  };

  const config = await loadConfig();
  const profileName = getFlag(flags, "profile");
  const profile = getActiveProfile(config, profileName);
  if (!profile) {
    fail(opts, 1, ERROR_CODES.AUTH, "No active profile found. Run `atlcli auth login`.");
    return;
  }

  assertCliAuthSupported(profile, opts);
  const client = new ConfluenceClient(profile);
  // A dry run must not touch the filesystem at all — not even to create the
  // target directory. Everything downstream tolerates a missing directory
  // (`collectMarkdownFiles` yields nothing, `readState` yields empty state).
  if (!syncOpts.dryRun) {
    await ensureDir(syncOpts.dir);
  }

  // A directory's own `mermaidMacro` wins over the profile's.
  const dirMermaidMacro = existsSync(join(syncOpts.dir, ".atlcli", "config.json"))
    ? (await readConfig(syncOpts.dir).catch(() => undefined))?.mermaidMacro
    : undefined;

  // Create sync engine
  const engine = new SyncEngine(client, syncOpts, opts, profile.baseUrl, dirMermaidMacro ?? profile.mermaidMacro);

  // Initial sync
  await engine.initialSync();

  // Start daemon
  if (!syncOpts.dryRun) {
    await engine.start();
  }
}

/** @internal CQL for the pages of a space that carry `label`. */
export function labelScopeCql(label: string, spaceKey: string): string {
  return `label = "${escapeCqlValue(label)}" AND type = page AND space = "${escapeCqlValue(spaceKey)}"`;
}

/**
 * @internal
 * `writeState` rewrites every tracked page, so a write per pulled page makes
 * the initial sync quadratic. Between `begin()` and `end()` only every
 * `every`-th `save()` writes; `end()` writes what is left. `then` runs once
 * the state it depends on is on disk.
 */
export class StateWrites {
  private waiting: Array<() => Promise<unknown>> | undefined;
  private unsaved = 0;

  constructor(private readonly write: () => Promise<void>, private readonly every = 100) {}

  begin(): void {
    this.waiting = [];
  }

  async save(then?: () => Promise<unknown>): Promise<void> {
    if (!this.waiting) {
      await this.write();
      await then?.();
      return;
    }
    if (then) this.waiting.push(then);
    if (++this.unsaved >= this.every) await this.flush();
  }

  async end(): Promise<void> {
    if (this.unsaved > 0) await this.flush();
    this.waiting = undefined;
  }

  private async flush(): Promise<void> {
    const waiting = this.waiting ?? [];
    this.waiting = [];
    this.unsaved = 0;
    await this.write();
    for (const then of waiting) await then();
  }
}

/**
 * Main sync engine that coordinates file watching, polling, and merging.
 */
class SyncEngine {
  private client: ConfluenceClient;
  private opts: SyncOptions;
  private outputOpts: OutputOptions;
  private poller: ConfluencePoller | null = null;
  private webhookServer: WebhookServer | null = null;
  private watchers: FSWatcher[] = [];
  private pushQueue: Set<string> = new Set();
  private pushTimer: NodeJS.Timeout | null = null;
  private debounceMs = 500;
  private lockFilePath: string;
  private ignore: Ignore | null = null;
  // State management
  private state: AtlcliState | null = null;
  private atlcliDir: string = "";
  private spaceKey: string = "";
  private baseUrl: string;
  private homePageId: string | undefined; // Space home page ID for flattening hierarchy
  private stateWrites = new StateWrites(() => writeState(this.atlcliDir, this.state!));

  private readonly mermaidMacro?: ConversionOptions["mermaidMacro"];

  constructor(client: ConfluenceClient, opts: SyncOptions, outputOpts: OutputOptions, baseUrl: string, mermaidMacro?: ConversionOptions["mermaidMacro"]) {
    this.mermaidMacro = mermaidMacro;
    this.lockFilePath = join(opts.dir, ".atlcli", ".sync.lock");
    this.client = client;
    this.opts = opts;
    this.outputOpts = outputOpts;
    this.baseUrl = baseUrl;
  }

  /** Get conversion options for markdown/storage conversion */
  private get conversionOptions(): ConversionOptions {
    return {
      baseUrl: this.baseUrl,
      mermaidMacro: this.mermaidMacro,
      emitWarnings: true,
      onWarning: (msg) => console.warn(msg),
    };
  }

  /** Get file path for a page ID from state */
  private getFileByPageId(pageId: string): string | undefined {
    if (!this.state) return undefined;
    // Reverse lookup: find path that maps to this pageId in pathIndex
    for (const [path, id] of Object.entries(this.state.pathIndex)) {
      if (id === pageId) return path;
    }
    return undefined;
  }

  /** Emit a sync event to output */
  private emit(event: SyncEvent): void {
    // Log the sync event
    const logger = getLogger();
    logger.sync({
      eventType: event.type,
      file: event.file,
      pageId: event.pageId,
      title: event.message,
      details: event.details,
    });

    if (this.outputOpts.json) {
      process.stdout.write(JSON.stringify({ schemaVersion: "1", ...event }) + "\n");
    } else {
      const prefix = event.type === "error" ? "ERROR" : event.type.toUpperCase();
      output(`[${prefix}] ${event.message}`, this.outputOpts);
    }
  }

  /** Initial sync - pull all pages and establish baseline */
  async initialSync(): Promise<void> {
    this.emit({ type: "status", message: "Starting initial sync..." });

    // Load ignore patterns before the first scan, so ignored files are neither
    // auto-created nor part of a --dry-run plan.
    this.ignore = (await loadIgnorePatterns(this.opts.dir)).ignore;

    // Auto-initialize .atlcli/ if not present in target directory
    // Note: We check the target dir specifically, NOT walking up the tree,
    // to avoid finding the global ~/.atlcli/ config directory
    const atlcliPath = join(this.opts.dir, ".atlcli");
    if (existsSync(atlcliPath)) {
      this.atlcliDir = this.opts.dir;
    } else {
      // Need to determine space key for initialization
      if (this.opts.scope.type === "space") {
        this.spaceKey = this.opts.scope.spaceKey;
      } else {
        // Fetch from page
        const pageId = this.opts.scope.type === "page"
          ? this.opts.scope.pageId
          : this.opts.scope.ancestorId;
        const page = await this.client.getPage(pageId);
        this.spaceKey = page.spaceKey ?? "";
      }

      if (this.opts.dryRun) {
        // Report, don't create. `readState` below returns empty state for a
        // directory with no `.atlcli/`, which is exactly the right baseline for
        // "what would a first sync do?".
        this.emit({ type: "status", message: "Would initialize .atlcli/ directory" });
      } else {
        this.emit({ type: "status", message: "Initializing .atlcli/ directory..." });
        await initAtlcliDirV2(this.opts.dir, {
          scope: this.opts.scope,
          space: this.spaceKey,
          baseUrl: this.baseUrl,
        });
      }
      this.atlcliDir = this.opts.dir;
    }

    // Load state
    this.state = await readState(this.atlcliDir);
    if (!this.spaceKey) {
      try {
        const config = await readConfig(this.atlcliDir);
        this.spaceKey = config.space;
      } catch {
        // Config may not exist yet
      }
    }

    // Get all pages in scope, optionally filtered by label
    let pages: { id: string; title: string; version: number; spaceKey?: string }[];

    if (this.opts.labelFilter) {
      // Use label-filtered search
      if (this.opts.scope.type === "space") {
        // Every match: getPagesByLabel reads one page of results only.
        pages = (await this.client.searchPages(labelScopeCql(this.opts.labelFilter, this.opts.scope.spaceKey), 100))
          .map((page) => ({ ...page, version: page.version ?? 1 }));
      } else if (this.opts.scope.type === "tree") {
        // For tree scope with label, get all pages in tree then filter by label
        const allPages = await this.client.getAllPages({ scope: this.opts.scope });
        pages = [];
        for (const page of allPages) {
          const labels = await this.client.getLabels(page.id);
          if (labels.some((l) => l.name === this.opts.labelFilter)) {
            pages.push(page);
          }
        }
      } else {
        // Single page scope - check if page has the label
        const pageId = this.opts.scope.pageId;
        const labels = await this.client.getLabels(pageId);
        if (labels.some((l) => l.name === this.opts.labelFilter)) {
          pages = await this.client.getAllPages({ scope: this.opts.scope });
        } else {
          this.emit({
            type: "status",
            message: `Page does not have label "${this.opts.labelFilter}", skipping.`,
          });
          pages = [];
        }
      }
    } else {
      pages = await this.client.getAllPages({ scope: this.opts.scope });
    }

    this.emit({ type: "status", message: `Found ${pages.length} pages in scope` });

    // Detect space home page for flattening hierarchy
    // When syncing a space, find the root page (the one with no ancestors)
    if (this.opts.scope.type === "space" && pages.length > 0) {
      // Find the page that has no parent (space home page)
      for (const page of pages) {
        const fullPage = await this.client.getPage(page.id);
        if (!fullPage.parentId && (!fullPage.ancestors || fullPage.ancestors.length === 0)) {
          this.homePageId = page.id;
          this.emit({
            type: "status",
            message: `Using "${fullPage.title}" as space home page (children will be at root level)`,
          });
          break;
        }
      }
    }

    // Load existing local files and migrate legacy format
    const existingFiles = await this.collectMarkdownFiles(this.opts.dir);
    for (const filePath of existingFiles) {
      const relativePath = this.getRelativePath(filePath);

      // Check if already in state
      let pageId = this.state!.pathIndex[relativePath];

      if (!pageId) {
        // Try legacy .meta.json migration
        const legacyMetaPath = `${filePath}.meta.json`;
        if (existsSync(legacyMetaPath)) {
          try {
            const legacyMeta = JSON.parse(await readTextFile(legacyMetaPath));
            pageId = legacyMeta.id;
            if (pageId) {
              // Migrate to state.json
              updatePageState(this.state!, pageId, {
                path: relativePath,
                title: legacyMeta.title || basename(filePath, ".md"),
                spaceKey: legacyMeta.spaceKey || this.spaceKey,
                version: legacyMeta.version || 0,
                lastSyncedAt: legacyMeta.lastSyncedAt || new Date().toISOString(),
                localHash: legacyMeta.localHash || "",
                remoteHash: legacyMeta.remoteHash || "",
                baseHash: legacyMeta.baseHash || "",
                syncState: (legacyMeta.syncState as StateSyncState) || "synced",
                parentId: legacyMeta.parentId ?? null,
                ancestors: legacyMeta.ancestors || [],
              });
              // The state update above is in-memory only, and that is all a dry
              // run needs to report an accurate plan. Everything below moves or
              // destroys the user's files, so a dry run stops here: it must not
              // delete `<file>.meta.json` / `<file>.base` — the legacy format is
              // the ONLY copy of that metadata — nor seed `.atlcli/cache/`.
              if (this.opts.dryRun) {
                this.emit({ type: "status", message: `Would migrate: ${relativePath}` });
              } else {
                // Migrate .base file if exists
                const legacyBasePath = `${filePath}.base`;
                if (existsSync(legacyBasePath)) {
                  const baseContent = await readTextFile(legacyBasePath);
                  await writeBaseContent(this.atlcliDir, pageId, baseContent);
                  await unlink(legacyBasePath);
                }
                // Delete legacy meta
                await unlink(legacyMetaPath);
                this.emit({ type: "status", message: `Migrated: ${relativePath}` });
              }
            }
          } catch {
            // Migration failed, continue
          }
        }
      }

      // If still no pageId, check frontmatter
      if (!pageId) {
        try {
          const content = await readTextFile(filePath);
          const { frontmatter } = parseFrontmatter(content);
          if (frontmatter?.id) {
            pageId = frontmatter.id;
            // Add to state
            updatePageState(this.state!, pageId, {
              path: relativePath,
              title: frontmatter.title || basename(filePath, ".md"),
              spaceKey: this.spaceKey,
              version: 0, // Unknown version - will check remote
              lastSyncedAt: "",
              localHash: "",
              remoteHash: "",
              baseHash: "",
              syncState: "synced",
              parentId: null,
              ancestors: [],
            });
          } else if (this.opts.autoCreate) {
            // Auto-create page for untracked file during initial sync
            await this.autoCreatePage(filePath, content, frontmatter);
          }
        } catch {
          // File read error, skip
        }
      }
    }

    // Save migrated state. Under --dry-run the in-memory state alone drives the
    // per-page report below; persisting it would create `.atlcli/sync.db`.
    if (!this.opts.dryRun) {
      await this.stateWrites.save();
    }

    this.stateWrites.begin();
    try {
      await this.syncPagesAndFolders(pages);
    } finally {
      await this.stateWrites.end();
    }

    this.emit({ type: "status", message: "Initial sync complete" });
  }

  /** The bulk part of the initial sync: every page and folder in scope. */
  private async syncPagesAndFolders(pages: { id: string; version: number }[]): Promise<void> {
    // Sync each page
    for (const pageInfo of pages) {
      const pageState = this.state!.pages[pageInfo.id];

      if (pageState) {
        // Check for changes
        if (pageInfo.version > pageState.version) {
          // Remote has a newer version. Same path as polling: a locally edited
          // file is merged, never overwritten by the pull.
          await this.handleRemoteChange(pageInfo.id, pageState.path);
        }
      } else {
        // New page - create local file
        await this.pullPage(pageInfo.id);
      }
    }

    // Fetch and sync folders (for space and tree scopes)
    if (this.opts.scope.type !== "page") {
      let folders: ConfluenceFolder[] = [];

      if (this.opts.scope.type === "space") {
        // Get all folders in space using space key
        folders = await this.client.getSpaceFolders(this.opts.scope.spaceKey);
      } else if (this.opts.scope.type === "tree") {
        // Get folders in tree using recursive traversal
        folders = await this.client.getFoldersInTree(this.opts.scope.ancestorId);
      }

      if (folders.length > 0) {
        this.emit({ type: "status", message: `Found ${folders.length} folders in scope` });

        // Sort folders by depth (parent folders first)
        // Folders without parentId come first, then by presence of parentId
        const sortedFolders = folders.sort((a, b) => {
          if (!a.parentId && b.parentId) return -1;
          if (a.parentId && !b.parentId) return 1;
          return 0;
        });

        // Sync each folder
        for (const folder of sortedFolders) {
          const folderState = this.state!.pages[folder.id];

          if (folderState) {
            // Check for changes using version if available
            try {
              const version = await this.client.getFolderVersion(folder.id);
              if (version > folderState.version) {
                const existingFile = folderState.path;
                await this.pullFolder(folder.id, existingFile);
              }
            } catch {
              // Version check failed, skip
            }
          } else {
            // New folder - pull it
            await this.pullFolder(folder.id);
          }
        }
      }
    }
  }

  /** Get relative path from absolute path */
  private getRelativePath(filePath: string): string {
    return getRelativePath(this.opts.dir, filePath);
  }

  /** Start the sync daemon */
  async start(): Promise<void> {
    // Create lockfile to signal sync daemon is running
    // This is used by plugin-git to skip auto-push when sync is active
    await this.createLockFile();

    const webhookEnabled = !!this.opts.webhookPort;
    this.emit({
      type: "status",
      message: `Sync daemon started (poll: ${this.opts.noPoll ? "disabled" : this.opts.pollIntervalMs + "ms"}, watch: ${this.opts.noWatch ? "disabled" : "enabled"}, webhook: ${webhookEnabled ? "port " + this.opts.webhookPort : "disabled"})`,
    });

    // Start webhook server if configured
    if (this.opts.webhookPort) {
      // No payload filters: the scope is checked against Confluence in
      // handleWebhookEvent, not against what the request says about the page.
      this.webhookServer = new WebhookServer({
        port: this.opts.webhookPort,
        hostname: this.opts.webhookHost,
        secret: this.opts.webhookSecret,
      });
      this.webhookServer.on((payload) => this.handleWebhookEvent(payload));
      this.webhookServer.start();
      this.emit({
        type: "status",
        message: `Webhook server listening on ${this.webhookServer.getUrl()}`,
      });
      if (!this.opts.webhookSecret) {
        this.emit({
          type: "status",
          message:
            "Warning: no webhook secret is set. The webhook server accepts unauthenticated events from this machine only (loopback). Set ATLCLI_WEBHOOK_SECRET to authenticate callers.",
        });
      }

      // Register webhook with Confluence if URL provided
      if (this.opts.webhookUrl) {
        try {
          const registration = await this.client.registerWebhook({
            name: "atlcli-sync",
            url: this.opts.webhookUrl,
            events: ["page_created", "page_updated", "page_removed", "page_trashed"],
            secret: this.opts.webhookSecret,
          });
          this.emit({
            type: "status",
            message: `Webhook registered with Confluence: ${registration.id}`,
          });
        } catch (err) {
          this.emit({
            type: "error",
            message: `Failed to register webhook: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
      }
    }

    // Start poller
    if (!this.opts.noPoll) {
      this.poller = new ConfluencePoller({
        client: this.client,
        scope: this.opts.scope,
        intervalMs: this.opts.pollIntervalMs,
        onError: (err) =>
          this.emit({
            type: "error",
            message: `Poll failed: ${err instanceof Error ? err.message : String(err)}`,
          }),
      });

      this.poller.on(async (event: PollChangeEvent) => {
        const file = this.getFileByPageId(event.pageId);

        if (event.contentType === "folder") {
          // Handle folder events
          if (event.type === "changed" || event.type === "created") {
            await this.pullFolder(event.pageId, file);
          } else if (event.type === "deleted" && file) {
            await this.handleFolderDeletion(event.pageId, file);
          }
        } else {
          // Handle page events
          if (event.type === "changed" || event.type === "created") {
            await this.handleRemoteChange(event.pageId, file);
          } else if (event.type === "deleted" && file) {
            this.emit({
              type: "status",
              message: `Remote page deleted: ${event.title}`,
              details: { pageId: event.pageId, file },
            });
          }
        }
      });

      // Baseline at the versions the initial sync pulled, not at whatever the
      // remote holds now: an edit landing in between must still be reported.
      await this.poller.initialize(
        new Map(Object.entries(this.state?.pages ?? {}).map(([id, page]) => [id, page.version]))
      );
      this.poller.start();
    }

    // Start file watcher with hash-based change detection
    if (!this.opts.noWatch) {
      this.watchers = await this.createWatchers(this.opts.dir, async (filePath) => {
        // Handle attachment file changes
        if (filePath.includes(".attachments/")) {
          // Extract the page file path from the attachment path
          // e.g., ./docs/page.attachments/img.png -> ./docs/page.md
          const match = filePath.match(/(.+)\.attachments\//);
          if (match) {
            const pageFilePath = match[1] + ".md";
            if (existsSync(pageFilePath)) {
              this.schedulePush(pageFilePath);
            }
          }
          return;
        }

        // Handle markdown files
        if (extname(filePath).toLowerCase() !== ".md") return;
        if (filePath.endsWith(".base")) return;

        // Skip ignored files
        if (this.ignore) {
          const relativePath = this.getRelativePath(filePath);
          if (shouldIgnore(this.ignore, relativePath)) return;
        }

        // Hash-based detection: only push if content actually changed
        const hasChanged = await this.hasContentChanged(filePath);
        if (!hasChanged) return;

        this.schedulePush(filePath);
      });
    }

    // Handle shutdown
    process.on("SIGINT", () => this.stop());
    process.on("SIGTERM", () => this.stop());
  }

  /** Stop the sync daemon */
  stop(): void {
    this.emit({ type: "status", message: "Stopping sync daemon..." });

    // Remove lockfile
    this.removeLockFile();

    if (this.webhookServer) {
      this.webhookServer.stop();
    }

    if (this.poller) {
      this.poller.stop();
    }

    for (const watcher of this.watchers) {
      watcher.close();
    }

    if (this.pushTimer) {
      clearTimeout(this.pushTimer);
    }

    process.exit(0);
  }

  /** Create lockfile to signal sync daemon is running */
  private async createLockFile(): Promise<void> {
    try {
      const lockData = JSON.stringify({
        pid: process.pid,
        startedAt: new Date().toISOString(),
      });
      await writeFile(this.lockFilePath, lockData);
    } catch {
      // Ignore errors - lockfile is optional
    }
  }

  /** Remove lockfile on shutdown */
  private removeLockFile(): void {
    try {
      // Use sync version to ensure it runs during process exit
      const { unlinkSync } = require("node:fs");
      unlinkSync(this.lockFilePath);
    } catch {
      // Ignore errors - file may not exist
    }
  }

  /**
   * Act on one webhook event. The request is untrusted input even when it is
   * authenticated: only the page id is taken from it, and a page the daemon
   * does not track yet is pulled only after Confluence confirms it is in scope.
   */
  private async handleWebhookEvent(payload: WebhookPayload): Promise<void> {
    const rawId: unknown = payload.page?.id;
    const pageId = typeof rawId === "number" ? String(rawId) : rawId;
    if (typeof pageId !== "string" || !/^\d+$/.test(pageId)) return;
    // Only known event types are echoed or acted on; the string is the caller's.
    const { eventType } = payload;
    if (!["page_created", "page_updated", "page_removed", "page_trashed"].includes(eventType)) return;

    this.emit({
      type: "status",
      message: `Webhook received: ${eventType} for page ${pageId}`,
      details: { pageId, event: eventType },
    });

    const file = this.getFileByPageId(pageId);

    if (eventType === "page_removed" || eventType === "page_trashed") {
      if (file) {
        this.emit({ type: "status", message: `Remote page deleted: ${file}`, details: { pageId, file } });
      }
      return;
    }

    if (!this.state?.pages[pageId]) {
      let inScope: boolean;
      try {
        inScope = await pageInScope(this.client, this.opts.scope, pageId);
      } catch (err) {
        this.emit({
          type: "error",
          pageId,
          message: `Webhook ignored: page ${pageId} could not be checked against the sync scope: ${err instanceof Error ? err.message : String(err)}`,
        });
        return;
      }
      if (!inScope) {
        this.emit({
          type: "status",
          message: `Webhook ignored: page ${pageId} is outside the sync scope`,
          details: { pageId, event: eventType },
        });
        return;
      }
    }
    await this.handleRemoteChange(pageId, file);
  }

  /** Handle a remote change detected by polling */
  private async handleRemoteChange(pageId: string, existingFile?: string): Promise<void> {
    const pageState = this.state?.pages[pageId];

    // Convert relative path to absolute
    const absoluteFile = existingFile ? join(this.opts.dir, existingFile) : undefined;

    if (absoluteFile && pageState) {
      const localContent = await readTextFile(absoluteFile);
      const { content: markdownContent } = parseFrontmatter(localContent);
      const currentHash = hashContent(normalizeMarkdown(markdownContent));

      // Check if local has been modified since last sync
      if (currentHash !== pageState.localHash) {
        // Both changed - need merge
        await this.mergeChanges(pageId, absoluteFile, markdownContent, pageState);
      } else {
        // Only remote changed - pull
        await this.pullPage(pageId, absoluteFile);
      }
    } else if (absoluteFile) {
      await this.pullPage(pageId, absoluteFile);
    } else {
      // New page
      await this.pullPage(pageId);
    }
  }

  /** The conversion options for one page, with its mentioned users' names. */
  private async pageConversionOptions(storage: string): Promise<ConversionOptions> {
    return { ...this.conversionOptions, mentionNames: await this.client.mentionNames([storage]) };
  }

  /** Pull a page from Confluence using nested hierarchy paths */
  private async pullPage(pageId: string, existingFile?: string): Promise<void> {
    try {
      const page = await this.client.getPage(pageId);
      const markdown = storageToMarkdown(page.storage, await this.pageConversionOptions(page.storage));

      // Get page ancestors for hierarchy-based path
      const ancestors = page.ancestors || [];
      const ancestorIds = ancestors.map((a) => a.id);

      // Build ancestor title map for path computation
      const ancestorTitles = new Map<string, string>();
      for (const ancestor of ancestors) {
        ancestorTitles.set(ancestor.id, ancestor.title);
      }

      // Compute nested path based on hierarchy
      const pageInfo: PageHierarchyInfo = {
        id: page.id,
        title: page.title,
        parentId: page.parentId ?? null,
        ancestors: ancestorIds,
      };

      // Two guards stand between `--on-conflict remote` and a duplicated file,
      // one at the cause and one at the symptom. They are deliberately
      // redundant — either alone fixes today's bug, so the regression test can
      // only kill both together. Do not delete "the one that isn't needed":
      // the pair is what makes a wrong path impossible rather than merely
      // unreached. Guard 1, here: a page never collides with *itself*. Leaving
      // its own registered path in the collision set makes `computeFilePath`
      // append a "-2" suffix on every re-pull, which also mis-targets the
      // `moveFile` call below when a page really has moved.
      const existingPaths = new Set<string>(Object.keys(this.state?.pathIndex || {}));
      const ownRegisteredPath = this.state?.pages[pageId]?.path;
      if (ownRegisteredPath) existingPaths.delete(ownRegisteredPath);

      const computed = computeFilePath(pageInfo, ancestorTitles, {
        existingPaths,
        rootAncestorId: this.homePageId,
        // A page's own stored path is not a collision.
        pathOwners: this.state?.pathIndex,
      });
      let filePath = join(this.opts.dir, computed.relativePath);

      // Check if page has moved (existing file but different path)
      if (existingFile && existingFile !== filePath) {
        // Page moved in Confluence - check if ancestors changed
        const existingState = this.state?.pages[pageId];
        const moved = existingState?.ancestors
          ? hasPageMoved(existingState.ancestors, ancestorIds)
          : false;

        if (moved) {
          if (!this.opts.dryRun) {
            // Get relative paths for moveFile (it expects relative paths)
            const oldRelPath = this.getRelativePath(existingFile);

            // Move the local file to match new hierarchy
            await moveFile(this.opts.dir, oldRelPath, computed.relativePath);

            this.emit({
              type: "status",
              message: `Moved: ${existingFile} → ${filePath}`,
              file: filePath,
              pageId: page.id,
            });
          } else {
            this.emit({
              type: "status",
              message: `Would move: ${existingFile} → ${filePath}`,
              file: filePath,
              pageId: page.id,
            });
          }
        } else {
          // Guard 2 (see `existingPaths` above): the page did not move, so the
          // caller's file is the target. `--on-conflict remote` reaches this
          // branch with the conflicted file and must overwrite it in place —
          // it used to fall through and write `<slug>-2.md`, leaving the
          // "remote wins" mode as the one that preserved the local version.
          filePath = existingFile;
        }
      } else if (existingFile) {
        // Use existing file path if no move detected
        filePath = existingFile;
      }

      if (this.opts.dryRun) {
        this.emit({
          type: "pull",
          message: `Would pull: ${page.title}`,
          file: filePath,
          pageId: page.id,
        });
        return;
      }

      // Ensure directory exists for nested path
      const dir = dirname(filePath);
      await ensureDir(dir);

      // Add frontmatter with page ID and title
      const frontmatter: AtlcliFrontmatter = {
        id: page.id,
        title: page.title,
      };
      const contentWithFrontmatter = addFrontmatter(markdown, frontmatter);
      await writeTextFile(filePath, contentWithFrontmatter);

      // Compute hash for state
      const contentHash = hashContent(normalizeMarkdown(markdown));
      const relativePath = this.getRelativePath(filePath);

      // Update state
      updatePageState(this.state!, pageId, {
        path: relativePath,
        title: page.title,
        spaceKey: page.spaceKey ?? this.spaceKey,
        version: page.version ?? 1,
        lastSyncedAt: new Date().toISOString(),
        localHash: contentHash,
        remoteHash: contentHash,
        baseHash: contentHash,
        syncState: "synced",
        parentId: page.parentId ?? null,
        ancestors: ancestorIds,
      });

      // Write base content for 3-way merge
      await writeBaseContent(this.atlcliDir, pageId, markdown);

      // Save state, then extract and store the links of the pulled page:
      // a link row needs its source page row.
      await this.stateWrites.save(() => storePageLinks(this.atlcliDir, pageId, page.storage));

      this.emit({
        type: "pull",
        message: `Pulled: ${page.title}`,
        file: filePath,
        pageId: page.id,
      });
    } catch (err) {
      this.emit({
        type: "error",
        message: `Failed to pull page ${pageId}: ${err instanceof Error ? err.message : String(err)}`,
        pageId,
      });
    }
  }

  /** Pull a folder from Confluence (creates folder-name/index.md) */
  private async pullFolder(folderId: string, existingFile?: string): Promise<void> {
    try {
      const folder = await this.client.getFolder(folderId);

      // Build path for folder: parent-folders/folder-name/index.md
      // Get parent chain for hierarchy path
      const ancestorTitles = new Map<string, string>();
      let parentId = folder.parentId;
      const ancestorIds: string[] = [];

      // Walk up parent chain to build hierarchy
      while (parentId) {
        try {
          const parentFolder = await this.client.getFolder(parentId);
          ancestorIds.unshift(parentId);
          ancestorTitles.set(parentId, parentFolder.title);
          parentId = parentFolder.parentId;
        } catch {
          break; // Parent might be a page, not a folder
        }
      }

      // Compute file path using folder title
      const folderInfo: PageHierarchyInfo = {
        id: folder.id,
        title: folder.title,
        parentId: folder.parentId ?? null,
        ancestors: ancestorIds,
        contentType: "folder",
      };

      // As in `pullPage`: a folder must not collide with its own tracked path,
      // or every re-pull lands in `<slug>-2/index.md`.
      const existingPaths = new Set<string>(Object.keys(this.state?.pathIndex || {}));
      const ownRegisteredPath = this.state?.pages[folderId]?.path;
      if (ownRegisteredPath) existingPaths.delete(ownRegisteredPath);

      const computed = computeFilePath(folderInfo, ancestorTitles, {
        existingPaths,
        rootAncestorId: this.homePageId,
        // A folder's own stored path is not a collision.
        pathOwners: this.state?.pathIndex,
      });

      let filePath = join(this.opts.dir, computed.relativePath);

      // Handle folder move if path changed
      if (existingFile && existingFile !== computed.relativePath) {
        const existingState = this.state?.pages[folderId];
        const moved = existingState?.ancestors
          ? hasPageMoved(existingState.ancestors, ancestorIds)
          : false;

        if (moved) {
          if (!this.opts.dryRun) {
            await moveFile(this.opts.dir, existingFile, computed.relativePath);
            this.emit({
              type: "status",
              message: `Moved folder: ${existingFile} → ${computed.relativePath}`,
              file: filePath,
              pageId: folder.id,
            });
          }
        } else {
          // Not a hierarchy move — keep writing the folder index we track.
          filePath = join(this.opts.dir, existingFile);
        }
      } else if (existingFile) {
        filePath = join(this.opts.dir, existingFile);
      }

      if (this.opts.dryRun) {
        this.emit({
          type: "pull",
          message: `Would pull folder: ${folder.title}`,
          file: filePath,
          pageId: folder.id,
        });
        return;
      }

      // Ensure directory exists
      const dir = dirname(filePath);
      await ensureDir(dir);

      // Write folder index.md with frontmatter only (no content)
      const frontmatter: AtlcliFrontmatter = {
        id: folder.id,
        title: folder.title,
        type: "folder",
      };
      await writeTextFile(filePath, addFrontmatter("", frontmatter));

      // Get folder version using v1 API
      let version = 1;
      try {
        version = await this.client.getFolderVersion(folderId);
      } catch {
        // Version API might fail, default to 1
      }

      const relativePath = computed.relativePath;
      const contentHash = hashContent("");

      // Update state
      updatePageState(this.state!, folderId, {
        path: relativePath,
        title: folder.title,
        spaceKey: folder.spaceId,
        version,
        lastSyncedAt: new Date().toISOString(),
        localHash: contentHash,
        remoteHash: contentHash,
        baseHash: contentHash,
        syncState: "synced",
        parentId: folder.parentId ?? null,
        ancestors: ancestorIds,
        contentType: "folder",
      });

      // Save state
      await this.stateWrites.save();

      this.emit({
        type: "pull",
        message: `Pulled folder: ${folder.title}`,
        file: filePath,
        pageId: folder.id,
      });
    } catch (err) {
      this.emit({
        type: "error",
        message: `Failed to pull folder ${folderId}: ${err instanceof Error ? err.message : String(err)}`,
        pageId: folderId,
      });
    }
  }

  /** Handle folder deletion from Confluence */
  private async handleFolderDeletion(folderId: string, localFile: string): Promise<void> {
    const absolutePath = join(this.opts.dir, localFile);

    try {
      // Check if folder has local children (pages or subfolders)
      const folderDir = dirname(absolutePath);
      const entries = await readdir(folderDir);
      const hasChildren = entries.filter((f) => f !== "index.md").length > 0;

      if (hasChildren) {
        this.emit({
          type: "status",
          message: `Warning: Remote folder deleted but has local children. Manual cleanup needed: ${folderDir}`,
          pageId: folderId,
        });
        return;
      }

      if (this.opts.dryRun) {
        this.emit({
          type: "status",
          message: `Would delete folder: ${localFile}`,
          pageId: folderId,
        });
        return;
      }

      // Safe to delete - folder is empty
      await unlink(absolutePath); // Delete index.md
      try {
        const { rmdirSync } = await import("node:fs");
        rmdirSync(folderDir); // Delete empty directory
      } catch {
        // Directory might not be empty or other error
      }

      // Remove from state
      delete this.state!.pages[folderId];
      delete this.state!.pathIndex[localFile];
      await this.stateWrites.save();

      this.emit({
        type: "status",
        message: `Deleted folder: ${localFile}`,
        pageId: folderId,
      });
    } catch (err) {
      this.emit({
        type: "error",
        message: `Failed to delete folder ${localFile}: ${err instanceof Error ? err.message : String(err)}`,
        pageId: folderId,
      });
    }
  }

  /** Check if file content has changed from last synced state (hash-based) */
  private async hasContentChanged(filePath: string): Promise<boolean> {
    try {
      const content = await readTextFile(filePath);
      const { content: markdownContent } = parseFrontmatter(content);
      const currentHash = hashContent(normalizeMarkdown(markdownContent));

      // Check against stored localHash in state
      const relativePath = this.getRelativePath(filePath);
      const pageId = this.state?.pathIndex[relativePath];
      if (!pageId) {
        // No state = new file or untracked, treat as changed
        return true;
      }

      const pageState = this.state?.pages[pageId];
      if (!pageState) {
        return true;
      }

      // Only changed if hash differs
      return currentHash !== pageState.localHash;
    } catch {
      // File read error, skip
      return false;
    }
  }

  /** Schedule a push (debounced) */
  private schedulePush(filePath: string): void {
    this.pushQueue.add(filePath);
    if (this.pushTimer) return;

    this.pushTimer = setTimeout(async () => {
      const files = Array.from(this.pushQueue);
      this.pushQueue.clear();
      this.pushTimer = null;

      for (const file of files) {
        await this.pushFile(file);
      }
    }, this.debounceMs);
  }

  /**
   * Push a local file to Confluence.
   *
   * @param options.force - Skip the "remote moved ahead → merge" detour and
   *   overwrite the remote with the local content. Set only by
   *   {@link mergeChanges} for `--on-conflict local`, whose whole contract is
   *   "local wins". Without it the two methods call each other forever:
   *   `mergeChanges` → `pushFile` → (remote is still ahead) → `mergeChanges` →
   *   … which produced tens of thousands of GETs, zero PUTs and no output.
   */
  private async pushFile(filePath: string, options: { force?: boolean } = {}): Promise<void> {
    try {
      const localContent = await readTextFile(filePath);

      // Parse frontmatter to get page ID and clean content
      const { frontmatter, content: markdownContent } = parseFrontmatter(localContent);
      const relativePath = this.getRelativePath(filePath);

      // Check if this is a folder index.md file
      if (frontmatter?.type === "folder") {
        await this.pushFolder(filePath, frontmatter);
        return;
      }

      // Get page ID from state or frontmatter
      let pageId = this.state?.pathIndex[relativePath];
      let pageState = pageId ? this.state?.pages[pageId] : undefined;

      // If no state, try frontmatter
      if (!pageId && frontmatter?.id) {
        pageId = frontmatter.id;
      }

      // Check for conflict markers
      if (hasConflictMarkers(markdownContent)) {
        this.emit({
          type: "conflict",
          message: `File has unresolved conflicts: ${filePath}`,
          file: filePath,
        });
        return;
      }

      // Convert markdown (without frontmatter) to storage format
      const storage = markdownToStorage(markdownContent, this.conversionOptions);

      if (pageId) {
        // Update existing page
        const current = await this.client.getPage(pageId);
        const stateVersion = pageState?.version ?? 0;

        // Check if remote changed since last sync
        if (!options.force && stateVersion && current.version && current.version > stateVersion) {
          // Remote changed - need merge
          await this.mergeChanges(pageId, filePath, markdownContent, pageState!);
          return;
        }

        if (this.opts.dryRun) {
          this.emit({
            type: "push",
            message: `Would push: ${filePath}`,
            file: filePath,
            pageId,
          });
          return;
        }

        // Upload attachments before updating page
        const attachmentRefs = extractAttachmentRefs(markdownContent);
        if (attachmentRefs.length > 0) {
          const pageFilename = basename(filePath);
          const pageDir = dirname(filePath);
          const attachmentsDir = join(pageDir, getAttachmentsDirName(pageFilename));

          if (existsSync(attachmentsDir)) {
            let existingAttachments: AttachmentInfo[] = [];
            try {
              existingAttachments = await this.client.listAttachments(pageId);
            } catch {
              // Page might not have any attachments yet
            }
            const existingByName = new Map(existingAttachments.map((a) => [a.filename, a]));

            for (const filename of attachmentRefs) {
              const localPath = join(attachmentsDir, filename);
              if (!existsSync(localPath)) continue;

              try {
                const data = await readFile(localPath);
                const existing = existingByName.get(filename);

                if (existing) {
                  await this.client.updateAttachment({
                    attachmentId: existing.id,
                    pageId,
                    filename,
                    data,
                  });
                } else {
                  await this.client.uploadAttachment({
                    pageId,
                    filename,
                    data,
                  });
                }
              } catch (err) {
                this.emit({
                  type: "error",
                  message: `Failed to upload attachment ${filename}`,
                  file: filePath,
                  pageId,
                });
              }
            }
          }
        }

        const version = (current.version ?? 1) + 1;
        const title = pageState?.title ?? frontmatter?.title ?? current.title;
        const page = await this.client.updatePage({
          id: pageId,
          title,
          storage,
          version,
        });

        // Compute hash for state
        const contentHash = hashContent(normalizeMarkdown(markdownContent));

        // Update state
        updatePageState(this.state!, pageId, {
          path: relativePath,
          title: page.title,
          spaceKey: page.spaceKey ?? pageState?.spaceKey ?? this.spaceKey,
          version: page.version ?? version,
          lastSyncedAt: new Date().toISOString(),
          localHash: contentHash,
          remoteHash: contentHash,
          baseHash: contentHash,
          syncState: "synced",
          parentId: pageState?.parentId ?? null,
          ancestors: pageState?.ancestors ?? [],
        });

        // Write base content
        await writeBaseContent(this.atlcliDir, pageId, markdownContent);

        // Save state
        await this.stateWrites.save();

        this.emit({
          type: "push",
          message: `Pushed: ${page.title}`,
          file: filePath,
          pageId: page.id,
        });
      } else if (this.opts.autoCreate) {
        // Auto-create new page for untracked file
        const title = frontmatter?.title || basename(filePath, ".md").replace(/-/g, " ");

        // Get space key from scope or stored spaceKey
        let spaceKey = this.spaceKey;
        if (!spaceKey) {
          if (this.opts.scope.type === "space") {
            spaceKey = this.opts.scope.spaceKey;
          } else if (this.opts.scope.type === "tree") {
            const ancestor = await this.client.getPage(this.opts.scope.ancestorId);
            spaceKey = ancestor.spaceKey ?? "";
          } else {
            const refPage = await this.client.getPage(this.opts.scope.pageId);
            spaceKey = refPage.spaceKey ?? "";
          }
        }

        if (this.opts.dryRun) {
          this.emit({
            type: "push",
            message: `Would create: ${title} in space ${spaceKey}`,
            file: filePath,
          });
          return;
        }

        // Create the page
        const parentId = this.opts.scope.type === "tree" ? this.opts.scope.ancestorId : undefined;
        const page = await this.client.createPage({
          spaceKey,
          title,
          storage,
          parentId,
        });

        // Add frontmatter to local file
        const newFrontmatter: AtlcliFrontmatter = { id: page.id, title: page.title };
        const contentWithFrontmatter = addFrontmatter(markdownContent, newFrontmatter);
        await writeTextFile(filePath, contentWithFrontmatter);

        // Compute hash for state
        const contentHash = hashContent(normalizeMarkdown(markdownContent));

        // Update state
        updatePageState(this.state!, page.id, {
          path: relativePath,
          title: page.title,
          spaceKey: page.spaceKey ?? spaceKey,
          version: page.version ?? 1,
          lastSyncedAt: new Date().toISOString(),
          localHash: contentHash,
          remoteHash: contentHash,
          baseHash: contentHash,
          syncState: "synced",
          parentId: parentId ?? null,
          ancestors: [],
        });

        // Write base content
        await writeBaseContent(this.atlcliDir, page.id, markdownContent);

        // Save state
        await this.stateWrites.save();

        this.emit({
          type: "push",
          message: `Created: ${page.title} (ID: ${page.id})`,
          file: filePath,
          pageId: page.id,
        });
      } else {
        // Skip files without state (not tracked)
        this.emit({
          type: "status",
          message: `Skipping untracked file: ${filePath}`,
          file: filePath,
        });
      }
    } catch (err) {
      this.emit({
        type: "error",
        message: `Failed to push ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
        file: filePath,
      });
    }
  }

  /** Push a local folder to Confluence (create if new) */
  private async pushFolder(filePath: string, frontmatter: AtlcliFrontmatter): Promise<void> {
    const relativePath = this.getRelativePath(filePath);
    const folderId = frontmatter.id;

    if (folderId) {
      // Existing folder - check for rename (not supported by API)
      const existingState = this.state?.pages[folderId];
      if (existingState && frontmatter.title !== existingState.title) {
        this.emit({
          type: "status",
          message: `Warning: Folder rename not supported by Confluence API. Rename in Confluence UI.`,
          file: filePath,
          pageId: folderId,
        });
      }
      // Folder content unchanged (folders have no content) - skip
      return;
    }

    // New folder - create in Confluence
    try {
      // Get space info
      let spaceId: string;
      if (this.opts.scope.type === "space") {
        const spaceInfo = await this.client.getSpace(this.opts.scope.spaceKey);
        spaceId = spaceInfo.id;
      } else {
        // For tree scope, get space from ancestor
        const ancestorPage = await this.client.getPage(
          this.opts.scope.type === "tree" ? this.opts.scope.ancestorId : this.opts.scope.pageId
        );
        const spaceInfo = await this.client.getSpace(ancestorPage.spaceKey!);
        spaceId = spaceInfo.id;
      }

      // Determine parent folder from file path
      // e.g., for path "parent-folder/new-folder/index.md", parent is "parent-folder"
      const folderDir = dirname(filePath);
      const parentDir = dirname(folderDir);
      let parentFolderId: string | undefined;

      // Try to find parent folder in state
      const parentIndexPath = join(parentDir, "index.md");
      const parentRelativePath = this.getRelativePath(parentIndexPath);
      const parentId = this.state?.pathIndex[parentRelativePath];
      if (parentId) {
        const parentState = this.state?.pages[parentId];
        if (parentState?.contentType === "folder") {
          parentFolderId = parentId;
        }
      }

      if (this.opts.dryRun) {
        this.emit({
          type: "push",
          message: `Would create folder: ${frontmatter.title || basename(folderDir)}`,
          file: filePath,
        });
        return;
      }

      // Create the folder
      const folder = await this.client.createFolder({
        spaceId,
        title: frontmatter.title || basename(folderDir),
        parentFolderId,
      });

      // Update frontmatter with new ID
      const updatedFrontmatter: AtlcliFrontmatter = {
        ...frontmatter,
        id: folder.id,
      };
      await writeTextFile(filePath, addFrontmatter("", updatedFrontmatter));

      // Get version
      let version = 1;
      try {
        version = await this.client.getFolderVersion(folder.id);
      } catch {
        // Version API might fail
      }

      const contentHash = hashContent("");

      // Update state
      updatePageState(this.state!, folder.id, {
        path: relativePath,
        title: folder.title,
        spaceKey: this.spaceKey,
        version,
        lastSyncedAt: new Date().toISOString(),
        localHash: contentHash,
        remoteHash: contentHash,
        baseHash: contentHash,
        syncState: "synced",
        parentId: parentFolderId ?? null,
        ancestors: [],
        contentType: "folder",
      });

      // Save state
      await this.stateWrites.save();

      this.emit({
        type: "push",
        message: `Created folder: ${folder.title} (ID: ${folder.id})`,
        file: filePath,
        pageId: folder.id,
      });
    } catch (err) {
      this.emit({
        type: "error",
        message: `Failed to create folder: ${err instanceof Error ? err.message : String(err)}`,
        file: filePath,
      });
    }
  }

  /** Auto-create a new Confluence page for an untracked local file */
  private async autoCreatePage(
    filePath: string,
    content: string,
    frontmatter: AtlcliFrontmatter | null
  ): Promise<void> {
    try {
      const { content: markdownContent } = parseFrontmatter(content);
      const title = frontmatter?.title || basename(filePath, ".md").replace(/-/g, " ");
      const relativePath = this.getRelativePath(filePath);

      // Get space key
      let spaceKey = this.spaceKey;
      if (!spaceKey) {
        if (this.opts.scope.type === "space") {
          spaceKey = this.opts.scope.spaceKey;
        } else if (this.opts.scope.type === "tree") {
          const ancestor = await this.client.getPage(this.opts.scope.ancestorId);
          spaceKey = ancestor.spaceKey ?? "";
        } else {
          const refPage = await this.client.getPage(this.opts.scope.pageId);
          spaceKey = refPage.spaceKey ?? "";
        }
      }

      if (this.opts.dryRun) {
        this.emit({
          type: "push",
          message: `Would create: ${title} in space ${spaceKey}`,
          file: filePath,
        });
        return;
      }

      // Convert to storage format
      const storage = markdownToStorage(markdownContent, this.conversionOptions);

      // Determine parent - use home page if syncing a space, or ancestor if syncing a tree
      let parentId: string | undefined;
      if (this.opts.scope.type === "tree") {
        parentId = this.opts.scope.ancestorId;
      } else if (this.homePageId) {
        parentId = this.homePageId;
      }

      // Create the page
      const page = await this.client.createPage({
        spaceKey,
        title,
        storage,
        parentId,
      });

      // Add frontmatter to local file
      const newFrontmatter: AtlcliFrontmatter = { id: page.id, title: page.title };
      const contentWithFrontmatter = addFrontmatter(markdownContent, newFrontmatter);
      await writeTextFile(filePath, contentWithFrontmatter);

      // Compute hash for state
      const contentHash = hashContent(normalizeMarkdown(markdownContent));

      // Update state
      updatePageState(this.state!, page.id, {
        path: relativePath,
        title: page.title,
        spaceKey: page.spaceKey ?? spaceKey,
        version: page.version ?? 1,
        lastSyncedAt: new Date().toISOString(),
        localHash: contentHash,
        remoteHash: contentHash,
        baseHash: contentHash,
        syncState: "synced",
        parentId: parentId ?? null,
        ancestors: parentId ? [parentId] : [],
      });

      // Write base content
      await writeBaseContent(this.atlcliDir, page.id, markdownContent);

      // Save state
      await this.stateWrites.save();

      this.emit({
        type: "push",
        message: `Created: ${page.title} (ID: ${page.id})`,
        file: filePath,
        pageId: page.id,
      });
    } catch (err) {
      this.emit({
        type: "error",
        message: `Failed to create page for ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
        file: filePath,
      });
    }
  }

  /** Merge local and remote changes */
  private async mergeChanges(
    pageId: string,
    filePath: string,
    localContent: string,
    pageState: PageState
  ): Promise<void> {
    try {
      // The merge works on bodies; the file keeps its frontmatter, which holds the page id.
      // Without it push treats the file as a new page and resolve cannot find it.
      const { frontmatter } = parseFrontmatter(await readTextFile(filePath));
      const withFrontmatter = (body: string): string => (frontmatter ? addFrontmatter(body, frontmatter) : body);

      // Get remote content
      const remotePage = await this.client.getPage(pageId);
      const remoteContent = storageToMarkdown(remotePage.storage, await this.pageConversionOptions(remotePage.storage));

      // Get base content from .atlcli/cache/
      const baseContent = await readBaseContent(this.atlcliDir, pageId);
      if (!baseContent) {
        // No base - can't do three-way merge, treat as conflict
        this.emit({
          type: "conflict",
          message: `No base version for merge: ${filePath}`,
          file: filePath,
          pageId,
        });
        return;
      }

      // Perform three-way merge
      const result = threeWayMerge(baseContent, localContent, remoteContent);

      if (result.success) {
        // Auto-merge succeeded
        if (this.opts.dryRun) {
          this.emit({
            type: "status",
            message: `Would auto-merge: ${filePath}`,
            file: filePath,
            pageId,
          });
          return;
        }

        await writeTextFile(filePath, withFrontmatter(result.content));

        // Push merged content
        const storage = markdownToStorage(result.content, this.conversionOptions);
        const version = (remotePage.version ?? 1) + 1;
        const page = await this.client.updatePage({
          id: pageId,
          title: pageState.title,
          storage,
          version,
        });

        // Compute hash for state
        const contentHash = hashContent(normalizeMarkdown(result.content));
        const relativePath = this.getRelativePath(filePath);

        // Update state
        updatePageState(this.state!, pageId, {
          path: relativePath,
          title: page.title,
          spaceKey: page.spaceKey ?? pageState.spaceKey,
          version: page.version ?? version,
          lastSyncedAt: new Date().toISOString(),
          localHash: contentHash,
          remoteHash: contentHash,
          baseHash: contentHash,
          syncState: "synced",
          parentId: pageState.parentId,
          ancestors: pageState.ancestors,
        });

        // Write base content
        await writeBaseContent(this.atlcliDir, pageId, result.content);

        // Save state
        await this.stateWrites.save();

        this.emit({
          type: "push",
          message: `Auto-merged and pushed: ${pageState.title}`,
          file: filePath,
          pageId,
        });
      } else {
        // Merge has conflicts
        if (this.opts.onConflict === "local") {
          this.emit({
            type: "conflict",
            message: `Conflict (${result.conflictCount} regions), keeping local (--on-conflict local): ${filePath}`,
            file: filePath,
            pageId,
            details: { conflictCount: result.conflictCount, resolution: "local" },
          });
          // Local wins: overwrite the remote. `force` stops pushFile from
          // bouncing straight back into mergeChanges (the remote is, by
          // definition, still ahead at this point).
          await this.pushFile(filePath, { force: true });
        } else if (this.opts.onConflict === "remote") {
          this.emit({
            type: "conflict",
            message: `Conflict (${result.conflictCount} regions), keeping remote (--on-conflict remote): ${filePath}`,
            file: filePath,
            pageId,
            details: { conflictCount: result.conflictCount, resolution: "remote" },
          });
          // Remote wins: overwrite the conflicted file in place. Passing
          // filePath is what pins the write to the tracked file rather than a
          // freshly suffixed sibling.
          await this.pullPage(pageId, filePath);
        } else {
          // Write conflict markers
          if (!this.opts.dryRun) {
            await writeTextFile(filePath, withFrontmatter(result.content));

            // Update state to conflict
            const relativePath = this.getRelativePath(filePath);
            updatePageState(this.state!, pageId, {
              ...pageState,
              path: relativePath,
              syncState: "conflict",
            });
            await this.stateWrites.save();
          }

          this.emit({
            type: "conflict",
            message: `Merge conflict (${result.conflictCount} regions): ${filePath}`,
            file: filePath,
            pageId,
            details: { conflictCount: result.conflictCount },
          });
        }
      }
    } catch (err) {
      this.emit({
        type: "error",
        message: `Merge failed for ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
        file: filePath,
        pageId,
      });
    }
  }

  // Helper methods

  private async collectMarkdownFiles(dir: string): Promise<string[]> {
    try {
      const entries = await readdir(dir, { withFileTypes: true });
      const results: string[] = [];

      for (const entry of entries) {
        // Always skip .atlcli directory (contains cache files, not documents)
        if (entry.name === ".atlcli") {
          continue;
        }

        const fullPath = join(dir, entry.name);

        // Check if path should be ignored
        if (this.ignore) {
          const relativePath = this.getRelativePath(fullPath);
          if (shouldIgnore(this.ignore, relativePath)) {
            continue;
          }
        }

        if (entry.isDirectory()) {
          results.push(...(await this.collectMarkdownFiles(fullPath)));
        } else if (entry.isFile() && extname(entry.name).toLowerCase() === ".md" && !entry.name.endsWith(".base")) {
          results.push(fullPath);
        }
      }

      return results;
    } catch {
      return [];
    }
  }

  private async createWatchers(
    dir: string,
    onChange: (filePath: string) => void
  ): Promise<FSWatcher[]> {
    const watchers: FSWatcher[] = [];
    const dirs = await this.collectDirs(dir);

    for (const folder of dirs) {
      const watcher = watch(folder, { persistent: true });
      watcher.on("change", (_event, filename) => {
        if (!filename) return;
        const fullPath = join(folder, String(filename));
        onChange(fullPath);
      });
      watchers.push(watcher);
    }

    return watchers;
  }

  private async collectDirs(dir: string): Promise<string[]> {
    try {
      const entries = await readdir(dir, { withFileTypes: true });
      const results = [dir];

      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const fullPath = join(dir, entry.name);

        // Skip ignored directories
        if (this.ignore) {
          const relativePath = this.getRelativePath(fullPath);
          if (shouldIgnore(this.ignore, relativePath)) continue;
        }

        results.push(...(await this.collectDirs(fullPath)));
      }

      return results;
    } catch {
      return [dir];
    }
  }
}

export function syncHelp(): string {
  return `atlcli wiki docs sync <dir> [options]

Start bidirectional sync daemon for Confluence pages.

Scope options (uses .atlcli/config.json scope if not specified):
  --page-id <id>        Sync single page by ID
  --ancestor <id>       Sync page tree under parent ID
  --space <key>         Sync entire space

Filter options:
  --label <label>       Only sync pages with this label

Behavior options:
  --poll-interval <ms>  Polling interval in ms, 100-86400000 (default: 30000)
  --no-poll             Disable polling (local watch only)
  --no-watch            Disable local file watching (poll only)
  --on-conflict <mode>  Conflict handling (default: merge)
                          merge   three-way merge; write conflict markers if it fails
                          local   local wins: overwrite the remote page
                          remote  remote wins: overwrite the local file in place
  --auto-create         Auto-create Confluence pages for new local files
  --dry-run             Report the plan and exit; writes nothing, deletes
                        nothing, and does not create .atlcli/
  --json                JSON output for scripting
  --profile <name>      Use specific auth profile

Webhook options (optional, for real-time updates):
  --webhook-port <port> Start webhook server on port
  --webhook-host <addr> Interface to bind (default: 127.0.0.1). Any other
                        interface needs a secret
  --webhook-secret <s>  Shared secret callers must prove (HMAC X-Hub-Signature
                        or bearer token). Prefer env ATLCLI_WEBHOOK_SECRET
  --webhook-url <url>   Public URL to register with Confluence

Examples:
  # Sync using scope from .atlcli/config.json
  atlcli wiki docs sync ./docs

  # Sync with explicit scope
  atlcli wiki docs sync ./docs --space DEV
  atlcli wiki docs sync ./docs --ancestor 12345 --poll-interval 10000
  atlcli wiki docs sync ./docs --page-id 12345

  # Sync only pages with a specific label
  atlcli wiki docs sync ./docs --space DEV --label architecture

  # Sync with auto-create for new local files
  atlcli wiki docs sync ./docs --space DEV --auto-create

  # Sync with webhook for real-time updates
  atlcli wiki docs sync ./docs --space DEV --webhook-port 3000 --webhook-url https://example.com/webhook
`;
}
