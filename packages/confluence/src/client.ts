import { decodeHTML } from "entities";
import { storageMentionIds, USERKEY_MENTION_PREFIX } from "./mention-ids.js";
import { parseRetryAfterMs } from "./retry-after.js";
import {
  abortableSleep,
  SessionRedirectBlockedError,
  createAtlassianSessionRedirectPolicy,
  fetchSessionBinaryFollowingRedirects,
  type SessionRedirectPolicy,
} from "@atlcli/core/internal";
import {
  Profile,
  getLogger,
  generateRequestId,
  redactSensitive,
  buildAuthHeader,
  buildTlsOptions,
  getConfluenceBaseUrl,
  resolveDeploymentType,
  type DeploymentType,
  TlsOptions,
} from "@atlcli/core";
import { drainPaginated, PaginationLoopError } from "./pagination.js";
import { extractExportViewMacros as extractMacroFragments } from "./html-to-blocks.js";
import type { AdfMediaAttachment } from "./adf-to-blocks.js";
import { collectAdfMediaFileIds } from "./adf-media.js";
import { validateAdf } from "./adf-validate.js";
import { AdfValidationError } from "./adf-types.js";
import { cacheValidatedAdfForSource } from "./adf-validation-cache.js";
import {
  ExportPageReadError,
  type ConfluenceExportPageDetails,
  type ConfluencePageAdf,
  type ExportSourceFallbackReason,
  type ExportSourcePolicy,
} from "./page-body.js";
import type { PageDiffSourceV1 } from "./page-diff-source.js";
import {
  AttachmentDeliveryError,
  createPageAttachmentWriterV1,
  type AttachmentDeliveryOperation,
  type ConfluenceProductRequestV1,
} from "./attachment-delivery.js";

type V2FailureClassification = "adf-body-format-unsupported";

/** Private v1 transport error with body-free correlation metadata. */
class ConfluenceRequestError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly requestId: string,
  ) {
    super(message);
    this.name = "ConfluenceRequestError";
  }
}

/** Private transport error: never retains an API response body. */
class ConfluenceV2RequestError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly classification?: V2FailureClassification,
    public readonly requestId?: string,
  ) {
    super(message);
    this.name = "ConfluenceV2RequestError";
  }
}

/** Sort by position (nulls go to end, then alphabetical fallback). */
function sortByPosition<T extends { title: string; position: number | null }>(items: T[]): T[] {
  return items.sort((a, b) => {
    if (a.position !== null && b.position !== null) {
      return a.position - b.position;
    }
    if (a.position !== null) return -1;
    if (b.position !== null) return 1;
    return a.title.localeCompare(b.title);
  });
}

function isV2NotFound(error: unknown): boolean {
  return error instanceof ConfluenceV2RequestError && error.status === 404;
}

/** v2 collection that reads each non-page ancestor type (`GET /{collection}/{id}`). */
const V2_ANCESTOR_COLLECTIONS: Record<string, string> = {
  folder: "folders",
  whiteboard: "whiteboards",
  database: "databases",
  embed: "embeds",
};

/** A proven site capability, never an auth or page-level denial. */
const ADF_UNAVAILABLE_ORIGINS = new Set<string>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function collectV2ErrorText(value: unknown): string {
  if (!isRecord(value)) return typeof value === "string" ? value.slice(0, 4096) : "";
  const parts: string[] = [];
  const append = (candidate: unknown): void => {
    if (typeof candidate === "string" && candidate !== "") {
      parts.push(candidate.slice(0, 4096));
    }
  };
  append(value.message);
  append(value.errorMessage);
  append(value.error);
  if (Array.isArray(value.errors)) {
    for (const candidate of value.errors.slice(0, 20)) {
      if (isRecord(candidate)) append(candidate.message);
      else append(candidate);
    }
  }
  return parts.join("\n");
}

type V2QueryValue =
  | string
  | number
  | readonly (string | number)[]
  | undefined;

function classifyV2Failure(
  path: string,
  query: Record<string, V2QueryValue> | undefined,
  status: number,
  data: unknown,
): V2FailureClassification | undefined {
  if (
    status !== 400 ||
    !path.startsWith("/pages/") ||
    query?.["body-format"] !== "atlas_doc_format"
  ) {
    return undefined;
  }
  const message = collectV2ErrorText(data).toLowerCase();
  const identifiesParameter =
    message.includes("body-format") ||
    message.includes("body format") ||
    message.includes("primarybodyrepresentation");
  const identifiesValue = message.includes("atlas_doc_format");
  const rejectsCapability =
    message.includes("unsupported") ||
    message.includes("not supported") ||
    message.includes("invalid") ||
    message.includes("unknown") ||
    message.includes("not allowed");
  return identifiesParameter && identifiesValue && rejectsCapability
    ? "adf-body-format-unsupported"
    : undefined;
}

function invalidAdfResponse(pageId: string, reason: string): ExportPageReadError {
  return new ExportPageReadError(
    "invalid-adf-response",
    `Confluence ADF response for page ${pageId} is invalid (${reason}).`,
    pageId,
  );
}

function parseConfluencePageAdf(
  data: unknown,
  pageId: string,
  options: { missingRepresentationUnavailable?: boolean } = {},
): ConfluencePageAdf {
  if (!isRecord(data)) throw invalidAdfResponse(pageId, "root is not an object");
  if (data.id !== pageId) throw invalidAdfResponse(pageId, "page id does not match");
  if (!isRecord(data.version)) throw invalidAdfResponse(pageId, "version is missing");
  const version = data.version.number;
  if (!Number.isInteger(version) || (version as number) < 1) {
    throw invalidAdfResponse(pageId, "version number is invalid");
  }
  if (!isRecord(data.body)) {
    if (options.missingRepresentationUnavailable && data.body === undefined) {
      throw new ExportPageReadError(
        "adf-representation-unavailable",
        `Confluence does not expose atlas_doc_format for page ${pageId} at the requested version.`,
        pageId,
      );
    }
    throw invalidAdfResponse(pageId, "body is missing");
  }
  const candidate = data.body.atlas_doc_format;
  if (!isRecord(candidate)) {
    if (options.missingRepresentationUnavailable && candidate === undefined) {
      throw new ExportPageReadError(
        "adf-representation-unavailable",
        `Confluence does not expose atlas_doc_format for page ${pageId} at the requested version.`,
        pageId,
      );
    }
    throw invalidAdfResponse(pageId, "atlas_doc_format body is missing");
  }
  if (candidate.representation !== "atlas_doc_format") {
    throw invalidAdfResponse(pageId, "representation does not match the request");
  }
  if (typeof candidate.value !== "string") {
    throw invalidAdfResponse(pageId, "body value is not a string");
  }
  return {
    id: pageId,
    version: version as number,
    body: { representation: "atlas_doc_format", value: candidate.value },
  };
}

function requireRequestedPageVersion(pageId: string, version: number): void {
  if (!Number.isInteger(version) || version < 1) {
    throw new ExportPageReadError(
      "invalid-page-version",
      `Confluence page ${pageId} version must be a positive integer.`,
      pageId,
    );
  }
}

function requireStorageVersion(details: ConfluencePageDetails, pageId: string): number {
  if (details.id !== pageId) {
    throw new ExportPageReadError(
      "invalid-storage-response",
      `Confluence Storage response for page ${pageId} has a different page id.`,
      pageId,
    );
  }
  if (!Number.isInteger(details.version) || (details.version as number) < 1) {
    throw new ExportPageReadError(
      "invalid-storage-response",
      `Confluence Storage response for page ${pageId} has no valid version.`,
      pageId,
    );
  }
  return details.version as number;
}

function linkAbortSignal(signal?: AbortSignal): {
  controller: AbortController;
  cleanup: () => void;
} {
  const controller = new AbortController();
  if (!signal) return { controller, cleanup: () => undefined };
  const onAbort = (): void => controller.abort(signal.reason);
  if (signal.aborted) onAbort();
  else signal.addEventListener("abort", onAbort, { once: true });
  return {
    controller,
    cleanup: () => signal.removeEventListener("abort", onAbort),
  };
}

export type ConfluencePage = {
  id: string;
  title: string;
  url?: string;
  version?: number;
  /** Timestamp of this returned page version, when supplied by Confluence. */
  lastModified?: string;
  spaceKey?: string;
  parentId?: string | null;
  ancestors?: { id: string; title: string }[];
  /** Content type as reported by Confluence (`page`, `blogpost`, ...). */
  type?: string;
};

export type ConfluenceUser = {
  accountId?: string;
  displayName: string;
  email?: string;
};

export type ConfluencePageDetails = ConfluencePage & {
  storage: string;
  created?: string;
  createdBy?: ConfluenceUser;
  modified?: string;
  modifiedBy?: ConfluenceUser;
  labels?: string[];
  tinyUrl?: string;
  /** Provider-returned edit relation (`_links.editui`, Data Center `_links.edit`), absolute, when the response has one. */
  editUrl?: string;
  /** Editor version: 'v2' (new editor), 'v1' (legacy), or null (unknown) */
  editorVersion?: "v2" | "v1" | null;
};

export type ConfluenceSpace = {
  id: string;
  key: string;
  name: string;
  type: "global" | "personal";
  status?: "current" | "archived" | "trashed";
  /** Active human-facing aliases advertised by the v2 space catalog. */
  aliases?: string[];
  url?: string;
};

/** One space permission record (`GET /api/v2/spaces/{id}/permissions`). */
export type SpacePermissionV2 = {
  id: string;
  /** `type`: "user", "group" or "access-class" (e.g. ALL_LICENSED_USERS, ANONYMOUS). */
  principal: { type: string; id: string };
  operation: { key: string; targetType: string };
};

/** A space role of the site's role model (`GET /api/v2/space-roles`). */
export type SpaceRoleV2 = {
  id: string;
  type: string;
  name: string;
  description?: string;
  /** e.g. "read/space", "write/space". */
  spacePermissions: string[];
};

/** `principalType`: "USER", "GROUP" or "ACCESS_CLASS". */
export type SpaceRolePrincipalV2 = { principalType: string; principalId: string };

export type SpaceRoleAssignmentV2 = { roleId: string; principal: SpaceRolePrincipalV2 };

/** A user as `/user/bulk` and `/group/{id}/membersByGroupId` describe it. */
export type ConfluenceUserDetails = {
  accountId: string;
  displayName: string;
  status: "active" | "inactive" | "closed" | "unknown";
  /** "atlassian", "app" or "customer". */
  accountType: string;
  external: boolean;
  guest: boolean;
};

/** A single bounded page from the cursor-paginated v2 spaces endpoint. */
export type ConfluenceSpacePageV2 = {
  spaces: ConfluenceSpace[];
  nextCursor?: string;
};

/** A space's logo, from `GET /space/{key}?expand=icon` (spec 005, gap G3). */
export type SpaceIcon = {
  /** Wiki-base-relative download path (e.g. `/download/attachments/…`). */
  path: string;
  width?: number;
  height?: number;
  /** True for the stock Confluence space logo (an SVG on Cloud). */
  isDefault?: boolean;
};

/** The optional author, container and comment fields of a v1 content item. */
function optionalSearchFields(item: any): Partial<ConfluenceSearchResult> {
  const lastBy = item.history?.lastUpdated?.by ?? item.version?.by;
  const fields: Partial<ConfluenceSearchResult> = {};
  if (item.history?.createdBy?.accountId) fields.creatorId = item.history.createdBy.accountId;
  if (lastBy?.displayName) fields.lastModifiedBy = lastBy.displayName;
  if (lastBy?.accountId) fields.lastModifiedById = lastBy.accountId;
  if (item.container?.id !== undefined) {
    fields.container = {
      id: String(item.container.id),
      ...(item.container.title ? { title: item.container.title } : {}),
      ...(item.container.type ? { type: item.container.type } : {}),
    };
  }
  const resolution = item.extensions?.resolution;
  const status = typeof resolution === "string" ? resolution : resolution?.status;
  if (status) fields.resolutionStatus = status;
  if (item.extensions?.location) fields.location = item.extensions.location;
  return fields;
}

export type ConfluenceSearchResult = {
  id: string;
  title: string;
  url?: string;
  spaceKey?: string;
  spaceName?: string;
  version?: number;
  lastModified?: string;
  excerpt?: string;
  type?: string;
  labels?: string[];
  creator?: string;
  created?: string;
  /** Account id of the creator (`history.createdBy`). */
  creatorId?: string;
  /** Display name of the last editor (`history.lastUpdated.by`, else `version.by`). */
  lastModifiedBy?: string;
  /** Account id of the last editor. */
  lastModifiedById?: string;
  /** Page or blog post a comment belongs to; needs the `container` expansion. */
  container?: { id: string; title?: string; type?: string };
  /** Inline-comment resolution (`open`, `resolved`, …); needs `extensions.resolution`. */
  resolutionStatus?: string;
  /** Comment location, `inline` or `footer`. */
  location?: string;
};

/**
 * One row of a {@link ConfluenceClient.searchDetailed} result — the fields a
 * Confluence-list datasource table needs, from ONE request.
 *
 * Deliberately separate from {@link ConfluenceSearchResult}: that type is what
 * `GET /content/search` can produce, and measurement (2026-07-21, Cloud) showed
 * that endpoint returns **no excerpt at all** (with either `excerpt=indexed` or
 * `excerpt=highlight`) and **no `totalSize`** — the two facts a datasource table
 * cannot render without.
 */
export type ConfluenceSearchDetail = {
  id: string;
  title: string;
  /** Content version provided by the search expansion. */
  version?: number;
  /** Content type as CQL names it: `page`, `blogpost`, `attachment`, … */
  type?: string;
  /** Absolute URL of the content. */
  url?: string;
  spaceKey?: string;
  /** The space's display NAME (the UI's space chip shows this, not the key). */
  spaceName?: string;
  /** Plain-text search excerpt (highlight markers stripped, entities decoded). */
  excerpt?: string;
  /** Display name of the content owner (`history.ownedBy`). */
  ownedBy?: string;
  /** ISO timestamp of the last update. */
  lastModified?: string;
  labels?: string[];
  /** Content status: `current`, `draft`, `archived`, … */
  status?: string;
};

/** A page of {@link ConfluenceClient.searchDetailed} results. */
export type ConfluenceDetailedSearchResults = {
  /** Provider-issued cursor; never synthesize offsets on Cloud. */
  nextLink?: string;
  results: ConfluenceSearchDetail[];
  /**
   * The server's own count of ALL matches, not just this page. Load-bearing for
   * a datasource table's truncation note, which must name the matched count and
   * not merely "100+".
   */
  totalSize?: number;
};

/** Sync scope type for polling */
export type SyncScope =
  | { type: "page"; pageId: string }
  | { type: "tree"; ancestorId: string }
  | { type: "space"; spaceKey: string };

/** Page change info for polling */
export interface PageChangeInfo {
  id: string;
  title: string;
  version: number;
  lastModified?: string;
  spaceKey?: string;
}

/**
 * Confluence Cloud folder (introduced Sept 2024).
 * Folders are containers with no content body, used to organize pages.
 */
export type ConfluenceFolder = {
  id: string;
  title: string;
  spaceId: string;
  parentId: string | null;
  url?: string;
  createdAt?: string;
  /** Present on folders found by search (the folder listings). */
  version?: number;
};

/**
 * Child content within a container (page or folder).
 *
 * `type` is an **open** union on purpose: `direct-children` endpoints return
 * more than pages and folders (whiteboards, databases, embeds, …). Narrowing it
 * to `"page" | "folder"` forced an unsound cast that silently mislabeled a
 * whiteboard as a page (it would then 404 or fetch the wrong content on a body
 * fetch). Callers that only traverse pages/folders must switch on the literal
 * members and treat any other string as an unsupported kind.
 */
export type FolderChild = {
  id: string;
  title: string;
  type: "page" | "folder" | (string & {});
  /**
   * Raw content status when the listing endpoint reports one ("current",
   * "draft", "archived", …). Hierarchy listings can include children that a
   * direct by-id read would 404 on (drafts, archived pages); callers filter on
   * this instead of discovering the mismatch one request later.
   */
  status?: string;
  spaceId?: string;
  parentId?: string | null;
  /** UI child position when the endpoint exposes it (for example descendants). */
  position?: number | null;
  url?: string;
};

/** Attachment metadata from Confluence API */
export interface AttachmentInfo {
  /** Attachment ID (content ID) */
  id: string;
  /** Filename as stored in Confluence */
  filename: string;
  /** MIME type (e.g., "image/png", "application/pdf") */
  mediaType: string;
  /** File size in bytes */
  fileSize: number;
  /** Version number */
  version: number;
  /** ISO timestamp of the attachment's last version (`version.when`), when the
   *  Confluence response exposes it — used by the spec-004 diagram-preview
   *  staleness note. Absent on responses that omit it. */
  modified?: string;
  /** Page ID this attachment belongs to */
  pageId: string;
  /** Download URL relative to the resolved Confluence base */
  downloadUrl: string;
  /** Full webui URL for viewing */
  url?: string;
  /** Comment/description for this version */
  comment?: string;
}

/** Bounded v2 attachment metadata used to correlate ADF media IDs. */
export interface PageAttachmentMediaResult {
  attachments: AdfMediaAttachment[];
  /** False when a result/request budget stopped pagination early. */
  complete: boolean;
}

/** Why targeted attachment metadata pagination stopped. */
export type PageAttachmentMediaTermination =
  | "index-exhausted"
  | "required-file-ids-satisfied"
  | "attachment-limit-reached"
  | "request-limit-reached";

/** Explicit outcome returned when a required ADF `fileId` set is supplied. */
export interface TargetedPageAttachmentMediaResult
  extends PageAttachmentMediaResult {
  termination: PageAttachmentMediaTermination;
  /** Stable required-ID order, with resolved IDs removed. */
  unresolvedRequiredFileIds: string[];
}

const DEFAULT_PAGE_ATTACHMENT_MEDIA_LIMIT = 1_000;
const MAX_PAGE_ATTACHMENT_MEDIA_LIMIT = 5_000;
const MAX_PAGE_ATTACHMENT_MEDIA_REQUESTS = 20;
const DEFAULT_PAGE_INLINE_COMMENT_LIMIT = 1_000;
const MAX_PAGE_INLINE_COMMENT_LIMIT = 5_000;
const MAX_PAGE_INLINE_COMMENT_REQUESTS = 100;

function adfMayReferenceInlineComments(value: string): boolean {
  // Optional-sidecar request gate only. The bounded ADF validator remains
  // authoritative for the exact annotation mark shape.
  return /"type"\s*:\s*"annotation"/u.test(value) &&
    /"annotationType"\s*:\s*"inlineComment"/u.test(value);
}

/**
 * Escape a value for safe inclusion inside a **double-quoted** CQL string
 * literal, e.g. `label in ("${escapeCqlValue(label)}")` or
 * `id in (${ids.map(escapeCqlValue)...})`.
 *
 * CQL string literals are double-quoted; the two characters that can break out
 * of one are the double quote and the backslash, so both are backslash-escaped.
 * Control characters (which CQL rejects and which can smuggle newlines into a
 * query) are stripped. Returns the escaped inner text WITHOUT the surrounding
 * quotes, so the caller controls quoting.
 *
 * Pure and exported (spec 002 owns this; spec 005 imports it — see PLAN.md
 * label-filter task). Today's search command escapes `text`/`title`/`creator`
 * but not `label`; this helper closes that gap for every CQL literal.
 */
export function escapeCqlValue(value: string): string {
  return value
    // Strip C0/C1 control characters (incl. NUL, newlines, DEL).
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, "")
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"');
}

/**
 * Turn a Confluence search excerpt into plain text.
 *
 * Confluence wraps matched terms in its own `@@@hl@@@…@@@endhl@@@` sentinels
 * and entity-encodes the rest, so a raw excerpt renders as literal `&quot;` and
 * marker noise in a document. The highlight is dropped rather than styled
 * (spec SUPPORT-DATASOURCE-CONFLUENCE, open question 3): a Confluence list can
 * have an EMPTY `searchString`, in which case the highlight refers to a search
 * term that does not exist. Newlines collapse to spaces because the excerpt is
 * a one-line table cell.
 */
function cleanExcerpt(raw: string): string {
  return decodeHTML(raw.replace(/@@@hl@@@/g, "").replace(/@@@endhl@@@/g, ""))
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Extract the `cursor` query parameter from a v2 `_links.next` URL (which may be
 * relative), or `undefined` when there is no next link. Used as the pagination
 * token for cursor-based v2 endpoints.
 */
function extractCursor(nextLink: string | undefined, baseUrl: string): string | undefined {
  if (!nextLink) return undefined;
  const nextUrl = new URL(nextLink, baseUrl);
  return nextUrl.searchParams.get("cursor") ?? undefined;
}

/** `fn` over `items` with at most `size` calls in flight; results keep input order. */
async function mapChunked<T, R>(
  items: readonly T[],
  size: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(...(await Promise.all(items.slice(i, i + size).map(fn))));
  }
  return out;
}

/** Lookups made alongside a listing run this many at a time. */
const LOOKUP_CONCURRENCY = 5;

const ACCOUNT_STATUSES = new Set(["active", "inactive", "closed"]);

function userDetails(u: any): ConfluenceUserDetails {
  return {
    accountId: String(u?.accountId),
    displayName: String(u?.displayName ?? u?.publicName ?? u?.accountId),
    status: ACCOUNT_STATUSES.has(u?.accountStatus) ? u.accountStatus : "unknown",
    accountType: typeof u?.accountType === "string" ? u.accountType : "unknown",
    external: u?.isExternalCollaborator === true,
    guest: u?.isGuest === true,
  };
}

type RetryScheduler =(delayMs: number, signal?: AbortSignal) => Promise<void>;

export type ConfluenceTransportEvent =
  | {
      type: "attempt";
      method: string;
      attempt: number;
    }
  | {
      type: "response";
      method: string;
      attempt: number;
      status: number;
      durationMs: number;
      responseBytes: number;
      retryAfterMs?: number;
    }
  | {
      type: "error";
      method: string;
      attempt: number;
      durationMs: number;
    };

export interface ConfluenceClientOptions {
  exportSourcePolicy?: ExportSourcePolicy;
  /**
   * Synchronous budget guard. It may throw before an attempt or after a body is
   * measured, preventing further retries or exposure to the caller.
   */
  guardTransport?: (event: ConfluenceTransportEvent) => void;
  /**
   * Content-free transport telemetry for bounded hosts. Events omit URLs,
   * query/body data, headers, response content, and error messages.
   */
  observeTransport?: (event: ConfluenceTransportEvent) => void;
}

// Internal-only test seam. Keeping this off the constructor avoids widening the
// public client API while allowing retry tests to observe requested backoffs
// without waiting through production-duration timers.
const retrySchedulerHook = Symbol.for("atlcli.confluence.retry-scheduler.test-hook");

/** A REST path for `getJson`/`requestJson`: `/rest/api/…` or `/api/v2/…`, no query, fragment, `..` or control characters. */
function checkConfluenceRestPath(path: string): void {
  const bad =
    !(path.startsWith("/rest/api/") || path.startsWith("/api/v2/")) ||
    /[?#\\\u0000-\u001f]|%2[ef]/i.test(path) ||
    path.split("/").some((segment) => segment === ".." || segment === ".");
  if (bad) {
    throw new Error(`REST path must start with /rest/api/ or /api/v2/ and contain no query, "..", or control characters: ${JSON.stringify(path)}`);
  }
}

export class ConfluenceClient {
  private requestStats = { requests: 0, rateLimits: 0 };

  /** Content-free counters for actual HTTP attempts, including retries and v2. */
  getRequestStats(): { requests: number; rateLimits: number } {
    return { ...this.requestStats };
  }

  private async countedFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    this.requestStats.requests++;
    const response = await fetch(input, init);
    if (response.status === 429) this.requestStats.rateLimits++;
    return response;
  }

  private confluenceBaseUrl: string;
  /** Hosting model exposed to capability adapters such as tree traversal. */
  public readonly deploymentType: DeploymentType;
  private capabilityOrigin: string;
  private authHeader: string;
  private useSession: boolean;
  private maxRetries = 3;
  /** Mention display names by mention id, for this client's lifetime. */
  private mentionNameCache = new Map<string, Promise<string | null>>();
  /** Space keys by v2 space id, for this client's lifetime. */
  private spaceKeyCache = new Map<string, Promise<string | undefined>>();
  private baseDelayMs = 1000;
  private tlsOptions: TlsOptions | undefined;
  private guardTransport: ((event: ConfluenceTransportEvent) => void) | undefined;
  private observeTransport: ((event: ConfluenceTransportEvent) => void) | undefined;
  /**
   * Where a SESSION-mode binary download may be redirected to. Injected into
   * `requestBinary`'s redirect follower rather than hardcoded there, so the
   * allowlist stays one reviewable decision (`@atlcli/core/internal`) shared with
   * `JiraClient` instead of a per-client copy.
   */
  private sessionRedirectPolicy: SessionRedirectPolicy;
  private exportSourcePolicy: ExportSourcePolicy;

  constructor(
    profile: Profile,
    options: ConfluenceClientOptions = {},
  ) {
    this.confluenceBaseUrl = getConfluenceBaseUrl(profile);
    this.deploymentType = resolveDeploymentType(profile);
    this.capabilityOrigin = new URL(this.confluenceBaseUrl).origin.toLowerCase();
    if (profile.auth.type === "oauth") {
      throw new Error("OAuth is not implemented yet. Use API token or bearer auth.");
    }
    // Session auth relies on the ambient browser cookie (credentials: "include");
    // no Authorization header is built or sent. buildAuthHeader is guarded here
    // rather than allowed to throw (spec 001 §3.3).
    this.useSession = profile.auth.type === "session";
    this.authHeader = this.useSession ? "" : buildAuthHeader(profile);
    this.tlsOptions = buildTlsOptions(profile);
    this.guardTransport = options.guardTransport;
    this.observeTransport = options.observeTransport;
    this.sessionRedirectPolicy = createAtlassianSessionRedirectPolicy({
      siteOrigin: this.confluenceBaseUrl,
    });
    this.exportSourcePolicy = options.exportSourcePolicy ?? "adf-primary";
  }

  private emitTransport(event: ConfluenceTransportEvent): void {
    this.guardTransport?.(event);
    try {
      this.observeTransport?.(event);
    } catch {
      // Telemetry must never change request behaviour.
    }
  }

  /** Get the Confluence instance base URL */
  getInstanceUrl(): string {
    return this.confluenceBaseUrl;
  }

  /**
   * Build an absolute web (browser) URL from a Confluence `_links.webui` path,
   * honoring the instance context path. Returns undefined when no path is given.
   */
  private buildWebUrl(webuiPath: string | undefined): string | undefined {
    if (!webuiPath) return undefined;
    return `${this.confluenceBaseUrl}${webuiPath}`;
  }

  /**
   * Sleep utility for rate limiting / retry backoff.
   *
   * Abortable: when `signal` is provided and already/becomes aborted, the sleep
   * rejects immediately with the signal's reason instead of blocking for the
   * full delay. This is what makes Ctrl-C during a multi-second 429/5xx backoff
   * actually stop (the "Abort is real" requirement, spec 002).
   */
  private sleep(ms: number, signal?: AbortSignal): Promise<void> {
    const injectedScheduler = (
      globalThis as typeof globalThis & Record<symbol, RetryScheduler | undefined>
    )[retrySchedulerHook];
    if (injectedScheduler) {
      return injectedScheduler(ms, signal);
    }

    return abortableSleep(ms, signal);
  }

  /**
   * Finalize a fetch RequestInit: apply session-cookie auth and TLS options.
   *
   * For session profiles this strips any Authorization header and sets
   * `credentials: "include"` so the ambient Atlassian browser session is used.
   * Custom TLS options are merged in when present.
   */
  private applyFetchOptions(init: RequestInit): RequestInit {
    let result: RequestInit = init;
    if (this.useSession) {
      const headers: Record<string, string> = { ...(result.headers as Record<string, string> | undefined) };
      delete headers.Authorization;
      // `redirect: "manual"` (session only): an unauthenticated Atlassian API
      // call answers with a 3xx to `id.atlassian.com`. Manual redirect stops the
      // browser from FOLLOWING that bounce; instead the fetch resolves as an
      // opaque redirect we classify as not-logged-in (spec 003 §2.3). CLI
      // (token) mode keeps the default follow behavior — this branch never runs
      // for it.
      //
      // "Manual" means *we* decide, not "never follow". `request()` (JSON) never
      // follows: an API endpoint has no legitimate redirect. `requestBinary`
      // (attachment bytes) DOES follow, but only to a destination the session
      // redirect policy allows — Cloud delivers attachment content by 302ing to
      // `api.media.atlassian.com`, so refusing every redirect made session-mode
      // downloads unreachable by construction (spec 010 wave 2). The cross-origin
      // hop is re-issued with `credentials: "omit"`, so the ambient session never
      // travels with it.
      result = { ...result, headers, credentials: "include", redirect: "manual" };
    }
    if (this.tlsOptions) {
      result = { ...result, tls: this.tlsOptions } as RequestInit;
    }
    return result;
  }

  /**
   * The one place this package spells the session-expiry message.
   *
   * The wording is load-bearing, not cosmetic: the extension classifies session
   * expiry by matching `authentication redirect` against thrown client errors
   * (`apps/extension/utils/read-path.ts`,
   * `apps/extension/utils/macros/session-ports.ts`). Both the JSON guard below
   * and the binary redirect follower in `requestBinary` build their error here so
   * the two can never drift.
   */
  private authRedirectError(status: number): Error {
    return new Error(
      `Confluence API error (${status}): authentication redirect to Atlassian login (session not logged in)`
    );
  }

  /**
   * Session-mode guard for JSON API calls: a redirect means the ambient
   * Atlassian session is missing/expired (the request is being bounced to the
   * login host). With `redirect: "manual"` this surfaces as an opaque-redirect
   * response (`type === "opaqueredirect"`, `status 0`); some environments expose
   * the raw 3xx instead. Either way we throw an auth-redirect error (mapped to
   * `not-logged-in` by the extension) rather than following it. No-op for
   * CLI/token auth.
   *
   * JSON-only on purpose. An API endpoint has no legitimate reason to bounce
   * anywhere, so "any redirect is a login redirect" holds here. It does NOT hold
   * for attachment bytes, which Cloud delivers *via* a redirect to the media CDN
   * — that path is classified by destination in `requestBinary` instead.
   */
  private assertNotAuthRedirect(res: { type?: string; status: number }): void {
    if (!this.useSession) return;
    const isRedirect =
      res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400);
    if (isRedirect) {
      // 302 is hardcoded (rather than `res.status`) because an opaque redirect
      // reports status 0, which carries no information; this is the value the
      // downstream `(\d{3})` classifiers have always seen here.
      throw this.authRedirectError(302);
    }
  }

  /**
   * Session-mode guard for a 2xx response body. Atlassian answers some
   * unauthenticated/again-denied API calls with HTTP 200 whose body is NOT a
   * real page — either an HTML login page (non-JSON), or a JSON error envelope
   * carrying its own `statusCode`. Both must become errors, not silently-empty
   * pages (spec 003 §2.3, PLAN login-detection note). No-op for CLI/token auth.
   */
  private assertSessionJsonOk(text: string, data: unknown, isJson: boolean): void {
    if (!this.useSession) return;
    // Empty body (e.g. 200/204 from DELETE) is legitimate — only guard content.
    if (text && !isJson) {
      throw new Error(
        "Confluence API error (login): non-JSON 200 response (login page — session not logged in)"
      );
    }
    if (isJson && data && typeof data === "object") {
      const statusCode = (data as { statusCode?: unknown }).statusCode;
      if (typeof statusCode === "number" && statusCode >= 400) {
        const message = (data as { message?: unknown }).message;
        throw new Error(
          `Confluence API error (${statusCode}): ${typeof message === "string" ? message : "error response body"}`
        );
      }
    }
  }

  /**
   * The one retry loop behind `request`, `requestV2`, `requestBinary` and
   * `webhookRequest`. A 429 was never processed, so it is always retried (after
   * `Retry-After`, else exponential backoff). A 5xx is retried unless
   * `retryServerErrors` is false: a non-idempotent write may already have been
   * applied. Returns the last response, whatever its status; each caller turns
   * it into its own error. `emit` reports attempts and the responses consumed
   * here to the transport guard/observer.
   */
  private async fetchWithRetry(
    send: () => Promise<Response>,
    options: { method: string; signal?: AbortSignal; retryServerErrors?: boolean; emit?: boolean }
  ): Promise<{ res: Response; attempt: number; startedAt: number }> {
    const { method, signal, emit } = options;
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      if (emit) this.emitTransport({ type: "attempt", method, attempt });
      const startedAt = Date.now();
      let res: Response;
      try {
        res = await send();
      } catch (error) {
        if (emit) this.emitTransport({ type: "error", method, attempt, durationMs: Date.now() - startedAt });
        throw error;
      }
      const response = { type: "response" as const, method, attempt, status: res.status };
      const backoffMs = this.baseDelayMs * Math.pow(2, attempt);
      const last = attempt >= this.maxRetries;

      if (res.status === 429) {
        const delayMs = parseRetryAfterMs(res.headers.get("Retry-After")) ?? backoffMs;
        if (emit) {
          this.emitTransport({ ...response, durationMs: Date.now() - startedAt, responseBytes: 0, retryAfterMs: delayMs });
        }
        if (last) return { res, attempt, startedAt };
        await this.sleep(delayMs, signal);
        continue;
      }

      if (res.status >= 500 && options.retryServerErrors !== false && !last) {
        if (emit) {
          const responseBytes = new TextEncoder().encode(await res.text()).byteLength;
          this.emitTransport({ ...response, durationMs: Date.now() - startedAt, responseBytes });
        }
        await this.sleep(backoffMs, signal);
        continue;
      }

      return { res, attempt, startedAt };
    }
  }

  private async request(
    path: string,
    options: {
      method?: string;
      query?: Record<string, string | number | undefined>;
      body?: unknown;
      signal?: AbortSignal;
      /** Non-idempotent mutations must reconcile ambiguous server errors. */
      retryServerErrors?: false;
      /**
       * Response-body logging policy (spec 004). Default (`undefined`/`true`)
       * keeps the existing full-body logging for all current callers. The
       * export_view/macro-body methods pass `"meta-only"` (or `false`) so full
       * page/macro CONTENT — potentially confidential and NOT redactable by
       * key-based `redactSensitive` — never lands in the JSONL logs; only
       * `{ byteLength, contentType, requestId }` is logged, in both the success
       * and error paths.
       */
      logBody?: false | "meta-only" | true;
    } = {}
  ): Promise<unknown> {
    const url = new URL(`${this.confluenceBaseUrl}/rest/api${path}`);
    if (options.query) {
      for (const [key, value] of Object.entries(options.query)) {
        if (value === undefined) continue;
        url.searchParams.set(key, String(value));
      }
    }

    const logger = getLogger();
    const requestId = generateRequestId();
    const method = options.method ?? "GET";
    const startTime = Date.now();
    // spec 004: keep full page/macro content out of the JSONL logs when a caller
    // opts out (`redactSensitive` only strips token-shaped KEYS, not arbitrary
    // page text). Default behavior for every existing caller is unchanged.
    const suppressBody = options.logBody === false || options.logBody === "meta-only";
    const bodyMeta = (text: string, res: Response) => ({
      byteLength: new TextEncoder().encode(text).byteLength,
      contentType: res.headers.get("content-type") ?? undefined,
      requestId,
    });

    // Log request
    logger.api("request", {
      requestId,
      method,
      url: url.toString(),
      path,
      headers: redactSensitive({
        Authorization: this.authHeader,
        Accept: "application/json",
        "Content-Type": "application/json",
      }),
      body: suppressBody
        ? options.body
          ? "[request body omitted: logBody policy]"
          : undefined
        : options.body
          ? redactSensitive(options.body)
          : undefined,
    });

    const { res, attempt, startedAt: attemptStartedAt } = await this.fetchWithRetry(
      () =>
        this.countedFetch(
          url.toString(),
          this.applyFetchOptions({
            method,
            headers: {
              Authorization: this.authHeader,
              Accept: "application/json",
              "Content-Type": "application/json",
            },
            body: options.body ? JSON.stringify(options.body) : undefined,
            signal: options.signal,
          })
        ),
      { method, signal: options.signal, retryServerErrors: options.retryServerErrors, emit: true }
    );

    // Session auth: a redirect means the session is missing — classify it
    // rather than follow it to a foreign origin with cookies.
    this.assertNotAuthRedirect(res);

    if (res.status === 429) {
      const error = new ConfluenceRequestError(
        res.status,
        `Rate limited by Confluence API after ${this.maxRetries} retries`,
        requestId,
      );
      logger.api("response", {
        requestId,
        status: res.status,
        statusText: "Too Many Requests",
        durationMs: Date.now() - startTime,
        error: error.message,
      });
      throw error;
    }

    const text = await res.text();
    this.emitTransport({
      type: "response",
      method,
      attempt,
      status: res.status,
      durationMs: Date.now() - attemptStartedAt,
      responseBytes: new TextEncoder().encode(text).byteLength,
    });
    let data: unknown = text;
    let isJson = false;
    if (text) {
      try {
        data = JSON.parse(text);
        isJson = true;
      } catch {
        data = text;
      }
    }

    if (!res.ok) {
      // Under a logBody policy, keep the raw response text OUT of the thrown
      // message too (it embeds full response bodies) — surface only status.
      const message = suppressBody
        ? `[response body omitted: logBody policy]`
        : typeof data === "string"
          ? data
          : JSON.stringify(data);
      const error = new ConfluenceRequestError(
        res.status,
        `Confluence API error (${res.status}): ${message}`,
        requestId,
      );
      logger.api("response", {
        requestId,
        status: res.status,
        statusText: res.statusText,
        body: suppressBody ? bodyMeta(text, res) : redactSensitive(data),
        durationMs: Date.now() - startTime,
        error: error.message,
      });
      throw error;
    }

    // Session auth: reject a 2xx that is a login page / error envelope, not a
    // real API payload (spec 003 §2.3). No-op for CLI/token auth.
    this.assertSessionJsonOk(text, data, isJson);

    // Log successful response
    logger.api("response", {
      requestId,
      status: res.status,
      statusText: res.statusText,
      body: suppressBody ? bodyMeta(text, res) : redactSensitive(data),
      durationMs: Date.now() - startTime,
    });

    return data;
  }

  /**
   * Request helper for v2 API endpoints.
   * v2 API uses /api/v2 below the resolved Confluence base.
   */
  private async requestV2(
    path: string,
    options: {
      method?: string;
      query?: Record<string, V2QueryValue>;
      body?: unknown;
      signal?: AbortSignal;
      /** Non-idempotent mutations must not be re-sent after an ambiguous server error. */
      retryServerErrors?: false;
      /** See {@link request}; body endpoints must use `"meta-only"`. */
      logBody?: false | "meta-only" | true;
    } = {}
  ): Promise<unknown> {
    const url = new URL(`${this.confluenceBaseUrl}/api/v2${path}`);
    if (options.query) {
      for (const [key, value] of Object.entries(options.query)) {
        if (value === undefined) continue;
        if (Array.isArray(value)) {
          for (const item of value) url.searchParams.append(key, String(item));
        } else {
          url.searchParams.set(key, String(value));
        }
      }
    }

    const logger = getLogger();
    const requestId = generateRequestId();
    const method = options.method ?? "GET";
    const startTime = Date.now();
    const suppressBody = options.logBody === false || options.logBody === "meta-only";
    const bodyMeta = (text: string, res: Response) => ({
      byteLength: text.length,
      contentType: res.headers.get("content-type") ?? undefined,
      requestId,
    });

    // Log request
    logger.api("request", {
      requestId,
      method,
      url: url.toString(),
      path,
      headers: redactSensitive({
        Authorization: this.authHeader,
        Accept: "application/json",
        "Content-Type": "application/json",
      }),
      body: suppressBody
        ? options.body
          ? "[request body omitted: logBody policy]"
          : undefined
        : options.body
          ? redactSensitive(options.body)
          : undefined,
    });

    const { res, attempt, startedAt: attemptStartedAt } = await this.fetchWithRetry(
      () =>
        this.countedFetch(url.toString(), this.applyFetchOptions({
          method,
          headers: {
            Authorization: this.authHeader,
            Accept: "application/json",
            "Content-Type": "application/json",
          },
          body: options.body ? JSON.stringify(options.body) : undefined,
          signal: options.signal,
        })),
      { method, signal: options.signal, retryServerErrors: options.retryServerErrors, emit: true }
    );

    // Session auth: classify an auth-redirect rather than follow it.
    this.assertNotAuthRedirect(res);

    if (res.status === 429) {
      const error = new ConfluenceV2RequestError(
        res.status,
        `Rate limited by Confluence API after ${this.maxRetries} retries`,
        undefined,
        requestId,
      );
      logger.api("response", {
        requestId,
        status: res.status,
        statusText: "Too Many Requests",
        durationMs: Date.now() - startTime,
        error: error.message,
      });
      throw error;
    }

    const text = await res.text();
    this.emitTransport({
      type: "response",
      method,
      attempt,
      status: res.status,
      durationMs: Date.now() - attemptStartedAt,
      responseBytes: new TextEncoder().encode(text).byteLength,
    });
    let data: unknown = text;
    let isJson = false;
    if (text) {
      try {
        data = JSON.parse(text);
        isJson = true;
      } catch {
        data = text;
      }
    }

    if (!res.ok) {
      const message = suppressBody
        ? "[response body omitted: logBody policy]"
        : typeof data === "string"
          ? data
          : JSON.stringify(data);
      const error = new ConfluenceV2RequestError(
        res.status,
        `Confluence API v2 error (${res.status}): ${message}`,
        classifyV2Failure(path, options.query, res.status, data),
        requestId,
      );
      logger.api("response", {
        requestId,
        status: res.status,
        statusText: res.statusText,
        body: suppressBody ? bodyMeta(text, res) : redactSensitive(data),
        durationMs: Date.now() - startTime,
        error: error.message,
      });
      throw error;
    }

    // Session auth: reject a 2xx login page / error envelope (spec 003 §2.3).
    this.assertSessionJsonOk(text, data, isJson);

    // Log successful response
    logger.api("response", {
      requestId,
      status: res.status,
      statusText: res.statusText,
      body: suppressBody ? bodyMeta(text, res) : redactSensitive(data),
      durationMs: Date.now() - startTime,
    });

    return data;
  }

  /**
   * Get the current authenticated user.
   * Useful for verifying authentication and connectivity.
   */
  async getCurrentUser(
    options: { signal?: AbortSignal } = {},
  ): Promise<{ accountId: string; displayName: string; email?: string }> {
    const data = (await this.request("/user/current", {
      signal: options.signal,
    })) as any;
    return {
      accountId: data.accountId,
      displayName: data.displayName,
      email: data.email,
    };
  }

  // ============ Cloud REST v2 content helpers ============
  //
  // Confluence Cloud answers the v1 content and space reads and writes with
  // 410 Gone, so on Cloud these helpers back the methods that used them.
  // Data Center has no v2 and keeps the v1 calls.

  /**
   * GET a page by id, or the blog post with that id when no page has it.
   * Without a `status` filter v2 also returns trashed content, which v1 did
   * not. Blog posts cannot be archived and answer `status=archived` with 400.
   */
  private async getContentV2(
    id: string,
    query: Record<string, V2QueryValue>,
    signal?: AbortSignal,
  ): Promise<any> {
    try {
      const page = (await this.requestV2(`/pages/${id}`, {
        query: { status: ["current", "archived"], ...query },
        signal,
        logBody: "meta-only",
      })) as any;
      return { ...page, type: "page" };
    } catch (error) {
      if (!isV2NotFound(error)) throw error;
      try {
        const post = (await this.requestV2(`/blogposts/${id}`, {
          query: { status: ["current"], ...query },
          signal,
          logBody: "meta-only",
        })) as any;
        return { ...post, type: "blogpost" };
      } catch (blogError) {
        throw isV2NotFound(blogError) ? error : blogError;
      }
    }
  }

  /** The key of a v2 `spaceId`, looked up once per client. */
  private spaceKeyFor(spaceId: unknown): Promise<string | undefined> {
    if (typeof spaceId !== "string" && typeof spaceId !== "number") return Promise.resolve(undefined);
    const id = String(spaceId);
    let lookup = this.spaceKeyCache.get(id);
    if (!lookup) {
      lookup = (this.requestV2(`/spaces/${encodeURIComponent(id)}`, { logBody: "meta-only" }) as Promise<any>)
        .then((data) => (typeof data?.key === "string" ? data.key : undefined));
      lookup.catch(() => this.spaceKeyCache.delete(id));
      this.spaceKeyCache.set(id, lookup);
    }
    return lookup;
  }

  private rememberSpace(space: Pick<ConfluenceSpace, "id" | "key">): void {
    if (space.id && space.key) this.spaceKeyCache.set(String(space.id), Promise.resolve(space.key));
  }

  /**
   * A page's ancestors, root first, with titles. v2 lists only ids and types,
   * so page titles come from one bulk read and other types from their own
   * endpoint. An ancestor the caller cannot read keeps an empty title.
   */
  private async getAncestorsV2(pageId: string, signal?: AbortSignal): Promise<{ id: string; title: string }[]> {
    const data = (await this.requestV2(`/pages/${pageId}/ancestors`, {
      query: { limit: 250 },
      signal,
      logBody: "meta-only",
    })) as any;
    const chain: { id: string; type: string }[] = (Array.isArray(data?.results) ? data.results : [])
      .filter((a: any) => typeof a?.id === "string" || typeof a?.id === "number")
      .map((a: any) => ({ id: String(a.id), type: typeof a.type === "string" ? a.type : "page" }));
    if (chain.length === 0) return [];
    const titles = new Map<string, string>();
    const pageIds = chain.filter((a) => a.type === "page").map((a) => a.id);
    if (pageIds.length > 0) {
      const pages = (await this.requestV2("/pages", {
        query: { id: pageIds.join(","), limit: 250 },
        signal,
        logBody: "meta-only",
      })) as any;
      for (const row of Array.isArray(pages?.results) ? pages.results : []) {
        if (typeof row?.title === "string") titles.set(String(row.id), row.title);
      }
    }
    await mapChunked(chain.filter((a) => a.type !== "page"), LOOKUP_CONCURRENCY, async (a) => {
      const collection = V2_ANCESTOR_COLLECTIONS[a.type];
      if (!collection) return;
      try {
        const row = (await this.requestV2(`/${collection}/${a.id}`, { signal, logBody: "meta-only" })) as any;
        if (typeof row?.title === "string") titles.set(a.id, row.title);
      } catch (error) {
        if (!(error instanceof ConfluenceV2RequestError && (error.status === 403 || error.status === 404))) throw error;
      }
    });
    return chain.map((a) => ({ id: a.id, title: titles.get(a.id) ?? "" }));
  }

  /** Ancestors of a page; a blog post (no page with the id) has none. */
  private getAncestorsOrNoneV2(id: string, signal?: AbortSignal): Promise<{ id: string; title: string }[]> {
    return this.getAncestorsV2(id, signal).catch((error) => {
      if (isV2NotFound(error)) return [];
      throw error;
    });
  }

  /** A v2 page or blog post as {@link ConfluencePage}; `ancestors` only when read. */
  private async parsePageV2(
    data: any,
    ancestors?: { id: string; title: string }[],
  ): Promise<ConfluencePage> {
    const spaceKey = await this.spaceKeyFor(data.spaceId);
    const parentId = typeof data.parentId === "string" || typeof data.parentId === "number"
      ? String(data.parentId)
      : null;
    return {
      id: data.id == null ? data.id : String(data.id),
      title: data.title,
      url: this.buildWebUrl(data._links?.webui),
      version: data.version?.number,
      ...(typeof data.version?.createdAt === "string" && Number.isFinite(Date.parse(data.version.createdAt))
        ? { lastModified: data.version.createdAt } : {}),
      spaceKey,
      parentId,
      ...(ancestors ? { ancestors } : {}),
      ...(typeof data.type === "string" ? { type: data.type } : {}),
    };
  }

  /** Read a page or blog post with its ancestors through v2. */
  private async readPageV2(
    id: string,
    query: Record<string, V2QueryValue>,
    signal?: AbortSignal,
  ): Promise<{ data: any; page: ConfluencePage }> {
    const [data, ancestors] = await Promise.all([
      this.getContentV2(id, query, signal),
      this.getAncestorsOrNoneV2(id, signal),
    ]);
    return { data, page: await this.parsePageV2(data, ancestors) };
  }

  async getPage(
    id: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<ConfluencePage & { storage: string }> {
    if (this.deploymentType === "cloud") {
      const { data, page } = await this.readPageV2(id, { "body-format": "storage" }, options.signal);
      return { ...page, storage: data.body?.storage?.value ?? "" };
    }
    const data = (await this.request(`/content/${id}`, {
      query: { expand: "body.storage,version,space,ancestors" },
      logBody: "meta-only",
      signal: options.signal,
    })) as any;

    return { ...this.parsePageMetadata(data), storage: data.body?.storage?.value ?? "" };
  }

  /** Confirm explicit trash status; absence alone is never proof. */
  async isPageTrashed(id: string, spaceKey: string): Promise<boolean> {
    if (!/^[0-9]+$/.test(id) || !spaceKey) throw new Error("Invalid trash confirmation identity");
    try {
      if (this.deploymentType === "cloud") {
        const space = await this.getSpace(spaceKey);
        const page = await this.requestV2(`/pages/${id}`, { query: { status: ["trashed"] }, logBody: "meta-only" }) as any;
        return page.id === id && page.status === "trashed" && /^[0-9]+$/.test(String(space.id)) && String(page.spaceId) === String(space.id);
      }
      const page = await this.request(`/content/${id}`, { query: { status: "trashed", expand: "space" }, logBody: "meta-only" }) as any;
      return page.id === id && page.status === "trashed" && page.space?.key === spaceKey;
    } catch (error) {
      if ((error instanceof ConfluenceRequestError || error instanceof ConfluenceV2RequestError) && error.status === 404) return false;
      throw error;
    }
  }

  /** Body-free identity/version lookup for stat and direct-id filesystem paths. */
  async getPageMetadata(
    id: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<ConfluencePage> {
    if (this.deploymentType === "cloud") return (await this.readPageV2(id, {}, options.signal)).page;
    const data = await this.request(`/content/${id}`, {
      query: { expand: "version,space,ancestors" },
      logBody: "meta-only",
      signal: options.signal,
    });
    return this.parsePageMetadata(data);
  }

  private parsePageMetadata(data: any): ConfluencePage {
    // Extract ancestors (array of {id, title} from root to parent)
    const ancestors = Array.isArray(data.ancestors)
      ? data.ancestors.map((a: any) => ({ id: a.id, title: a.title }))
      : [];

    // Parent is the last ancestor
    const parentId = ancestors.length > 0 ? ancestors[ancestors.length - 1].id : null;

    return {
      id: data.id,
      title: data.title,
      url: data._links?.base ? `${data._links.base}${data._links.webui}` : undefined,
      version: data.version?.number,
      ...(typeof data.version?.when === "string" && Number.isFinite(Date.parse(data.version.when))
        ? { lastModified: data.version.when } : {}),
      spaceKey: data.space?.key,
      parentId,
      ancestors,
      ...(typeof data.type === "string" ? { type: data.type } : {}),
    };
  }

  /**
   * Read one Cloud page's ADF body through REST v2.
   *
   * The body remains an opaque string. Structural ADF validation belongs to
   * the bounded decoder boundary, not to the HTTP client.
   */
  async getPageAdf(
    id: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<ConfluencePageAdf> {
    try {
      const data = await this.requestV2(`/pages/${id}`, {
        query: { "body-format": "atlas_doc_format" },
        signal: options.signal,
        logBody: "meta-only",
      });
      return parseConfluencePageAdf(data, id);
    } catch (error) {
      if (
        error instanceof ConfluenceV2RequestError &&
        error.classification === "adf-body-format-unsupported"
      ) {
        throw new ExportPageReadError(
          "adf-representation-unavailable",
          `Confluence does not expose atlas_doc_format for page reads at this site.`,
          id,
        );
      }
      throw error;
    }
  }

  /**
   * Read one exact, previously published Cloud page version as ADF.
   *
   * Uses the documented REST v2 `version` and `body-format` query parameters.
   * An omitted ADF response member is the documented representation-unavailable
   * case; malformed members and version mismatches remain hard failures.
   */
  async getPageAdfAtVersion(
    id: string,
    version: number,
    options: { signal?: AbortSignal } = {},
  ): Promise<ConfluencePageAdf> {
    requireRequestedPageVersion(id, version);
    try {
      const data = await this.requestV2(`/pages/${id}`, {
        query: {
          "body-format": "atlas_doc_format",
          version,
        },
        signal: options.signal,
        logBody: "meta-only",
      });
      const page = parseConfluencePageAdf(data, id, {
        missingRepresentationUnavailable: true,
      });
      if (page.version !== version) {
        throw new ExportPageReadError(
          "page-version-mismatch",
          `Confluence page ${id} returned ADF version ${page.version} when version ${version} was requested.`,
          id,
          version,
          page.version,
        );
      }
      return page;
    } catch (error) {
      if (
        error instanceof ConfluenceV2RequestError &&
        error.classification === "adf-body-format-unsupported"
      ) {
        throw new ExportPageReadError(
          "adf-representation-unavailable",
          `Confluence does not expose atlas_doc_format for page ${id} at version ${version}.`,
          id,
        );
      }
      throw error;
    }
  }

  /**
   * Fetch a single macro's server-side-rendered body via the v1 macro-body API
   * (spec 004, T1.10). Confluence renders the macro (including third-party apps
   * that declare an ADF export function) to HTML in the `export_view`
   * representation. Response content is not logged verbatim (`logBody`).
   *
   * @returns the rendered HTML, or `undefined` when the macro id is unknown.
   */
  async getMacroBodyByMacroId(
    pageId: string,
    version: number,
    macroId: string,
    options: { signal?: AbortSignal } = {}
  ): Promise<string | undefined> {
    const data = (await this.request(
      `/content/${pageId}/history/${version}/macro/id/${encodeURIComponent(macroId)}`,
      {
        query: { expand: "body" },
        logBody: "meta-only",
        signal: options.signal,
      }
    )) as any;
    // The v1 macro endpoint returns the macro's stored body; to obtain its
    // export_view HTML we round-trip it through convertToExportView.
    const body: string | undefined = data?.body ?? data?.value;
    if (typeof body !== "string" || body === "") return undefined;
    return this.convertToExportView(body, options);
  }

  /**
   * Convert a storage-format fragment to the `export_view` representation
   * (server-side rendered HTML) via the contentbody convert endpoint (spec 004,
   * T1.10). Response content is not logged verbatim (`logBody`).
   */
  async convertToExportView(
    storageFragment: string,
    options: { signal?: AbortSignal } = {}
  ): Promise<string | undefined> {
    const data = (await this.request(`/contentbody/convert/export_view`, {
      method: "POST",
      body: { value: storageFragment, representation: "storage" },
      logBody: "meta-only",
      signal: options.signal,
    })) as any;
    const html: unknown = data?.value;
    return typeof html === "string" && html !== "" ? html : undefined;
  }

  /**
   * Batch path (spec 004, T1.10): fetch the WHOLE page's `export_view` body
   * once and return a `data-macro-id` → rendered-HTML map, so N macros on a page
   * cost ONE request instead of N (rate-limit protection). Response content is
   * not logged verbatim (`logBody`).
   */
  async getExportViewMacros(
    pageId: string,
    options: { signal?: AbortSignal } = {}
  ): Promise<Map<string, string>> {
    const data = (this.deploymentType === "cloud"
      ? await this.getContentV2(pageId, { "body-format": "export_view" }, options.signal)
      : await this.request(`/content/${pageId}`, {
          query: { expand: "body.export_view,version" },
          logBody: "meta-only",
          signal: options.signal,
        })) as any;
    const html: string = data?.body?.export_view?.value ?? "";
    return extractMacroFragments(html);
  }

  /**
   * Get a page with metadata (history, labels, tiny URL, editor version).
   * Used for export workflows that need author/created/labels.
   */
  async getPageDetails(
    id: string,
    options: { signal?: AbortSignal } = {}
  ): Promise<ConfluencePageDetails> {
    if (this.deploymentType === "cloud") return this.getPageDetailsV2(id, options.signal);
    const data = (await this.request(`/content/${id}`, {
      query: {
        expand: [
          "body.storage",
          "version",
          "space",
          "ancestors",
          "history.lastUpdated",
          "history.createdBy",
          "history.createdDate",
          "metadata.labels",
          "metadata.properties.editor",
        ].join(","),
      },
      signal: options.signal,
      logBody: "meta-only",
    })) as any;

    // Extract ancestors (array of {id, title} from root to parent)
    const ancestors = Array.isArray(data.ancestors)
      ? data.ancestors.map((a: any) => ({ id: a.id, title: a.title }))
      : [];

    // Parent is the last ancestor
    const parentId = ancestors.length > 0 ? ancestors[ancestors.length - 1].id : null;

    // Extract labels from metadata
    const labels: string[] = [];
    if (data.metadata?.labels?.results) {
      for (const label of data.metadata.labels.results) {
        labels.push(label.name);
      }
    }

    // Extract editor version from metadata properties
    const editorProp = data.metadata?.properties?.editor?.value;
    const editorVersion: "v2" | "v1" | null =
      editorProp === "v2" ? "v2" : editorProp === "v1" ? "v1" : null;

    const parseUser = (user: any): ConfluenceUser | undefined => {
      if (!user) return undefined;
      return {
        accountId: user.accountId,
        displayName: user.displayName ?? user.publicName ?? "",
        email: user.email,
      };
    };

    const createdBy = parseUser(data.history?.createdBy);
    const modifiedBy = parseUser(data.history?.lastUpdated?.by ?? data.version?.by);
    const created = data.history?.createdDate;
    const modified = data.history?.lastUpdated?.when ?? data.version?.when;

    const base = data._links?.base;
    const webui = data._links?.webui;
    const tinyui = data._links?.tinyui;
    // Cloud names the relation `editui`, Data Center `edit`.
    const editui = data._links?.editui ?? data._links?.edit;

    return {
      id: data.id,
      title: data.title,
      url: base && webui ? `${base}${webui}` : undefined,
      tinyUrl: base && tinyui ? `${base}${tinyui}` : undefined,
      editUrl: base && editui ? `${base}${editui}` : undefined,
      version: data.version?.number,
      spaceKey: data.space?.key,
      parentId,
      ancestors,
      storage: data.body?.storage?.value ?? "",
      created,
      createdBy,
      modified,
      modifiedBy,
      labels,
      editorVersion,
    };
  }

  /**
   * {@link getPageDetails} on Cloud. v2 carries author account ids only, so
   * the creator and last editor are looked up by id.
   */
  private async getPageDetailsV2(id: string, signal?: AbortSignal): Promise<ConfluencePageDetails> {
    const { data, page } = await this.readPageV2(id, {
      "body-format": "storage",
      "include-labels": "true",
      "include-properties": "true",
      "include-version": "true",
    }, signal);
    const isPage = data.type === "page";

    let labels: string[] = (data.labels?.results ?? []).map((label: any) => label.name);
    if (isPage && data.labels?.meta?.hasMore) labels = (await this.getLabels(id)).map((label) => label.name);

    let editorProp = (data.properties?.results ?? []).find((p: any) => p?.key === "editor")?.value;
    if (editorProp === undefined && isPage && data.properties?.meta?.hasMore) {
      editorProp = (await this.getPageProperty(id, "editor"))?.value;
    }
    const editorVersion: "v2" | "v1" | null =
      editorProp === "v2" ? "v2" : editorProp === "v1" ? "v1" : null;

    const users = await this.usersById([data.authorId, data.version?.authorId], signal);
    const user = (accountId: unknown): ConfluenceUser | undefined => {
      if (typeof accountId !== "string" || !accountId) return undefined;
      const info = users.get(accountId);
      return {
        accountId,
        displayName: info?.displayName ?? "",
        ...(info?.email ? { email: info.email } : {}),
      };
    };

    const tinyui = data._links?.tinyui;
    const editui = data._links?.editui;
    return {
      ...page,
      tinyUrl: tinyui ? this.buildWebUrl(tinyui) : undefined,
      editUrl: editui ? this.buildWebUrl(editui) : undefined,
      storage: data.body?.storage?.value ?? "",
      created: data.createdAt,
      createdBy: user(data.authorId),
      modified: data.version?.createdAt,
      modifiedBy: user(data.version?.authorId),
      labels,
      editorVersion,
    };
  }

  /**
   * User info for each distinct account id. A user that cannot be looked up
   * maps to null: a missing display name must not fail the read it decorates.
   */
  private async usersById(ids: readonly unknown[], signal?: AbortSignal): Promise<Map<string, UserInfo | null>> {
    const accountIds = [...new Set(ids.filter((id): id is string => typeof id === "string" && id.length > 0))];
    const users = new Map<string, UserInfo | null>();
    await mapChunked(accountIds, LOOKUP_CONCURRENCY, async (id) => {
      try {
        users.set(id, await this.getUser(id, { signal }));
      } catch {
        signal?.throwIfAborted();
        users.set(id, null);
      }
    });
    return users;
  }

  /**
   * Read the version-bound source used by DOCX/PDF export.
   *
   * Cloud performs a correctness-first dual read: ADF is primary and the
   * existing Storage body remains a compatibility sidecar. Data Center never
   * probes the Cloud-only v2 representation.
   */
  async getExportPageDetails(
    id: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<ConfluenceExportPageDetails> {
    const storagePrimary = (
      details: ConfluencePageDetails,
      fallbackReason: ExportSourceFallbackReason,
    ): ConfluenceExportPageDetails => {
      const sourceVersion = requireStorageVersion(details, id);
      return {
        ...details,
        exportSource: {
          primary: { representation: "storage", value: details.storage },
          sourceVersion,
          fallbackReason,
        },
      };
    };

    if (this.deploymentType === "data-center") {
      const details = await this.getPageDetails(id, options);
      return storagePrimary(details, "data-center");
    }

    if (this.exportSourcePolicy === "storage-primary") {
      const details = await this.getPageDetails(id, options);
      return storagePrimary(details, "rollout-storage-primary");
    }

    if (ADF_UNAVAILABLE_ORIGINS.has(this.capabilityOrigin)) {
      const details = await this.getPageDetails(id, options);
      return storagePrimary(details, "adf-representation-unavailable");
    }

    const { controller, cleanup } = linkAbortSignal(options.signal);
    const readOptions = { signal: controller.signal };
    const storagePromise = this.getPageDetails(id, readOptions);
    const adfPromise = this.getPageAdf(id, readOptions);

    try {
      let details: ConfluencePageDetails;
      let adf: ConfluencePageAdf;
      try {
        [details, adf] = await Promise.all([storagePromise, adfPromise]);
      } catch (error) {
        if (
          error instanceof ExportPageReadError &&
          error.kind === "adf-representation-unavailable"
        ) {
          // Cache only after a successful page identity/permission read. A
          // concurrent 401/403/404 must never become a site capability fact.
          try {
            details = await storagePromise;
          } catch (storageError) {
            controller.abort(storageError);
            await Promise.allSettled([storagePromise, adfPromise]);
            throw storageError;
          }
          const result = storagePrimary(details, "adf-representation-unavailable");
          ADF_UNAVAILABLE_ORIGINS.add(this.capabilityOrigin);
          return result;
        }

        controller.abort(error);
        await Promise.allSettled([storagePromise, adfPromise]);
        throw error;
      }

      const storageVersion = requireStorageVersion(details, id);
      if (storageVersion !== adf.version) {
        throw new ExportPageReadError(
          "page-version-mismatch",
          `Confluence page ${id} changed while its export source was being read.`,
          id,
          storageVersion,
          adf.version,
        );
      }

      return {
        ...details,
        exportSource: {
          primary: adf.body,
          storageSidecar: details.storage,
          sourceVersion: adf.version,
        },
      };
    } finally {
      cleanup();
    }
  }

  /**
   * Read the version-bound export source and, only for ADF containing media
   * nodes, prefetch the v2 attachment `fileId` index required by the decoder.
   */
  async getExportPageDetailsWithMedia(
    id: string,
    options: {
      signal?: AbortSignal;
      maxAttachments?: number;
      maxInlineComments?: number;
    } = {},
  ): Promise<ConfluenceExportPageDetails> {
    const page = await this.getExportPageDetails(id, options);
    if (page.exportSource.primary.representation !== "atlas_doc_format") {
      return page;
    }
    const value = page.exportSource.primary.value;
    let requiredFileIds: string[];
    try {
      const validated = validateAdf(value);
      cacheValidatedAdfForSource(page.exportSource, validated);
      requiredFileIds = collectAdfMediaFileIds(validated);
    } catch (error) {
      if (error instanceof AdfValidationError) {
        // Preserve the established user-visible classification: the decoder
        // will revalidate this source and turn it into page-unreadable for a
        // partial tree export. Invalid ADF never triggers sidecar requests.
        return page;
      }
      throw error;
    }
    const mediaPromise = requiredFileIds.length > 0
      ? this.listPageAttachmentMedia(id, {
          requiredFileIds,
          ...(options.maxAttachments !== undefined
            ? { maxAttachments: options.maxAttachments }
            : {}),
          ...(options.signal ? { signal: options.signal } : {}),
        })
      : undefined;
    const commentsPromise = adfMayReferenceInlineComments(value)
      ? this.listPageInlineCommentsForExport(id, options)
      : undefined;
    if (!mediaPromise && !commentsPromise) return page;
    const [media, comments] = await Promise.all([mediaPromise, commentsPromise]);
    return {
      ...page,
      ...(media ? {
        mediaAttachments: media.attachments,
        mediaAttachmentsComplete: media.complete,
        mediaAttachmentsTermination: media.termination,
        unresolvedMediaFileIds: media.unresolvedRequiredFileIds,
      } : {}),
      ...(comments ? {
        inlineComments: comments.comments,
        inlineCommentsComplete: comments.complete,
      } : {}),
    };
  }

  /**
   * Get ancestors for a page (from root to parent).
   */
  async getAncestors(pageId: string): Promise<{ id: string; title: string }[]> {
    if (this.deploymentType === "cloud") return this.getAncestorsOrNoneV2(pageId);
    const data = (await this.request(`/content/${pageId}`, {
      query: { expand: "ancestors" },
    })) as any;

    return Array.isArray(data.ancestors)
      ? data.ancestors.map((a: any) => ({ id: a.id, title: a.title }))
      : [];
  }

  /**
   * Search Confluence content using CQL.
   *
   * GET /content/search
   *
   * @param cql - Confluence Query Language query string
   * @param options - Search options
   * @returns Search results with pagination info
   */
  async search(
    cql: string,
    options: {
      limit?: number;
      start?: number;
      excerpt?: boolean;
      /** Optimization: "minimal" only fetches id/title/space, "standard" adds version/dates/labels, "full" adds excerpt */
      detail?: "minimal" | "standard" | "full";
      /** Extra expansions appended to the detail level, e.g. `container`, `extensions.resolution`. */
      expand?: string[];
      signal?: AbortSignal;
    } = {}
  ): Promise<SearchResults> {
    const { limit = 25, start = 0, detail = "standard" } = options;
    const excerpt = options.excerpt ?? (detail === "full");

    // Build expand parameter based on detail level
    const expandParts: string[] = [];

    // Minimal: just space (for spaceKey)
    if (detail !== "minimal") {
      expandParts.push("version", "space");
    } else {
      expandParts.push("space");
    }

    // Standard: add history and labels
    if (detail === "standard" || detail === "full") {
      expandParts.push("history.lastUpdated", "history.createdBy", "history.createdDate", "metadata.labels");
    }
    expandParts.push(...(options.expand ?? []));

    const data = (await this.request("/content/search", {
      query: {
        cql,
        limit,
        start,
        expand: expandParts.join(","),
        excerpt: excerpt ? "indexed" : undefined,
      },
      signal: options.signal,
      logBody: "meta-only",
    })) as any;

    const results = Array.isArray(data.results) ? data.results : [];
    const nextLink = data._links?.next;

    return {
      results: results.map((item: any) => this.parseSearchResult(item)),
      start: data.start ?? start,
      limit: data.limit ?? limit,
      size: data.size ?? results.length,
      totalSize: data.totalSize,
      hasMore: !!nextLink || (data.start ?? 0) + (data.size ?? results.length) < (data.totalSize ?? 0),
      nextLink,
    };
  }

  /**
   * CQL search through `GET /rest/api/search` (the SEARCH endpoint), returning
   * the per-row detail a Confluence-list datasource table renders.
   *
   * Why a second search method rather than widening {@link search}: `search`
   * drives `GET /content/search`, and measurement against Confluence Cloud
   * (2026-07-21) showed that endpoint returns **no `excerpt`** — with
   * `excerpt=indexed` *and* with `excerpt=highlight` — and **no `totalSize`**.
   * The datasource table needs both (a `description` column, and a truncation
   * note that names how many rows matched, not just "100+"). `/search` returns
   * both plus owner and content status in the SAME response, so the whole
   * eight-column table costs one request instead of one-plus-N.
   *
   * `contentStatuses` is a REQUEST parameter, not a CQL fragment: `status =
   * "archived"` is a 400 on Cloud (measured), while `cqlcontext` carries the
   * filter correctly.
   */
  async searchDetailed(
    cql: string,
    options: {
      limit?: number;
      /** Follow a nextLink returned by this method. */
      cursor?: string;
      /** `current` / `archived` / `draft`; sent via `cqlcontext`. */
      contentStatuses?: string[];
      signal?: AbortSignal;
    } = {}
  ): Promise<ConfluenceDetailedSearchResults> {
    const { limit = 25, contentStatuses, signal } = options;
    let path = "/search";
    if (options.cursor) {
      const apiBase = new URL(`${this.confluenceBaseUrl}/rest/api/`);
      const cursor = options.cursor;
      const resolved = cursor.startsWith("/rest/api/")
        ? new URL(cursor.slice("/rest/api/".length), apiBase)
        : new URL(cursor, apiBase);
      if (resolved.origin.toLowerCase() !== this.capabilityOrigin ||
          resolved.pathname !== `${apiBase.pathname}search` || resolved.username || resolved.password) {
        throw new Error("Confluence detailed search cursor is outside the configured search endpoint.");
      }
      path = `/search${resolved.search}`;
    }
    const data = (await this.request(path, {
      query: options.cursor ? undefined : {
        cql,
        limit,
        expand: [
          "content.space",
          "content.version",
          "content.history.lastUpdated",
          "content.history.ownedBy",
          "content.metadata.labels",
        ].join(","),
        ...(contentStatuses && contentStatuses.length > 0
          ? { cqlcontext: JSON.stringify({ contentStatuses }) }
          : {}),
      },
      signal,
      logBody: "meta-only",
    })) as any;

    const base: string = data._links?.base ?? "";
    const results = Array.isArray(data.results) ? data.results : [];
    return {
      ...(typeof data._links?.next === "string" && data._links.next ? { nextLink: data._links.next } : {}),
      results: results.map((item: any) => this.parseSearchDetail(item, base)),
      ...(typeof data.totalSize === "number" ? { totalSize: data.totalSize } : {}),
    };
  }

  /** Map one `/search` result onto {@link ConfluenceSearchDetail}. */
  private parseSearchDetail(item: any, base: string): ConfluenceSearchDetail {
    const content = item.content ?? {};
    const labels: string[] = Array.isArray(content.metadata?.labels?.results)
      ? content.metadata.labels.results.map((l: any) => l.name).filter((n: unknown): n is string => typeof n === "string")
      : [];
    // `item.url` is site-relative (`/spaces/…`); `_links.base` is the wiki root.
    const relative: string | undefined = item.url ?? content._links?.webui;
    return {
      id: String(content.id ?? item.id ?? ""),
      // `item.title` may carry the search highlighter's markers; `content.title`
      // is the raw stored title, so prefer it and clean the fallback.
      title: typeof content.title === "string" ? content.title : cleanExcerpt(item.title ?? ""),
      ...(Number.isSafeInteger(content.version?.number) && content.version.number > 0 ? { version: content.version.number } : {}),
      ...(content.type ? { type: String(content.type) } : {}),
      ...(relative ? { url: base && relative.startsWith("/") ? `${base}${relative}` : relative } : {}),
      ...(content.space?.key ? { spaceKey: String(content.space.key) } : {}),
      ...(content.space?.name ? { spaceName: String(content.space.name) } : {}),
      ...(item.excerpt ? { excerpt: cleanExcerpt(String(item.excerpt)) } : {}),
      ...(content.history?.ownedBy?.displayName
        ? { ownedBy: String(content.history.ownedBy.displayName) }
        : {}),
      ...(content.history?.lastUpdated?.when
        ? { lastModified: String(content.history.lastUpdated.when) }
        : item.lastModified
          ? { lastModified: String(item.lastModified) }
          : {}),
      ...(labels.length > 0 ? { labels } : {}),
      ...(content.status ? { status: String(content.status) } : {}),
    };
  }

  /**
   * Search pages with automatic pagination.
   *
   * Paginates through all results using cursor-based pagination via _links.next.
   * Note: The start parameter is deprecated and ignored by Confluence Cloud.
   */
  async searchPages(
    cql: string,
    limit = 25,
    options: { signal?: AbortSignal; maxResults?: number } = {}
  ): Promise<ConfluenceSearchResult[]> {
    // Cursor pagination ends only on the ABSENCE of a next link — a short (or
    // even empty) page carrying a live `_links.next` is not the last page (see
    // drainPaginated). A silent early break here dropped later results, which
    // for label-filter lookups means an exclude match on a dropped page could
    // ship in the export uncaught (privacy/completeness bug). `limit` is the
    // page size; only an explicit `maxResults` caps the total.
    return drainPaginated<ConfluenceSearchResult>(
      async (token) => {
        const result =
          token === undefined
            ? await this.search(cql, { limit, signal: options.signal })
            : await this.searchByUrl(token, options.signal);
        return { items: result.results, next: result.nextLink };
      },
      { maxItems: options.maxResults }
    );
  }

  /**
   * Fetch one provider-issued next page for a previous `search()` call.
   *
   * The URL is accepted only when it resolves to this client's exact origin and
   * REST search path. Extension guests never receive this provider cursor; it
   * remains behind the run-local cursor vault.
   */
  async searchNextPage(
    providerCursor: string,
    options: { signal?: AbortSignal } = {}
  ): Promise<SearchResults> {
    return this.searchByUrl(providerCursor, options.signal);
  }

  /**
   * Look up pages by EXACT title through the DIRECT content endpoint
   * (`GET /content?type=page&title=…[&spaceKey=…]`), NOT the CQL search index.
   *
   * Why direct, not `search`/CQL: Confluence Cloud's search index lags page
   * creation by up to minutes, so a freshly created target (e.g. a CI pipeline
   * that creates a page then immediately exports a template that includes it by
   * title) comes back "not found" on the first try and only resolves on a later
   * retry. The `/content` endpoint reads the content store directly, so a page
   * is findable the moment it exists — the same reason spec 004's children macro
   * moved off CQL to the direct child-page endpoint (spec 005 D1).
   *
   * Titles are NOT unique (same title across spaces, or a bare-title lookup), so
   * this returns EVERY match; the caller sorts by id for deterministic
   * ambiguity handling. Paginated through the shared {@link drainPaginated}
   * driver (a title with many matches never silently truncates).
   */
  async findPagesByTitle(
    title: string,
    options: { spaceKey?: string; limit?: number; signal?: AbortSignal } = {}
  ): Promise<Array<{ id: string; title: string; spaceKey?: string }>> {
    const { spaceKey, limit = 25, signal } = options;
    if (this.deploymentType === "cloud") {
      // v2 `GET /pages?title=` reads the content store directly, like v1 `/content`.
      let spaceId: string | undefined;
      if (spaceKey) {
        try {
          spaceId = (await this.getSpace(spaceKey, { signal })).id;
        } catch (error) {
          if (isV2NotFound(error)) return [];
          throw error;
        }
      }
      return drainPaginated<{ id: string; title: string; spaceKey?: string }>(async (cursor) => {
        const data = (await this.requestV2("/pages", {
          query: { title, "space-id": spaceId, limit: Math.min(Math.max(limit, 1), 250), cursor },
          signal,
          logBody: "meta-only",
        })) as any;
        const results = Array.isArray(data.results) ? data.results : [];
        const items = await Promise.all(results.map(async (item: any) => ({
          id: String(item.id),
          title: item.title,
          spaceKey: spaceKey ?? (await this.spaceKeyFor(item.spaceId)),
        })));
        return { items, next: extractCursor(data._links?.next, this.confluenceBaseUrl) };
      });
    }
    const query: Record<string, string | number | undefined> = {
      type: "page",
      title,
      expand: "space",
      limit,
      ...(spaceKey ? { spaceKey } : {}),
    };
    return drainPaginated<{ id: string; title: string; spaceKey?: string }>(async (token) => {
      // First page uses the structured query; subsequent pages follow the
      // server's own `_links.next` path (its query already baked in).
      const data = (token === undefined
        ? await this.request("/content", { query, signal })
        : await this.request(this.v1NextPath(token), { signal })) as any;
      const results = Array.isArray(data.results) ? data.results : [];
      return {
        items: results.map((item: any) => ({
          id: item.id,
          title: item.title,
          spaceKey: item.space?.key,
        })),
        next: data._links?.next,
      };
    });
  }

  /**
   * The `request()` path for a v1 `_links.next` link.
   *
   * Confluence emits site-relative links (`/wiki/rest/api/...`),
   * product-relative links (`/rest/api/...`) and absolute URLs. A leading
   * slash normally resets the URL path, so the product-relative form is
   * resolved against the configured REST base explicitly. A link outside this
   * client's origin and REST base is refused.
   */
  private v1NextPath(link: string): string {
    const apiBase = new URL(`${this.confluenceBaseUrl}/rest/api/`);
    const resolved = link.startsWith("/rest/api/")
      ? new URL(link.slice("/rest/api/".length), apiBase)
      : new URL(link, apiBase);
    if (
      resolved.origin.toLowerCase() !== this.capabilityOrigin ||
      !resolved.pathname.startsWith(apiBase.pathname)
    ) {
      throw new Error("Confluence pagination link is outside the configured REST API.");
    }
    return `/${resolved.pathname.slice(apiBase.pathname.length)}${resolved.search}`;
  }

  /** Follow a pagination URL to get the next page of search results. */
  private async searchByUrl(url: string, signal?: AbortSignal): Promise<SearchResults> {
    const path = this.v1NextPath(url);
    const data = (await this.request(path, {
      signal,
      logBody: "meta-only",
    })) as any;
    const results = Array.isArray(data.results) ? data.results : [];
    const nextLink = data._links?.next;

    return {
      results: results.map((item: any) => this.parseSearchResult(item)),
      start: data.start ?? 0,
      limit: data.limit ?? results.length,
      size: data.size ?? results.length,
      totalSize: data.totalSize,
      hasMore: !!nextLink,
      nextLink,
    };
  }

  /**
   * Parse search result from API response.
   */
  private parseSearchResult(item: any): ConfluenceSearchResult {
    // Extract labels from metadata
    const labels: string[] = [];
    if (item.metadata?.labels?.results) {
      for (const label of item.metadata.labels.results) {
        labels.push(label.name);
      }
    }

    return {
      id: item.id,
      title: item.title,
      url: item._links?.base ? `${item._links.base}${item._links.webui}` : undefined,
      spaceKey: item.space?.key,
      spaceName: item.space?.name,
      version: item.version?.number,
      lastModified: item.history?.lastUpdated?.when,
      excerpt: item.excerpt,
      type: item.type,
      labels,
      creator: item.history?.createdBy?.displayName,
      created: item.history?.createdDate,
      ...optionalSearchFields(item),
    };
  }

  /**
   * Comments on a page with author display names. Each result has `creator`,
   * `creatorId`, `created`, `location` and, for inline comments,
   * `resolutionStatus`.
   *
   * Data Center: GET /content/{id}/child/comment?location=…&depth=all.
   * Cloud: GET /api/v2/pages/{id}/{inline|footer}-comments (top-level comments;
   * v2 lists replies separately). v2 names only the current version's author,
   * which stands in for the creator.
   */
  async listPageCommentsV1(
    pageId: string,
    options: { location: "inline" | "footer"; limit?: number; signal?: AbortSignal }
  ): Promise<ConfluenceSearchResult[]> {
    if (this.deploymentType === "cloud") {
      const data = (await this.requestV2(`/pages/${encodeURIComponent(pageId)}/${options.location}-comments`, {
        query: { limit: Math.min(Math.max(options.limit ?? 50, 1), 250) },
        signal: options.signal,
        logBody: "meta-only",
      })) as any;
      const results: any[] = Array.isArray(data.results) ? data.results : [];
      const users = await this.usersById(results.map((item) => item?.version?.authorId), options.signal);
      return results.map((item): ConfluenceSearchResult => {
        const authorId = typeof item.version?.authorId === "string" ? item.version.authorId : undefined;
        const name = authorId ? users.get(authorId)?.displayName ?? undefined : undefined;
        return {
          id: String(item.id),
          title: item.title,
          url: this.buildWebUrl(item._links?.webui),
          version: item.version?.number,
          lastModified: item.version?.createdAt,
          type: "comment",
          labels: [],
          created: item.version?.createdAt,
          ...(name ? { creator: name, lastModifiedBy: name } : {}),
          ...(authorId ? { creatorId: authorId, lastModifiedById: authorId } : {}),
          container: { id: String(item.pageId ?? pageId), type: "page" },
          location: options.location,
          ...(typeof item.resolutionStatus === "string" ? { resolutionStatus: item.resolutionStatus } : {}),
        };
      });
    }
    const data = (await this.request(`/content/${encodeURIComponent(pageId)}/child/comment`, {
      query: {
        location: options.location,
        depth: "all",
        limit: options.limit ?? 50,
        expand: "history,version,container,extensions.resolution",
      },
      signal: options.signal,
      logBody: "meta-only",
    })) as any;
    const results = Array.isArray(data.results) ? data.results : [];
    return results.map((item: any) => this.parseSearchResult(item));
  }

  async createPage(params: {
    spaceKey: string;
    title: string;
    storage: string;
    parentId?: string;
    /** Properties persisted in the initial content creation request. */
    properties?: Record<string, unknown>;
    /** Content type; blog posts have no parent. Default `page`. */
    type?: "page" | "blogpost";
    /** `draft` creates an unpublished draft (see publishDraft). Default `current`. */
    status?: "current" | "draft";
  }): Promise<ConfluencePage> {
    if (this.deploymentType === "cloud") return this.createContentV2(params);
    const body: any = {
      type: params.type ?? "page",
      ...(params.status ? { status: params.status } : {}),
      title: params.title,
      space: { key: params.spaceKey },
      body: {
        storage: {
          value: params.storage,
          representation: "storage",
        },
      },
    };

    // Add parent if specified
    if (params.parentId) {
      body.ancestors = [{ id: params.parentId }];
    }

    if (params.properties !== undefined) {
      body.metadata = { properties: Object.fromEntries(
        Object.entries(params.properties).map(([key, value]) => [key, { value }]),
      ) };
    }

    const data = (await this.request("/content", {
      method: "POST",
      retryServerErrors: false,
      body,
    })) as any;

    // Extract ancestors from response
    const ancestors = Array.isArray(data.ancestors)
      ? data.ancestors.map((a: any) => ({ id: a.id, title: a.title }))
      : [];
    const parentId = ancestors.length > 0 ? ancestors[ancestors.length - 1].id : null;

    return {
      id: data.id,
      title: data.title,
      url: data._links?.base ? `${data._links.base}${data._links.webui}` : undefined,
      version: data.version?.number,
      spaceKey: data.space?.key,
      parentId,
      ancestors,
      ...(typeof data.type === "string" ? { type: data.type } : {}),
    };
  }

  /**
   * {@link createPage} on Cloud: POST /api/v2/pages or /api/v2/blogposts.
   *
   * v1 created a page without a parent at the space root; v2 puts it under
   * the homepage unless `root-level=true`. v2 takes no properties in the
   * create body, so they are written right after the content exists.
   */
  private async createContentV2(params: Parameters<ConfluenceClient["createPage"]>[0]): Promise<ConfluencePage> {
    const type = params.type ?? "page";
    const collection = type === "blogpost" ? "blogposts" : "pages";
    const space = await this.getSpace(params.spaceKey);
    const parentId = type === "page" ? params.parentId : undefined;
    const data = (await this.requestV2(`/${collection}`, {
      method: "POST",
      retryServerErrors: false,
      query: type === "page" && !parentId ? { "root-level": "true" } : undefined,
      body: {
        spaceId: space.id,
        status: params.status ?? "current",
        title: params.title,
        ...(parentId ? { parentId } : {}),
        body: { representation: "storage", value: params.storage },
      },
      logBody: "meta-only",
    })) as any;
    const id = String(data.id);
    for (const [key, value] of Object.entries(params.properties ?? {})) {
      await this.requestV2(`/${collection}/${id}/properties`, {
        method: "POST",
        retryServerErrors: false,
        body: { key, value },
        logBody: "meta-only",
      });
    }
    const ancestors = parentId ? await this.getAncestorsOrNoneV2(id) : [];
    return this.parsePageV2({ ...data, type }, ancestors);
  }

  /**
   * REPLACE a page's restriction set (Cloud REST v1 PUT contract, proven in
   * specs/import-docx-mvp/EVIDENCE.md plan-005 probe). Unknown principals
   * fail the whole PUT with HTTP 400 before any state changes — callers can
   * treat a rejected principal as a clean preflight failure.
   */
  async setContentRestrictions(
    pageId: string,
    restrictions: {
      read?: { accountIds?: string[]; groupIds?: string[] };
      update?: { accountIds?: string[]; groupIds?: string[] };
    },
  ): Promise<void> {
    const operation = (op: "read" | "update", set?: { accountIds?: string[]; groupIds?: string[] }) =>
      set
        ? [
            {
              operation: op,
              restrictions: {
                user: (set.accountIds ?? []).map((accountId) => ({ type: "known", accountId })),
                group: (set.groupIds ?? []).map((id) => ({ type: "group", id })),
              },
            },
          ]
        : [];
    await this.request(`/content/${pageId}/restriction`, {
      method: "PUT",
      body: [...operation("read", restrictions.read), ...operation("update", restrictions.update)],
    });
  }

  /** Read back the page's user/group restriction sets by operation. */
  async getContentRestrictions(pageId: string): Promise<{
    read: { accountIds: string[]; groupIds: string[] };
    update: { accountIds: string[]; groupIds: string[] };
  }> {
    const data = (await this.request(`/content/${pageId}/restriction/byOperation`, {
      query: {
        expand:
          "read.restrictions.user,read.restrictions.group,update.restrictions.user,update.restrictions.group",
      },
    })) as any;
    const extract = (op: "read" | "update") => ({
      accountIds: (data?.[op]?.restrictions?.user?.results ?? [])
        .map((u: any) => u.accountId)
        .filter(Boolean),
      groupIds: (data?.[op]?.restrictions?.group?.results ?? [])
        .map((g: any) => g.id ?? g.name)
        .filter(Boolean),
    });
    return { read: extract("read"), update: extract("update") };
  }

  /** Create a v2 page content property (bounded metadata, not page body). */
  async createPageProperty(
    pageId: string,
    key: string,
    value: unknown,
  ): Promise<{ id: string; key: string; version: number }> {
    const data = (await this.requestV2(`/pages/${pageId}/properties`, {
      method: "POST",
      retryServerErrors: false,
      body: { key, value },
      logBody: "meta-only",
    })) as any;
    return { id: String(data.id), key: data.key, version: data.version?.number ?? 1 };
  }

  /** Read a page property by key on Cloud or Data Center; undefined when absent. */
  async getPagePropertyByKey(pageId: string, key: string): Promise<unknown | undefined> {
    if (!/^[0-9]+$/.test(pageId) || !key || key === "." || key === "..") throw new Error("Invalid page property identity");
    if (this.deploymentType === "data-center") {
      try {
        const data = await this.request(`/content/${pageId}/property/${encodeURIComponent(key)}`, { logBody: "meta-only" });
        return isRecord(data) && data.key === key ? data.value : undefined;
      } catch (error) {
        if (error instanceof ConfluenceRequestError && error.status === 404) return undefined;
        throw error;
      }
    }
    return (await this.getPageProperty(pageId, key))?.value;
  }

  /** Read a v2 page property with its identity/version; undefined when absent. */
  async getPageProperty(
    pageId: string,
    key: string,
  ): Promise<{ id: string; version: number; value: unknown } | undefined> {
    const data = (await this.requestV2(`/pages/${pageId}/properties`, {
      query: { key },
      logBody: "meta-only",
    })) as any;
    const hit = (data?.results ?? []).find((r: any) => r.key === key);
    if (!hit) return undefined;
    return { id: String(hit.id), version: hit.version?.number ?? 1, value: hit.value };
  }

  /** Create or update a v2 page property (upsert by key). */
  async upsertPageProperty(pageId: string, key: string, value: unknown): Promise<void> {
    const existing = await this.getPageProperty(pageId, key);
    if (!existing) {
      await this.createPageProperty(pageId, key, value);
      return;
    }
    await this.requestV2(`/pages/${pageId}/properties/${existing.id}`, {
      method: "PUT",
      body: { key, value, version: { number: existing.version + 1 } },
      logBody: "meta-only",
    });
  }

  /** Every content property of a page, by key (v1 on Data Center, v2 on Cloud). */
  async listPageProperties(pageId: string, options: { signal?: AbortSignal } = {}): Promise<Record<string, unknown>> {
    if (!/^[0-9]+$/.test(pageId)) throw new Error("Invalid page id");
    const items =
      this.deploymentType === "data-center"
        ? await drainPaginated<{ key: string; value: unknown }>(async (token) => {
            const data = (await (token === undefined
              ? this.request(`/content/${pageId}/property`, { query: { limit: 100 }, logBody: "meta-only", signal: options.signal })
              : this.request(this.v1NextPath(token), { logBody: "meta-only", signal: options.signal }))) as any;
            return { items: (data?.results ?? []).map((r: any) => ({ key: r.key, value: r.value })), next: data?._links?.next };
          })
        : await drainPaginated<{ key: string; value: unknown }>(async (cursor) => {
            const data = (await this.requestV2(`/pages/${pageId}/properties`, {
              query: { limit: 250, ...(cursor ? { cursor } : {}) },
              logBody: "meta-only",
              signal: options.signal,
            })) as any;
            const next = typeof data?._links?.next === "string" ? new URL(data._links.next, "https://x").searchParams.get("cursor") ?? undefined : undefined;
            return { items: (data?.results ?? []).map((r: any) => ({ key: r.key, value: r.value })), next };
          });
    return Object.fromEntries(items.map((p) => [p.key, p.value]));
  }

  /** Deletes a page property by key; a key the page does not have is already deleted. */
  async deletePageProperty(pageId: string, key: string): Promise<void> {
    if (!/^[0-9]+$/.test(pageId) || !key || key === "." || key === "..") throw new Error("Invalid page property identity");
    if (this.deploymentType === "data-center") {
      try {
        await this.request(`/content/${pageId}/property/${encodeURIComponent(key)}`, { method: "DELETE", logBody: "meta-only" });
      } catch (error) {
        if (!(error instanceof ConfluenceRequestError && error.status === 404)) throw error;
      }
      return;
    }
    const existing = await this.getPageProperty(pageId, key);
    if (existing) await this.requestV2(`/pages/${pageId}/properties/${existing.id}`, { method: "DELETE", logBody: "meta-only" });
  }

  /** Creates a blog post in a space (v2 on Cloud, v1 on Data Center). */
  async createBlogPost(params: { spaceKey: string; title: string; storage: string }): Promise<{ id: string; version: number }> {
    if (this.deploymentType === "cloud") {
      const post = await this.createContentV2({ ...params, type: "blogpost" });
      return { id: post.id, version: post.version ?? 1 };
    }
    const data = (await this.request("/content", {
      method: "POST",
      body: {
        type: "blogpost",
        title: params.title,
        space: { key: params.spaceKey },
        body: { storage: { value: params.storage, representation: "storage" } },
      },
      retryServerErrors: false,
      logBody: "meta-only",
    })) as any;
    return { id: String(data.id), version: data.version?.number ?? 1 };
  }

  /**
   * Create a page with an atlas_doc_format (ADF) body via REST v2.
   *
   * Cloud-only: REST v2 and ADF are not part of the supported Data Center
   * contract (import plan §2.1); callers gate on deployment type first.
   * The ADF value is serialized here so callers hand over a structured
   * document, never a pre-encoded string.
   */
  async createPageAdf(params: {
    spaceId: string;
    title: string;
    adf: unknown;
    parentId?: string;
  }): Promise<ConfluencePage> {
    const data = (await this.requestV2(`/pages`, {
      method: "POST",
      retryServerErrors: false,
      body: {
        spaceId: params.spaceId,
        status: "current",
        title: params.title,
        ...(params.parentId ? { parentId: params.parentId } : {}),
        body: {
          representation: "atlas_doc_format",
          value: JSON.stringify(params.adf),
        },
      },
      logBody: "meta-only",
    })) as any;

    return {
      id: String(data.id),
      title: data.title,
      url: this.buildWebUrl(data._links?.webui),
      version: data.version?.number,
      parentId: data.parentId ? String(data.parentId) : null,
    };
  }

  /**
   * Replace a page body with an atlas_doc_format (ADF) document via REST v2.
   *
   * Cloud-only, same contract note as {@link createPageAdf}. `version` is the
   * NEW version number the caller commits to (current + 1), which makes the
   * lost-update guard explicit at the call site.
   */
  async updatePageAdf(params: {
    id: string;
    title: string;
    adf: unknown;
    version: number;
  }): Promise<ConfluencePage> {
    const data = (await this.requestV2(`/pages/${params.id}`, {
      method: "PUT",
      body: {
        id: params.id,
        status: "current",
        title: params.title,
        body: {
          representation: "atlas_doc_format",
          value: JSON.stringify(params.adf),
        },
        version: { number: params.version },
      },
      logBody: "meta-only",
    })) as any;

    return {
      id: String(data.id),
      title: data.title,
      url: this.buildWebUrl(data._links?.webui),
      version: data.version?.number,
      parentId: data.parentId ? String(data.parentId) : null,
    };
  }

  async updatePage(params: {
    id: string;
    title: string;
    storage: string;
    version: number;
    /** Must match the existing content type (Confluence rejects a mismatch). Default `page`. */
    type?: string;
  }): Promise<ConfluencePage> {
    if (this.deploymentType === "cloud") {
      const type = params.type ?? "page";
      const data = (await this.requestV2(`/${type === "blogpost" ? "blogposts" : "pages"}/${params.id}`, {
        method: "PUT",
        body: {
          id: params.id,
          status: "current",
          title: params.title,
          version: { number: params.version },
          body: { representation: "storage", value: params.storage },
        },
        logBody: "meta-only",
      })) as any;
      return this.parsePageV2({ ...data, type });
    }
    const data = (await this.request(`/content/${params.id}`, {
      method: "PUT",
      body: {
        id: params.id,
        type: params.type ?? "page",
        title: params.title,
        version: { number: params.version },
        body: {
          storage: {
            value: params.storage,
            representation: "storage",
          },
        },
      },
    })) as any;
    return {
      id: data.id,
      title: data.title,
      url: data._links?.base ? `${data._links.base}${data._links.webui}` : undefined,
      version: data.version?.number,
      spaceKey: data.space?.key,
      ...(typeof data.type === "string" ? { type: data.type } : {}),
    };
  }

  /**
   * Publish a draft created with `createPage({ status: "draft" })`. Confluence
   * keeps restrictions set on the draft, so restrict-then-publish never exposes
   * the content. The publish PUT requires the space key and version 1.
   */
  async publishDraft(params: {
    id: string;
    type: "page" | "blogpost";
    spaceKey: string;
    title: string;
    storage: string;
  }): Promise<ConfluencePage> {
    if (this.deploymentType === "cloud") {
      const space = await this.getSpace(params.spaceKey);
      const data = (await this.requestV2(`/${params.type === "blogpost" ? "blogposts" : "pages"}/${params.id}`, {
        method: "PUT",
        body: {
          id: params.id,
          status: "current",
          title: params.title,
          spaceId: space.id,
          version: { number: 1 },
          body: { representation: "storage", value: params.storage },
        },
        logBody: "meta-only",
      })) as any;
      const ancestors = params.type === "page" ? await this.getAncestorsOrNoneV2(params.id) : [];
      return this.parsePageV2({ ...data, type: params.type }, ancestors);
    }
    const data = (await this.request(`/content/${params.id}`, {
      method: "PUT",
      query: { status: "draft" },
      body: {
        id: params.id,
        type: params.type,
        status: "current",
        title: params.title,
        space: { key: params.spaceKey },
        version: { number: 1 },
        body: { storage: { value: params.storage, representation: "storage" } },
      },
    })) as any;
    return this.parsePageMetadata(data);
  }

  /**
   * Move a page to a new parent.
   *
   * Cloud: PUT /content/{id}/move/append/{parentId}, which Cloud still serves
   * and which, unlike a v2 page PUT, needs no body.
   * Data Center: PUT /content/{id} with new ancestors array
   */
  async movePage(pageId: string, newParentId: string): Promise<ConfluencePage> {
    if (this.deploymentType === "cloud") return this.movePageToPosition(pageId, "append", newParentId);
    // Get current page to preserve title and get version
    const current = await this.getPage(pageId);

    const data = (await this.request(`/content/${pageId}`, {
      method: "PUT",
      body: {
        id: pageId,
        type: "page",
        title: current.title,
        version: { number: (current.version ?? 1) + 1 },
        ancestors: [{ id: newParentId }],
      },
    })) as any;

    // Parse response like updatePage
    const ancestors = Array.isArray(data.ancestors)
      ? data.ancestors.map((a: any) => ({ id: a.id, title: a.title }))
      : [];
    const parentId = ancestors.length > 0 ? ancestors[ancestors.length - 1].id : null;

    return {
      id: data.id,
      title: data.title,
      url: data._links?.base ? `${data._links.base}${data._links.webui}` : undefined,
      version: data.version?.number,
      spaceKey: data.space?.key,
      parentId,
      ancestors,
    };
  }

  /**
   * Move page to position relative to a sibling or parent.
   *
   * PUT /content/{id}/move/{position}/{targetId}
   *
   * @param position - "before" | "after" (sibling) or "append" (child of target)
   */
  async movePageToPosition(
    pageId: string,
    position: "before" | "after" | "append",
    targetId: string
  ): Promise<ConfluencePage> {
    // The move endpoint returns a minimal response, so we call it then fetch the page
    await this.request(
      `/content/${pageId}/move/${position}/${targetId}`,
      { method: "PUT" }
    );

    // Fetch the updated page to get full details
    return this.getPage(pageId);
  }

  /**
   * Get direct child pages with position information for ordering.
   *
   * Uses cursor-based pagination via _links.next (start parameter is deprecated).
   * GET /content/{id}/child/page?expand=extensions.position,version
   */
  async getChildrenWithPosition(
    parentId: string,
    options: { limit?: number; signal?: AbortSignal } = {}
  ): Promise<Array<ConfluencePage & { position: number | null }>> {
    const { limit = 100 } = options;

    if (this.deploymentType === "cloud") {
      // Each child's ancestors are the parent's ancestors plus the parent.
      const [children, parent] = await Promise.all([
        this.getPageDirectChildren(parentId, { limit: Math.min(limit, 250), signal: options.signal }),
        this.readPageV2(parentId, {}, options.signal),
      ]);
      const ancestors = [...(parent.page.ancestors ?? []), { id: parent.page.id, title: parent.page.title }];
      const spaceKey = parent.page.spaceKey;
      const pages = children.filter((child) => child.type === "page");
      const versions = pages.length > 0
        ? await this.getPageVersions(pages.map((child) => child.id), options)
        : new Map<string, PageChangeInfo>();
      return sortByPosition(pages.map((child) => ({
        id: child.id,
        title: child.title,
        url: child.url,
        version: versions.get(child.id)?.version,
        spaceKey,
        parentId,
        ancestors,
        position: child.position ?? null,
      })));
    }

    // Pagination ends only on the absence of `_links.next`; a short page that
    // still carries a next link is NOT the last page (see drainPaginated). The
    // previous `results.length < limit` early break silently truncated trees.
    const results = await drainPaginated<ConfluencePage & { position: number | null }>(
      async (token) => {
        const data: any =
          token === undefined
            ? await this.request(
                `/content/${parentId}/child/page?expand=extensions.position,version,ancestors&limit=${limit}`,
                { signal: options.signal, logBody: "meta-only" }
              )
            : await this.request(this.v1NextPath(token), {
                signal: options.signal,
                logBody: "meta-only",
              });

        const items = (Array.isArray(data.results) ? data.results : []).map((item: any) => {
          const ancestors = Array.isArray(item.ancestors)
            ? item.ancestors.map((a: any) => ({ id: a.id, title: a.title }))
            : [];
          return {
            id: item.id,
            title: item.title,
            url: item._links?.base ? `${item._links.base}${item._links.webui}` : undefined,
            version: item.version?.number,
            spaceKey: item.space?.key,
            parentId,
            ancestors,
            position: item.extensions?.position ?? null,
          };
        });
        return { items, next: data._links?.next };
      }
    );

    return sortByPosition(results);
  }

  /**
   * Copy/duplicate a page.
   *
   * Fetches source page and creates a new page with same content.
   */
  async copyPage(params: {
    sourceId: string;
    targetSpaceKey?: string;
    newTitle?: string;
    parentId?: string;
  }): Promise<ConfluencePage> {
    // Fetch source page with full content
    const source = await this.getPage(params.sourceId);

    // Create new page with same content
    return this.createPage({
      spaceKey: params.targetSpaceKey ?? source.spaceKey!,
      title: params.newTitle ?? `Copy of ${source.title}`,
      storage: source.storage!,
      parentId: params.parentId ?? source.parentId ?? undefined,
    });
  }

  /**
   * Get direct child pages of a parent page.
   *
   * Uses CQL parent= for direct children only (not recursive).
   */
  async getChildren(
    pageId: string,
    options: { limit?: number } = {}
  ): Promise<ConfluenceSearchResult[]> {
    const { limit = 100 } = options;
    const cql = `parent=${pageId} AND type=page`;
    return this.searchPages(cql, limit);
  }

  /**
   * Get all direct children of a page (including folders, whiteboards, etc.).
   *
   * GET /api/v2/pages/{id}/direct-children
   *
   * Unlike getChildren(), this returns ALL content types, not just pages.
   * Useful for detecting folders nested under pages.
   */
  async getPageDirectChildren(
    pageId: string,
    options: { limit?: number; signal?: AbortSignal } = {}
  ): Promise<FolderChild[]> {
    const { limit = 100 } = options;

    // Cursor pagination ends only on the absence of a next cursor; a short page
    // carrying a live next link is NOT the last page (see drainPaginated).
    return drainPaginated<FolderChild>(async (cursor) => {
      const query: Record<string, string | number | undefined> = { limit };
      if (cursor) query.cursor = cursor;

      const data = (await this.requestV2(`/pages/${pageId}/direct-children`, {
        query,
        signal: options.signal,
        logBody: "meta-only",
      })) as any;

      const results = Array.isArray(data.results) ? data.results : [];
      const items: FolderChild[] = results.map((item: any) => ({
        id: item.id,
        title: item.title,
        // Preserve the raw type (open union): whiteboards/databases/embeds must
        // NOT be widened into "page" — the caller maps them to "unsupported".
        type: item.type,
        ...(typeof item.status === "string" ? { status: item.status } : {}),
        spaceId: item.spaceId,
        parentId: pageId,
        position: typeof item.childPosition === "number" ? item.childPosition : null,
        url: this.buildWebUrl(item._links?.webui),
      }));

      return { items, next: extractCursor(data._links?.next, this.confluenceBaseUrl) };
    });
  }

  /** Space-root pages, without bodies or a scan of the homepage tree (v2 on Cloud, v1 `depth=root` on Data Center). */
  async getSpaceRootPages(space: Pick<ConfluenceSpace, "id" | "key">, options: { signal?: AbortSignal } = {}): Promise<ConfluencePage[]> {
    if (this.deploymentType !== "cloud") {
      const spaceKey = space.key;
      return drainPaginated<ConfluencePage>(async (token) => {
        const data: any = await this.request(
          token === undefined
            ? `/space/${encodeURIComponent(spaceKey)}/content/page?depth=root&expand=version&limit=100`
            : this.v1NextPath(token),
          { signal: options.signal, logBody: "meta-only" }
        );
        if (!Array.isArray(data.results)) throw new Error("Invalid space-root page response");
        const items = data.results.map((item: any): ConfluencePage => ({
          id: String(item.id), title: item.title, spaceKey, parentId: null, version: item.version?.number,
          url: item._links?.webui ? this.buildWebUrl(item._links.webui) : undefined,
        }));
        return { items, next: data._links?.next };
      });
    }
    if (!/^[0-9]+$/.test(String(space.id))) throw new Error("Invalid root-listing space ID");
    const spaceKey = space.key;
    const seen = new Set<string>();
    return drainPaginated<ConfluencePage>(async cursor => {
      const data = await this.requestV2(`/spaces/${space.id}/pages`, {
        query: { depth: "root", status: "current", limit: 250, cursor },
        signal: options.signal, logBody: "meta-only",
      }) as any;
      if (!Array.isArray(data.results)) throw new Error("Invalid space-root page response");
      const items = data.results.map((item: any): ConfluencePage => {
        if (typeof item.id !== "string" || !/^[0-9]+$/.test(item.id) || typeof item.title !== "string" ||
            String(item.spaceId) !== String(space.id) || (item.parentId !== null && item.parentId !== undefined) ||
            seen.has(item.id) || (item.status !== undefined && item.status !== "current")) {
          throw new Error("Invalid space-root page identity or parent");
        }
        seen.add(item.id);
        return { id: item.id, title: item.title, spaceKey, parentId: null,
          version: item.version?.number, lastModified: item.version?.createdAt,
          url: this.buildWebUrl(item._links?.webui) };
      });
      return { items, next: extractCursor(data._links?.next, this.confluenceBaseUrl) };
    });
  }

  /**
   * Get mixed direct descendants of a Cloud page through the descendants API.
   *
   * `depth=1` is intentionally fixed by the tree adapter: deeper descendants
   * are walked recursively so folder/page ordering and cycle guards stay owned
   * by one traversal implementation.
   *
   * GET /api/v2/pages/{id}/descendants?depth=1
   */
  async getPageDescendants(
    pageId: string,
    options: { depth?: number; limit?: number; signal?: AbortSignal } = {}
  ): Promise<FolderChild[]> {
    const { depth = 1, limit = 100 } = options;
    if (!Number.isSafeInteger(depth) || depth !== 1) {
      throw new RangeError("Page descendant traversal depth must be exactly 1.");
    }

    return drainPaginated<FolderChild>(async (cursor) => {
      const query: Record<string, string | number | undefined> = { depth, limit };
      if (cursor) query.cursor = cursor;

      const data = (await this.requestV2(`/pages/${pageId}/descendants`, {
        query,
        signal: options.signal,
        logBody: "meta-only",
      })) as any;
      const results = Array.isArray(data.results) ? data.results : [];
      const items: FolderChild[] = results.map((item: any) => ({
        id: item.id,
        title: item.title,
        type: item.type,
        ...(typeof item.status === "string" ? { status: item.status } : {}),
        spaceId: item.spaceId,
        parentId: item.parentId ?? pageId,
        position: typeof item.childPosition === "number" ? item.childPosition : null,
        url: this.buildWebUrl(item._links?.webui),
      }));
      return { items, next: extractCursor(data._links?.next, this.confluenceBaseUrl) };
    });
  }

  /**
   * Delete a page (or blog post): moves it to the trash.
   *
   * Cloud: DELETE /api/v2/pages/{id}, else /api/v2/blogposts/{id}.
   * Data Center: DELETE /content/{id}
   */
  async deletePage(pageId: string): Promise<void> {
    if (this.deploymentType === "cloud") {
      try {
        await this.requestV2(`/pages/${pageId}`, { method: "DELETE" });
      } catch (error) {
        if (!isV2NotFound(error)) throw error;
        try {
          await this.requestV2(`/blogposts/${pageId}`, { method: "DELETE" });
        } catch (blogError) {
          throw isV2NotFound(blogError) ? error : blogError;
        }
      }
      return;
    }
    await this.request(`/content/${pageId}`, {
      method: "DELETE",
    });
  }

  /**
   * Archive a page. Confluence archives in the background, so the page may
   * still read as current for a moment.
   *
   * POST /content/archive
   */
  async archivePage(pageId: string): Promise<ConfluencePage> {
    const current = await this.getPage(pageId);
    // A content PUT with status "archived" is accepted and ignored by Cloud;
    // archiving is its own (asynchronous) operation.
    await this.request(`/content/archive`, {
      method: "POST",
      body: { pages: [{ id: pageId }] },
      retryServerErrors: false,
    });
    return { id: current.id, title: current.title, url: current.url, version: current.version, spaceKey: current.spaceKey };
  }

  /**
   * Execute a bulk operation on multiple pages with concurrency control.
   *
   * @param pageIds - List of page IDs to operate on
   * @param operation - Function to execute for each page
   * @param options - Options including concurrency limit and progress callback
   * @returns Summary of results including successes and failures
   */
  async bulkOperation<T>(
    pageIds: string[],
    operation: (pageId: string) => Promise<T>,
    options: {
      concurrency?: number;
      onProgress?: (done: number, total: number) => void;
    } = {}
  ): Promise<BulkOperationResult> {
    const { concurrency = 5, onProgress } = options;
    const result: BulkOperationResult = {
      total: pageIds.length,
      successful: 0,
      failed: 0,
      errors: [],
    };

    let completed = 0;

    for (let i = 0; i < pageIds.length; i += concurrency) {
      const chunk = pageIds.slice(i, i + concurrency);
      const promises = chunk.map(async (pageId) => {
        try {
          await operation(pageId);
          result.successful++;
        } catch (err) {
          result.failed++;
          result.errors.push({
            pageId,
            error: err instanceof Error ? err.message : String(err),
          });
        } finally {
          completed++;
          onProgress?.(completed, pageIds.length);
        }
      });

      await Promise.all(promises);
    }

    return result;
  }

  // ============ Space Operations ============

  /**
   * Create a new Confluence space.
   */
  async createSpace(params: {
    key: string;
    name: string;
    description?: string;
  }): Promise<ConfluenceSpace> {
    const data = (await this.request("/space", {
      method: "POST",
      retryServerErrors: false,
      body: {
        key: params.key,
        name: params.name,
        description: params.description
          ? {
              plain: {
                value: params.description,
                representation: "plain",
              },
            }
          : undefined,
      },
    })) as any;
    return {
      id: data.id,
      key: data.key,
      name: data.name,
      type: data.type ?? "global",
      url: data._links?.base ? `${data._links.base}${data._links.webui}` : undefined,
    };
  }

  /**
   * List all spaces.
   */
  async listSpaces(limit = 25, options: { start?: number; type?: "global" | "personal"; signal?: AbortSignal } = {}): Promise<ConfluenceSpace[]> {
    if (this.deploymentType === "cloud") {
      // v2 pages by cursor, so `start` is emulated by reading past it.
      const start = Math.max(options.start ?? 0, 0);
      const wanted = start + limit;
      const spaces: ConfluenceSpace[] = [];
      let cursor: string | undefined;
      do {
        const data = (await this.requestV2("/spaces", {
          query: { limit: Math.min(Math.max(wanted - spaces.length, 1), 250), cursor, type: options.type },
          signal: options.signal,
          logBody: "meta-only",
        })) as any;
        for (const item of Array.isArray(data?.results) ? data.results : []) {
          const space = this.parseSpaceV2(item);
          if (space) spaces.push(space);
        }
        cursor = extractCursor(data?._links?.next, `${this.confluenceBaseUrl}/api/v2/spaces`);
      } while (cursor && spaces.length < wanted);
      return spaces.slice(start, wanted);
    }
    const data = (await this.request("/space", {
      query: { limit, ...(options.start ? { start: options.start } : {}), ...(options.type ? { type: options.type } : {}) },
      signal: options.signal,
    })) as any;
    const results = Array.isArray(data.results) ? data.results : [];
    return results.map((item: any) => ({
      id: item.id,
      key: item.key,
      name: item.name,
      type: item.type ?? "global",
      url: item._links?.base ? `${item._links.base}${item._links.webui}` : undefined,
    }));
  }

  /**
   * List one bounded page of spaces using Confluence's cursor-paginated v2 API.
   *
   * This deliberately does not drain pagination. Callers such as the research
   * scope broker own the page/cursor budget and keep the provider cursor opaque.
   */
  async listSpacesV2(
    options: {
      limit?: number;
      cursor?: string;
      status?: "current" | "archived";
      keys?: readonly string[];
      signal?: AbortSignal;
    } = {},
  ): Promise<ConfluenceSpacePageV2> {
    const requestedLimit = options.limit ?? 25;
    const limit = Math.min(Math.max(Math.trunc(requestedLimit), 1), 250);
    const data = (await this.requestV2("/spaces", {
      query: { limit, cursor: options.cursor, status: options.status, keys: options.keys },
      signal: options.signal,
      logBody: "meta-only",
    })) as any;
    const results = Array.isArray(data?.results) ? data.results : [];
    const spaces = results.flatMap((item: any): ConfluenceSpace[] => {
      const space = this.parseSpaceV2(item);
      return space ? [space] : [];
    });
    const nextLink = typeof data?._links?.next === "string" ? data._links.next : undefined;
    return {
      spaces,
      nextCursor: extractCursor(nextLink, `${this.confluenceBaseUrl}/api/v2/spaces`),
    };
  }

  /** A v2 space; undefined when id, key or name is missing. */
  private parseSpaceV2(item: any): ConfluenceSpace | undefined {
    if (!item || typeof item !== "object") return undefined;
    const id = typeof item.id === "string" ? item.id : undefined;
    const key = typeof item.key === "string" ? item.key : undefined;
    const name = typeof item.name === "string" ? item.name : undefined;
    if (!id || !key || !name) return undefined;
    const space: ConfluenceSpace = {
      id,
      key,
      name,
      type: item.type === "personal" ? "personal" : "global",
      ...(item.status === "archived" || item.status === "trashed" || item.status === "current"
        ? { status: item.status }
        : {}),
      ...(typeof item.currentActiveAlias === "string" && item.currentActiveAlias.trim()
        ? { aliases: [item.currentActiveAlias.trim()] }
        : {}),
      url: this.buildWebUrl(item._links?.webui),
    };
    this.rememberSpace(space);
    return space;
  }

  /** The v2 space with exactly this key, else a 404 like v1 `GET /space/{key}`. */
  private async getSpaceV2(
    key: string,
    query: Record<string, V2QueryValue>,
    signal?: AbortSignal,
  ): Promise<{ data: any; space: ConfluenceSpace }> {
    const data = (await this.requestV2("/spaces", {
      query: { keys: [key], limit: 2, ...query },
      signal,
      logBody: "meta-only",
    })) as any;
    const item = (Array.isArray(data?.results) ? data.results : []).find((s: any) => s?.key === key);
    const space = this.parseSpaceV2(item);
    if (!space) {
      throw new ConfluenceV2RequestError(404, `Confluence API v2 error (404): no space with key ${JSON.stringify(key)}`);
    }
    return { data: item, space };
  }

  /**
   * Read-only escape hatch: GET any Confluence REST resource, relative to the
   * Confluence base (`/wiki` on Cloud): `/rest/api/…` (v1) or `/api/v2/…`.
   * Auth, retries and 429 handling are the client's own. No query string in
   * the path (pass `query`), no `..`.
   */
  async getJson(
    path: string,
    options: { query?: Record<string, string | number>; signal?: AbortSignal } = {}
  ): Promise<unknown> {
    checkConfluenceRestPath(path);
    const request = { query: options.query, signal: options.signal, logBody: "meta-only" as const };
    return path.startsWith("/api/v2/")
      ? this.requestV2(path.slice("/api/v2".length), request)
      : this.request(path.slice("/rest/api".length), request);
  }

  /**
   * Writing escape hatch, the counterpart of `getJson`: POST, PUT, PATCH or
   * DELETE under the same path rules. Returns the response JSON, or null for
   * an empty body. Non-idempotent, so ambiguous server errors are not retried.
   */
  async requestJson(
    method: "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    options: { body?: unknown; query?: Record<string, string | number>; signal?: AbortSignal } = {}
  ): Promise<unknown> {
    if (!["POST", "PUT", "PATCH", "DELETE"].includes(method)) throw new Error(`Unsupported method: ${JSON.stringify(method)}`);
    checkConfluenceRestPath(path);
    const request = {
      method,
      query: options.query,
      ...(options.body !== undefined ? { body: options.body } : {}),
      signal: options.signal,
      logBody: "meta-only" as const,
      retryServerErrors: false as const,
    };
    const result = path.startsWith("/api/v2/")
      ? await this.requestV2(path.slice("/api/v2".length), request)
      : await this.request(path.slice("/rest/api".length), request);
    return result ?? null;
  }

  /**
   * Get a space by key.
   */
  async getSpace(
    key: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<ConfluenceSpace> {
    if (this.deploymentType === "cloud") return (await this.getSpaceV2(key, {}, options.signal)).space;
    const data = (await this.request(`/space/${key}`, {
      signal: options.signal,
      logBody: "meta-only",
    })) as any;
    return {
      id: data.id,
      key: data.key,
      name: data.name,
      type: data.type ?? "global",
      ...(data.status === "current" || data.status === "archived" || data.status === "trashed"
        ? { status: data.status }
        : {}),
      url: data._links?.base ? `${data._links.base}${data._links.webui}` : undefined,
    };
  }

  /**
   * Get a space's logo icon (spec 005: drives `$scroll.spacelogo` /
   * `$scroll.globallogo` embedding). Returns `null` when the space carries no
   * icon — Cloud normally always has one (the default is an SVG).
   */
  async getSpaceIcon(
    key: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<SpaceIcon | null> {
    return (await this.getSpaceWithIcon(key, options)).icon;
  }

  /**
   * Get a space AND its logo icon in one round-trip
   * (`GET /space/{key}?expand=icon`). Perf: an export whose template uses
   * both `$scroll.space.*` and a logo placeholder previously paid two calls
   * to the same endpoint; hosts memoize this one instead.
   */
  async getSpaceWithIcon(
    key: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ space: ConfluenceSpace; icon: SpaceIcon | null }> {
    if (this.deploymentType === "cloud") {
      const { data, space } = await this.getSpaceV2(key, { "include-icon": "true" }, options.signal);
      // v2 icon paths are site-relative (`/wiki/download/…`); SpaceIcon paths are wiki-base-relative.
      const wikiPath = new URL(this.confluenceBaseUrl).pathname.replace(/\/+$/, "");
      const raw: unknown = data.icon?.path;
      const path = typeof raw === "string" && wikiPath && raw.startsWith(`${wikiPath}/`)
        ? raw.slice(wikiPath.length)
        : raw;
      return { space, icon: typeof path === "string" && path ? { path } : null };
    }
    const data = (await this.request(`/space/${key}`, {
      query: { expand: "icon" },
      signal: options.signal,
    })) as any;
    const space: ConfluenceSpace = {
      id: data.id,
      key: data.key,
      name: data.name,
      type: data.type ?? "global",
      url: data._links?.base ? `${data._links.base}${data._links.webui}` : undefined,
    };
    const icon = data.icon?.path
      ? {
          path: data.icon.path,
          width: data.icon.width,
          height: data.icon.height,
          isDefault: data.icon.isDefault,
        }
      : null;
    return { space, icon };
  }

  /**
   * Get page version info only (lightweight check for polling).
   */
  async getPageVersion(
    id: string,
    options: { signal?: AbortSignal } = {}
  ): Promise<PageChangeInfo> {
    if (this.deploymentType === "cloud") {
      const data = (await this.requestV2(`/pages/${id}`, {
        query: { "include-version": "true" },
        signal: options.signal,
        logBody: "meta-only",
      })) as any;
      const version = data?.version?.number;
      if (!Number.isSafeInteger(version) || version < 1) {
        throw new TypeError(
          "Confluence Cloud returned a page snapshot without a valid current version."
        );
      }
      if (typeof data?.title !== "string" || data.title.length === 0) {
        throw new TypeError(
          "Confluence Cloud returned a page snapshot without a valid title."
        );
      }
      return {
        id: typeof data.id === "string" ? data.id : id,
        title: data.title,
        version,
        ...(typeof data.version?.createdAt === "string"
          ? { lastModified: data.version.createdAt }
          : {}),
      };
    }

    const data = (await this.request(`/content/${id}`, {
      query: { expand: "version,space,history.lastUpdated" },
      signal: options.signal,
      logBody: "meta-only",
    })) as any;
    return {
      id: data.id,
      title: data.title,
      version: data.version?.number ?? 1,
      lastModified: data.history?.lastUpdated?.when,
      spaceKey: data.space?.key,
    };
  }

  /**
   * Bulk page-version snapshots through the Cloud REST v2 pages listing.
   *
   * GET /api/v2/pages?id=a,b,c&include-version=true
   *
   * Returns only pages the caller can read; ids missing from the result
   * (restricted, draft-only, deleted, or not a page) are simply absent — the
   * caller decides whether that is a completeness event. Ids are chunked so a
   * large tree never composes an unbounded query string.
   */
  async getPageVersions(
    ids: readonly string[],
    options: { signal?: AbortSignal } = {}
  ): Promise<Map<string, PageChangeInfo>> {
    if (this.deploymentType !== "cloud") {
      throw new TypeError("Bulk page-version snapshots require Confluence Cloud REST v2.");
    }
    const found = new Map<string, PageChangeInfo>();
    const unique = [...new Set(ids)].filter((id) => /^\d+$/.test(id));
    const CHUNK = 250;
    for (let start = 0; start < unique.length; start += CHUNK) {
      const chunk = unique.slice(start, start + CHUNK);
      const results = await drainPaginated<PageChangeInfo>(async (cursor) => {
        const query: Record<string, string | number | undefined> = {
          id: chunk.join(","),
          "include-version": "true",
          limit: CHUNK,
        };
        if (cursor) query.cursor = cursor;
        const data = (await this.requestV2(`/pages`, {
          query,
          signal: options.signal,
          logBody: "meta-only",
        })) as any;
        const rows = Array.isArray(data.results) ? data.results : [];
        const items: PageChangeInfo[] = [];
        for (const row of rows) {
          const id = typeof row?.id === "string" ? row.id : undefined;
          const version = row?.version?.number;
          if (!id || !Number.isSafeInteger(version) || version < 1) continue;
          if (typeof row?.title !== "string" || row.title.length === 0) continue;
          items.push({
            id,
            title: row.title,
            version,
            ...(typeof row.version?.createdAt === "string"
              ? { lastModified: row.version.createdAt }
              : {}),
          });
        }
        return { items, next: extractCursor(data._links?.next, this.confluenceBaseUrl) };
      });
      for (const item of results) found.set(item.id, item);
    }
    return found;
  }

  /**
   * Fetch up to 250 pages **with their storage bodies** in one request
   * (`GET /api/v2/pages?id=a,b,c&body-format=storage&limit=250`).
   *
   * This is the only bulk body fetch in the client, and it exists for the
   * virtual filesystem's capped prefetch: `grep -r` over a hundred pages is one
   * request here against a hundred through {@link getPage}. Its body-free twin
   * is {@link getPageVersions}, which the same caller uses to revalidate.
   *
   * Cloud only — REST v2 has no Data Center equivalent, and a caller there must
   * fall back to per-page {@link getPage} calls.
   *
   * A page the caller may not see is simply **absent** from the result, exactly
   * as it is from `getPageVersions`. Callers must not read a missing id as an
   * error: that is how Confluence reports "not visible to you".
   */
  async getPagesBulk(
    ids: readonly string[],
    options: { signal?: AbortSignal } = {},
  ): Promise<(ConfluencePage & { storage: string })[]> {
    if (this.deploymentType !== "cloud") {
      throw new TypeError("Bulk page body fetches require Confluence Cloud REST v2.");
    }
    const unique = [...new Set(ids)].filter((id) => /^\d+$/.test(id));
    if (unique.length === 0) return [];

    const CHUNK = 250;
    const out: (ConfluencePage & { storage: string })[] = [];
    for (let start = 0; start < unique.length; start += CHUNK) {
      const chunk = unique.slice(start, start + CHUNK);
      const rows = await drainPaginated<ConfluencePage & { storage: string }>(async (cursor) => {
        const query: Record<string, string | number | undefined> = {
          id: chunk.join(","),
          "body-format": "storage",
          limit: CHUNK,
        };
        if (cursor) query.cursor = cursor;
        const data = (await this.requestV2(`/pages`, {
          query,
          signal: options.signal,
          logBody: "meta-only",
        })) as any;
        const results = Array.isArray(data.results) ? data.results : [];
        const items: (ConfluencePage & { storage: string })[] = [];
        for (const row of results) {
          const id = typeof row?.id === "string" ? row.id : undefined;
          if (!id || typeof row?.title !== "string") continue;
          items.push({
            id,
            title: row.title,
            version: row.version?.number,
            ...(typeof row.version?.createdAt === "string" && Number.isFinite(Date.parse(row.version.createdAt))
              ? { lastModified: row.version.createdAt } : {}),
            // v2 reports a numeric `spaceId`, not a key. Callers that need the
            // key already know it (they asked for pages of a known space), so
            // this deliberately stays unset rather than guessing.
            parentId: typeof row.parentId === "string" ? row.parentId : null,
            url: this.buildWebUrl(row._links?.webui),
            storage: row.body?.storage?.value ?? "",
          });
        }
        return { items, next: extractCursor(data._links?.next, this.confluenceBaseUrl) };
      });
      out.push(...rows);
    }
    return out;
  }

  /**
   * Get all pages in a scope (initial sync).
   *
   * For space scope: uses v2 API with reliable cursor-based pagination.
   * For tree scope: uses cursor-based CQL search via _links.next.
   */
  async getAllPages(params: {
    scope: SyncScope;
    limit?: number;
  }): Promise<PageChangeInfo[]> {
    const { scope, limit = 100 } = params;

    // Single page: direct fetch
    if (scope.type === "page") {
      const pageInfo = await this.getPageVersion(scope.pageId);
      return [pageInfo];
    }

    // Space scope: use v2 API for reliable pagination
    if (scope.type === "space") {
      return this.getAllPagesInSpaceV2(scope.spaceKey, limit);
    }

    // Tree scope: use cursor-based CQL search
    const cql = `ancestor=${scope.ancestorId} AND type=page`;
    return this.searchPagesAsChangeInfo(cql, limit);
  }

  /**
   * Get all pages in a space using v2 API with cursor-based pagination.
   */
  private async getAllPagesInSpaceV2(
    spaceKey: string,
    limit: number
  ): Promise<PageChangeInfo[]> {
    const space = await this.getSpace(spaceKey);
    // Ends only on the absence of a next link: a short page with a live
    // `_links.next` is not the last page (see drainPaginated). The poller
    // treats pages missing from this list as deleted.
    return drainPaginated<PageChangeInfo>(async (cursor) => {
      const query: Record<string, string | number | undefined> = { limit };
      if (cursor) query.cursor = cursor;

      const data = (await this.requestV2(`/spaces/${space.id}/pages`, { query })) as any;
      const results = Array.isArray(data.results) ? data.results : [];
      const items: PageChangeInfo[] = results.map((item: any) => ({
        id: item.id,
        title: item.title,
        version: item.version?.number ?? 1,
        lastModified: item.version?.createdAt,
        spaceKey,
      }));
      return { items, next: extractCursor(data._links?.next, this.confluenceBaseUrl) };
    });
  }

  /**
   * Search pages using CQL with cursor-based pagination, returning PageChangeInfo.
   * Uses _links.next for pagination since 'start' parameter is deprecated.
   */
  private async searchPagesAsChangeInfo(
    cql: string,
    limit: number,
    maxItems?: number
  ): Promise<PageChangeInfo[]> {
    // Ends only on the absence of a next link (see drainPaginated).
    return drainPaginated<PageChangeInfo>(async (nextLink) => {
      const data: any =
        nextLink === undefined
          ? await this.request("/content/search", {
              query: { cql, limit, expand: "version,space,history.lastUpdated" },
            })
          : await this.request(this.v1NextPath(nextLink));
      const results = Array.isArray(data.results) ? data.results : [];
      const items: PageChangeInfo[] = results.map((item: any) => ({
        id: item.id,
        title: item.title,
        version: item.version?.number ?? 1,
        lastModified: item.history?.lastUpdated?.when,
        spaceKey: item.space?.key,
      }));
      return { items, next: data._links?.next || undefined };
    }, { maxItems });
  }

  /**
   * Fetch multiple pages in parallel with concurrency limit.
   */
  async getPagesBatch(
    ids: string[],
    concurrency = 5
  ): Promise<(ConfluencePage & { storage: string })[]> {
    return mapChunked(ids, concurrency, (id) => this.getPage(id));
  }

  // ============ Attachment Operations ============

  /**
   * List the Cloud v2 attachment identity needed by ADF media nodes.
   *
   * ADF media `attrs.id` correlates to the attachment response's `fileId`, not
   * the attachment content `id`. Pagination is bounded independently by item
   * and request caps; filenames and response bodies stay out of logs.
   */
  async listPageAttachmentMedia(
    pageId: string,
    options: {
      maxAttachments?: number;
      signal?: AbortSignal;
      requiredFileIds: readonly string[];
    },
  ): Promise<TargetedPageAttachmentMediaResult>;
  async listPageAttachmentMedia(
    pageId: string,
    options?: { maxAttachments?: number; signal?: AbortSignal },
  ): Promise<PageAttachmentMediaResult>;
  async listPageAttachmentMedia(
    pageId: string,
    options: {
      maxAttachments?: number;
      signal?: AbortSignal;
      requiredFileIds?: readonly string[];
    } = {},
  ): Promise<PageAttachmentMediaResult | TargetedPageAttachmentMediaResult> {
    const requested = options.maxAttachments ?? DEFAULT_PAGE_ATTACHMENT_MEDIA_LIMIT;
    const maxAttachments = Math.max(
      1,
      Math.min(MAX_PAGE_ATTACHMENT_MEDIA_LIMIT, Math.trunc(Number.isFinite(requested) ? requested : 0)),
    );
    const attachments: AdfMediaAttachment[] = [];
    const targeted = options.requiredFileIds !== undefined;
    const unresolvedRequiredFileIds = new Set<string>();
    if (options.requiredFileIds) {
      for (const fileId of options.requiredFileIds) {
        if (typeof fileId !== "string" || fileId.length === 0) {
          throw new TypeError("requiredFileIds must contain non-empty strings.");
        }
        unresolvedRequiredFileIds.add(fileId);
      }
    }
    const finish = (
      complete: boolean,
      termination: PageAttachmentMediaTermination,
    ): PageAttachmentMediaResult | TargetedPageAttachmentMediaResult =>
      targeted
        ? {
            attachments,
            complete,
            termination,
            unresolvedRequiredFileIds: [...unresolvedRequiredFileIds],
          }
        : { attachments, complete };
    if (targeted && unresolvedRequiredFileIds.size === 0) {
      return finish(false, "required-file-ids-satisfied");
    }

    const pageSize = Math.min(250, maxAttachments);
    const seenCursors = new Set<string>();
    const seenFileIds = new Set<string>();
    let observedAttachments = 0;
    let cursor: string | undefined;

    for (let request = 0; request < MAX_PAGE_ATTACHMENT_MEDIA_REQUESTS; request += 1) {
      options.signal?.throwIfAborted();
      const data = (await this.requestV2(`/pages/${pageId}/attachments`, {
        query: { limit: pageSize, cursor },
        signal: options.signal,
        logBody: "meta-only",
      })) as any;
      const results = Array.isArray(data.results) ? data.results : [];
      let attachmentLimitReached = false;
      for (const item of results) {
        if (typeof item?.fileId !== "string" || typeof item?.title !== "string") continue;
        const fileId = item.fileId.trim();
        const filename = item.title.trim();
        if (!fileId || !filename || seenFileIds.has(fileId)) continue;
        seenFileIds.add(fileId);
        if (observedAttachments >= maxAttachments) {
          attachmentLimitReached = true;
          break;
        }
        observedAttachments += 1;
        if (targeted && !unresolvedRequiredFileIds.has(fileId)) continue;
        unresolvedRequiredFileIds.delete(fileId);
        const webuiLink =
          typeof item.webuiLink === "string"
            ? item.webuiLink
            : typeof item._links?.webui === "string"
              ? item._links.webui
              : undefined;
        const downloadLink =
          typeof item.downloadLink === "string"
            ? item.downloadLink
            : typeof item._links?.download === "string"
              ? item._links.download
              : undefined;
        attachments.push({
          fileId,
          filename,
          pageId,
          ...(typeof item.mediaType === "string" && item.mediaType.trim()
            ? { mediaType: item.mediaType.trim() }
            : {}),
          ...(webuiLink?.trim()
            ? { webuiLink: webuiLink.trim() }
            : {}),
          ...(downloadLink?.trim()
            ? { downloadLink: downloadLink.trim() }
            : {}),
        });
      }

      const next = extractCursor(data._links?.next, this.confluenceBaseUrl);
      if (!next && !attachmentLimitReached) {
        return finish(true, "index-exhausted");
      }
      if (targeted && unresolvedRequiredFileIds.size === 0) {
        return finish(false, "required-file-ids-satisfied");
      }
      if (attachmentLimitReached || observedAttachments >= maxAttachments) {
        return finish(false, "attachment-limit-reached");
      }
      if (!next) return finish(false, "attachment-limit-reached");
      if (seenCursors.has(next)) throw new PaginationLoopError(next);
      seenCursors.add(next);
      cursor = next;
    }

    return finish(false, "request-limit-reached");
  }

  /**
   * List every attachment of a page. `limit` is the page size, not a cap:
   * callers look attachments up by name or id, so a first page read as the
   * whole list made uploads duplicate and copies drop files.
   *
   * GET /content/{id}/child/attachment
   */
  async listAttachments(
    pageId: string,
    options: { limit?: number; signal?: AbortSignal } = {},
  ): Promise<AttachmentInfo[]> {
    if (this.deploymentType === "cloud") {
      return drainPaginated<AttachmentInfo>(async (cursor) => {
        const data = (await this.requestV2(`/pages/${pageId}/attachments`, {
          query: { limit: Math.min(Math.max(options.limit ?? 100, 1), 250), cursor },
          signal: options.signal,
        })) as any;
        const results = Array.isArray(data.results) ? data.results : [];
        return {
          items: results.map((item: any) => this.parseAttachmentV2(item, pageId)),
          next: extractCursor(data._links?.next, this.confluenceBaseUrl),
        };
      });
    }
    return drainPaginated<AttachmentInfo>(async (token) => {
      const data = (token === undefined
        ? await this.request(`/content/${pageId}/child/attachment`, {
            query: { expand: "version,metadata.mediaType", limit: options.limit ?? 100 },
            signal: options.signal,
          })
        : await this.request(this.v1NextPath(token), { signal: options.signal })) as any;
      const results = Array.isArray(data.results) ? data.results : [];
      return {
        items: results.map((item: any) => this.parseAttachmentResponse(item, pageId)),
        next: data._links?.next || undefined,
      };
    });
  }

  /**
   * Get a single attachment by ID.
   *
   * GET /content/{attachmentId}
   */
  async getAttachment(attachmentId: string): Promise<AttachmentInfo> {
    if (this.deploymentType === "cloud") {
      const data = (await this.requestV2(`/attachments/${attachmentId}`, {})) as any;
      return this.parseAttachmentV2(data, String(data.pageId ?? data.blogPostId ?? ""));
    }
    const data = (await this.request(`/content/${attachmentId}`, {
      query: { expand: "version,container,metadata.mediaType" },
    })) as any;

    return this.parseAttachmentResponse(data, data.container?.id ?? "");
  }

  /**
   * Upload a new attachment to a page.
   *
   * POST /content/{id}/child/attachment
   * Requires multipart/form-data with X-Atlassian-Token: nocheck header.
   */
  async uploadAttachment(params: {
    pageId: string;
    filename: string;
    data: Uint8Array;
    mimeType?: string;
    comment?: string;
  }): Promise<AttachmentInfo> {
    const { pageId, filename, data, mimeType, comment } = params;

    // The exact-name preflight is a Confluence Cloud v2 contract. Preserve the
    // existing Data Center create path, whose configured context path may be
    // arbitrary and whose v2 attachment endpoint is not part of atlcli's
    // compatibility contract.
    if (this.deploymentType !== "data-center") {
      return this.pageAttachmentWriter().create({
        pageId,
        filename,
        body: data,
        mimeType: mimeType ?? this.detectMimeType(filename),
        comment,
      });
    }

    const formData = new FormData();
    const fileData = new Uint8Array(data.buffer, data.byteOffset, data.byteLength) as unknown as BlobPart;
    const file = new File([fileData], filename, {
      type: mimeType ?? this.detectMimeType(filename),
    });
    formData.append("file", file);
    formData.append("minorEdit", "true");

    if (comment) {
      formData.append("comment", comment);
    }

    const result = await this.requestMultipart(
      `/content/${pageId}/child/attachment`,
      formData
    );

    return this.parseAttachmentResponse(result, pageId);
  }

  /**
   * Update an existing attachment with new data.
   *
   * POST /content/{pageId}/child/attachment/{attachmentId}/data
   */
  async updateAttachment(params: {
    attachmentId: string;
    pageId: string;
    filename?: string;
    data: Uint8Array;
    mimeType?: string;
    comment?: string;
  }): Promise<AttachmentInfo> {
    const { attachmentId, pageId, filename, data, mimeType, comment } = params;

    const detectedMimeType = filename
      ? this.detectMimeType(filename)
      : "application/octet-stream";
    return this.pageAttachmentWriter().updateData({
      attachmentId,
      pageId,
      filename: filename ?? "file",
      body: data,
      mimeType: mimeType ?? detectedMimeType,
      comment,
    });
  }

  /**
   * Delete an attachment.
   *
   * DELETE /content/{attachmentId}
   */
  async deleteAttachment(attachmentId: string): Promise<void> {
    if (this.deploymentType === "cloud") {
      await this.requestV2(`/attachments/${attachmentId}`, { method: "DELETE" });
      return;
    }
    await this.request(`/content/${attachmentId}`, {
      method: "DELETE",
    });
  }

  /**
   * Download attachment binary data.
   *
   * GET {downloadUrl} (relative to wiki base)
   */
  async downloadAttachment(
    attachment: AttachmentInfo | { downloadUrl: string },
    options: { signal?: AbortSignal } = {}
  ): Promise<Uint8Array> {
    return this.requestBinary(attachment.downloadUrl, { signal: options.signal });
  }

  /**
   * Request helper for multipart form data uploads.
   */
  private async requestMultipart(
    path: string,
    formData: FormData
  ): Promise<any> {
    const url = new URL(`${this.confluenceBaseUrl}/rest/api${path}`);

    const logger = getLogger();
    const requestId = generateRequestId();
    const startTime = Date.now();

    // Log request (don't log formData body as it may be binary/large)
    logger.api("request", {
      requestId,
      method: "POST",
      url: url.toString(),
      path,
      headers: redactSensitive({
        Authorization: this.authHeader,
        Accept: "application/json",
        "X-Atlassian-Token": "nocheck",
      }),
      body: "[multipart/form-data]",
    });

    // Do not retry multipart POSTs: after an ambiguous 429/5xx/transport
    // failure, Confluence may already have created the attachment/version.
    const res = await this.countedFetch(url.toString(), this.applyFetchOptions({
      method: "POST",
      headers: {
        Authorization: this.authHeader,
        Accept: "application/json",
        "X-Atlassian-Token": "nocheck",
        // Note: Do NOT set Content-Type - fetch will set it with boundary
      },
      body: formData,
    }));

    const text = await res.text();
    let data: unknown = text;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }

    if (!res.ok) {
      const message = typeof data === "string" ? data : JSON.stringify(data);
      const error = new Error(`Attachment upload error (${res.status}): ${message}`);
      logger.api("response", {
        requestId,
        status: res.status,
        statusText: res.statusText,
        durationMs: Date.now() - startTime,
        error: error.message,
      });
      throw error;
    }

    // Log successful response
    logger.api("response", {
      requestId,
      status: res.status,
      statusText: res.statusText,
      body: redactSensitive(data),
      durationMs: Date.now() - startTime,
    });

    return data;
  }

  /**
   * Host adapter for the browser-safe attachment writer.
   *
   * The common writer owns product paths, multipart construction, response
   * validation, and typed failures. This adapter alone owns absolute URLs and
   * the client's token/session transport policy.
   */
  private pageAttachmentWriter() {
    const request: ConfluenceProductRequestV1 = async (path, init = {}) => {
      const url = new URL(`${this.confluenceBaseUrl}${path}`);
      const commonHeaders: Record<string, string> = {};
      new Headers(init.headers).forEach((value, key) => {
        commonHeaders[key] = value;
      });
      const headers = this.authHeader
        ? { ...commonHeaders, Authorization: this.authHeader }
        : commonHeaders;
      const logger = getLogger();
      const requestId = generateRequestId();
      const startTime = Date.now();
      const method = init.method ?? "GET";

      logger.api("request", {
        requestId,
        method,
        url: url.toString(),
        path,
        headers: redactSensitive(headers),
        body: init.body instanceof FormData ? "[multipart/form-data]" : undefined,
      });

      let response: Response;
      try {
        response = await this.countedFetch(url, this.applyFetchOptions({
          ...init,
          headers,
        }));
        this.assertNotAuthRedirect(response);
      } catch (error) {
        logger.api("response", {
          requestId,
          status: 0,
          statusText: "Transport Error",
          durationMs: Date.now() - startTime,
          error: error instanceof Error ? error.message : "Attachment transport failed",
        });
        // The session redirect wording is consumed by the extension's existing
        // not-logged-in classifier. Preserve it inside the new typed model
        // rather than allowing the writer to replace it with a generic
        // transport message.
        if (
          error instanceof Error &&
          (error.message.includes("authentication redirect") ||
            error.message.includes("session not logged in"))
        ) {
          const operation: AttachmentDeliveryOperation =
            method === "GET"
              ? "find-by-filename"
              : path.endsWith("/data")
                ? "update-data"
                : "create";
          const encodedPageId =
            path.match(/\/pages\/([^/]+)\/attachments/u)?.[1] ??
            path.match(/\/content\/([^/]+)\/child\/attachment/u)?.[1] ??
            "";
          throw new AttachmentDeliveryError("forbidden", {
            operation,
            pageId: decodeURIComponent(encodedPageId),
            diagnostic: error.message,
            cause: error,
          });
        }
        throw error;
      }

      // Response bodies are parsed and sanitized by the shared writer. Logging
      // only status metadata here prevents product error envelopes from leaking.
      logger.api("response", {
        requestId,
        status: response.status,
        statusText: response.statusText,
        durationMs: Date.now() - startTime,
      });
      return response;
    };

    return createPageAttachmentWriterV1(request, { pathPrefix: "" });
  }

  /**
   * Request helper for binary downloads.
   *
   * Session mode follows a redirect to an ALLOWLISTED destination (spec 010
   * wave 2). Confluence Cloud answers `/download/attachments/…` with a 302 to
   * the media CDN, so the previous blanket "a redirect means the session
   * expired" rule made this method unusable for session profiles. The rule is
   * now by destination: a login bounce still raises the same typed auth error
   * (there are no attachment bytes at a login page), a media/site hop is
   * followed with the session credential stripped, and anything else is refused.
   */
  private async requestBinary(
    downloadPath: string,
    options: { signal?: AbortSignal } = {}
  ): Promise<Uint8Array> {
    const url = new URL(`${this.confluenceBaseUrl}${downloadPath}`);

    const logger = getLogger();
    const requestId = generateRequestId();
    const startTime = Date.now();

    // Log request
    logger.api("request", {
      requestId,
      method: "GET",
      url: url.toString(),
      path: downloadPath,
      headers: redactSensitive({
        Authorization: this.authHeader,
      }),
    });

    // Token mode is untouched: no `redirect: "manual"` was set for it, so
    // fetch keeps following redirects exactly as before.
    const { res } = await this.fetchWithRetry(
      () => {
        const init = this.applyFetchOptions({
          method: "GET",
          headers: {
            Authorization: this.authHeader,
          },
          signal: options.signal,
        });
        return this.useSession
          ? fetchSessionBinaryFollowingRedirects(
              url.toString(),
              init,
              this.sessionRedirectPolicy,
              {
                fetchFn: (input, init) => this.countedFetch(input, init),
                loginRedirectError: (status) => this.authRedirectError(status),
                blockedRedirectError: (target, reason) =>
                  new SessionRedirectBlockedError("Confluence attachment download", target, reason),
              }
            )
          : this.countedFetch(url.toString(), init);
      },
      { method: "GET", signal: options.signal }
    );

    if (!res.ok) {
      const error = new Error(
        res.status === 429
          ? `Rate limited after ${this.maxRetries} retries`
          : `Download error (${res.status})`
      );
      logger.api("response", {
        requestId,
        status: res.status,
        statusText: res.status === 429 ? "Too Many Requests" : res.statusText,
        durationMs: Date.now() - startTime,
        error: error.message,
      });
      throw error;
    }

    const arrayBuffer = await res.arrayBuffer();
    // Isomorphic: `new Uint8Array(arrayBuffer)` instead of the node-only
    // `Buffer.from(...)` so this file stays browser-safe (no `Buffer` global
    // in the extension bundle). Node callers that need base64 wrap the result
    // in `Buffer.from(...)` at the call site.
    const buffer = new Uint8Array(arrayBuffer);

    // Log successful response (without binary body, just size)
    logger.api("response", {
      requestId,
      status: res.status,
      statusText: res.statusText,
      body: `[binary ${buffer.length} bytes]`,
      durationMs: Date.now() - startTime,
    });

    return buffer;
  }

  /**
   * Parse Confluence attachment API response to AttachmentInfo.
   */
  private parseAttachmentResponse(data: any, pageId: string): AttachmentInfo {
    // Handle both single result and array response (POST returns array)
    const item = Array.isArray(data.results) ? data.results[0] : data;

    return {
      id: item.id,
      filename: item.title,
      mediaType: item.metadata?.mediaType || item.extensions?.mediaType || "application/octet-stream",
      fileSize: item.extensions?.fileSize ?? 0,
      version: item.version?.number ?? 1,
      // spec 004: keep the version timestamp for the diagram-preview staleness
      // note (previously dropped). Absent on older responses → undefined.
      modified: item.version?.when,
      pageId,
      downloadUrl: item._links?.download ?? "",
      url: item._links?.base ? `${item._links.base}${item._links.webui}` : undefined,
      comment: item.metadata?.comment,
    };
  }

  /** A v2 attachment (`GET /api/v2/attachments/{id}` and listings). */
  private parseAttachmentV2(item: any, pageId: string): AttachmentInfo {
    return {
      id: String(item.id),
      filename: item.title,
      mediaType: item.mediaType || "application/octet-stream",
      fileSize: item.fileSize ?? 0,
      version: item.version?.number ?? 1,
      modified: item.version?.createdAt,
      pageId,
      downloadUrl: item.downloadLink ?? item._links?.download ?? "",
      url: this.buildWebUrl(item.webuiLink ?? item._links?.webui),
      comment: item.comment,
    };
  }

  /**
   * Detect MIME type from filename extension.
   */
  private detectMimeType(filename: string): string {
    const ext = filename.toLowerCase().split(".").pop();
    const mimeTypes: Record<string, string> = {
      // Images
      png: "image/png",
      jpg: "image/jpeg",
      jpeg: "image/jpeg",
      gif: "image/gif",
      svg: "image/svg+xml",
      webp: "image/webp",
      // Documents
      pdf: "application/pdf",
      doc: "application/msword",
      docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      xls: "application/vnd.ms-excel",
      xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      // Text
      txt: "text/plain",
      md: "text/markdown",
      json: "application/json",
      xml: "application/xml",
      yaml: "application/x-yaml",
      yml: "application/x-yaml",
      // Archives
      zip: "application/zip",
      tar: "application/x-tar",
      gz: "application/gzip",
    };
    return mimeTypes[ext ?? ""] ?? "application/octet-stream";
  }

  // ============ Webhook Management ============

  /**
   * Register a webhook for page events.
   * Note: Requires app/add-on permissions in Confluence.
   */
  async registerWebhook(params: {
    name: string;
    url: string;
    events: string[];
    /** Shared secret Confluence signs each delivery with (`X-Hub-Signature`). */
    secret?: string;
  }): Promise<WebhookRegistration> {
    const data = (await this.webhookRequest("/webhook", {
      method: "POST",
      body: {
        name: params.name,
        url: params.url,
        events: params.events,
        active: true,
        ...(params.secret ? { configuration: { secret: params.secret } } : {}),
      },
    })) as any;

    return {
      id: data.id ?? data.self,
      name: data.name,
      url: data.url,
      events: data.events ?? [],
      active: data.active ?? true,
    };
  }

  /**
   * List all registered webhooks.
   */
  async listWebhooks(): Promise<WebhookRegistration[]> {
    const data = (await this.webhookRequest("/webhook", {})) as any;
    const results = Array.isArray(data) ? data : data.results ?? [];
    return results.map((item: any) => ({
      id: item.id ?? item.self,
      name: item.name,
      url: item.url,
      events: item.events ?? [],
      active: item.active ?? true,
    }));
  }

  /**
   * Delete a webhook by ID.
   */
  async deleteWebhook(webhookId: string): Promise<void> {
    await this.webhookRequest(`/webhook/${webhookId}`, {
      method: "DELETE",
    });
  }

  /**
   * Request helper for webhook API (different base path).
   */
  private async webhookRequest(
    path: string,
    options: {
      method?: string;
      body?: unknown;
    } = {}
  ): Promise<unknown> {
    const url = new URL(`${this.confluenceBaseUrl}/rest/webhooks/1.0${path}`);

    const method = options.method ?? "GET";
    // A webhook registration may already be applied when its response is lost.
    const { res } = await this.fetchWithRetry(
      () =>
        this.countedFetch(url.toString(), this.applyFetchOptions({
          method,
          headers: {
            Authorization: this.authHeader,
            Accept: "application/json",
            "Content-Type": "application/json",
          },
          body: options.body ? JSON.stringify(options.body) : undefined,
        })),
      { method, retryServerErrors: method !== "POST" }
    );

    if (res.status === 429) {
      throw new Error(`Rate limited after ${this.maxRetries} retries`);
    }
    if (res.status === 204) {
      return {}; // No content (DELETE success)
    }

    const text = await res.text();
    let data: unknown = text;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }

    if (!res.ok) {
      const message = typeof data === "string" ? data : JSON.stringify(data);
      throw new Error(`Webhook API error (${res.status}): ${message}`);
    }

    return data;
  }

  // ============ Label Operations ============

  /**
   * Get labels for a page.
   *
   * GET /content/{id}/label
   */
  async getLabels(pageId: string): Promise<LabelInfo[]> {
    if (this.deploymentType === "cloud") {
      return drainPaginated<LabelInfo>(async (cursor) => {
        const data = (await this.requestV2(`/pages/${pageId}/labels`, { query: { limit: 250, cursor } })) as any;
        const results = Array.isArray(data.results) ? data.results : [];
        return {
          items: results.map((item: any) => ({ prefix: item.prefix ?? "global", name: item.name, id: String(item.id) })),
          next: extractCursor(data._links?.next, this.confluenceBaseUrl),
        };
      });
    }
    const data = (await this.request(`/content/${pageId}/label`, {
      query: { limit: 200 },
    })) as any;

    const results = Array.isArray(data.results) ? data.results : [];
    return results.map((item: any) => ({
      prefix: item.prefix ?? "global",
      name: item.name,
      id: item.id,
    }));
  }

  /**
   * Add one or more labels to a page.
   *
   * POST /content/{id}/label
   */
  async addLabels(pageId: string, labels: string[]): Promise<LabelInfo[]> {
    const body = labels.map((name) => ({
      prefix: "global",
      name,
    }));

    const data = (await this.request(`/content/${pageId}/label`, {
      method: "POST",
      body,
    })) as any;

    const results = Array.isArray(data.results) ? data.results : [];
    return results.map((item: any) => ({
      prefix: item.prefix ?? "global",
      name: item.name,
      id: item.id,
    }));
  }

  /**
   * Remove a label from a page.
   *
   * DELETE /content/{id}/label/{label}
   */
  async removeLabel(pageId: string, label: string): Promise<void> {
    await this.request(`/content/${pageId}/label/${encodeURIComponent(label)}`, {
      method: "DELETE",
    });
  }

  /**
   * Get every page with a specific label, following pagination. `limit` caps
   * the total; without it the list is complete.
   *
   * Uses CQL: label = "labelname" [AND space = "SPACEKEY"]
   */
  async getPagesByLabel(
    label: string,
    options: { spaceKey?: string; limit?: number } = {}
  ): Promise<PageChangeInfo[]> {
    const { spaceKey, limit } = options;

    let cql = `label = "${escapeCqlValue(label)}" AND type = page`;
    if (spaceKey) {
      cql += ` AND space = "${escapeCqlValue(spaceKey)}"`;
    }

    return this.searchPagesAsChangeInfo(cql, Math.min(limit ?? 100, 100), limit);
  }

  // ============ Version History Operations ============

  /**
   * Get version history for a page.
   *
   * GET /content/{id}/version
   */
  async getPageHistory(
    pageId: string,
    options: { limit?: number } = {}
  ): Promise<PageHistory> {
    const { limit = 25 } = options;

    if (this.deploymentType === "cloud") {
      const data = (await this.requestV2(`/pages/${pageId}/versions`, {
        query: { limit: Math.min(Math.max(limit, 1), 250), sort: "-modified-date" },
      })) as any;
      const versions = await this.parseVersionsV2(Array.isArray(data.results) ? data.results : []);
      return { pageId, versions, latest: versions.length > 0 ? versions[0].number : 1 };
    }

    const data = (await this.request(`/content/${pageId}/version`, {
      query: { limit, expand: "content" },
    })) as any;

    const results = Array.isArray(data.results) ? data.results : [];
    const versions: PageVersion[] = results.map((item: any) => ({
      number: item.number,
      by: {
        displayName: item.by?.displayName ?? "Unknown",
        email: item.by?.email,
      },
      when: item.when,
      message: item.message,
      minorEdit: item.minorEdit ?? false,
    }));

    return {
      pageId,
      versions,
      latest: versions.length > 0 ? versions[0].number : 1,
    };
  }

  /** v2 page versions with author names looked up by account id. */
  private async parseVersionsV2(results: any[]): Promise<PageVersion[]> {
    const users = await this.usersById(results.map((item) => item?.authorId));
    return results.map((item) => {
      const user = typeof item.authorId === "string" ? users.get(item.authorId) : undefined;
      return {
        number: item.number,
        by: {
          ...(typeof item.authorId === "string" ? { accountId: item.authorId } : {}),
          displayName: user?.displayName ?? "Unknown",
          ...(user?.email ? { email: user.email } : {}),
        },
        when: item.createdAt,
        message: item.message,
        minorEdit: item.minorEdit ?? false,
      };
    });
  }

  /**
   * Get page content at a specific version.
   *
   * GET /content/{id}/version/{versionNumber}
   */
  async getPageAtVersion(
    pageId: string,
    version: number,
    options: { signal?: AbortSignal } = {},
  ): Promise<ConfluencePage & { storage: string }> {
    requireRequestedPageVersion(pageId, version);
    if (this.deploymentType === "cloud") return this.getPageAtVersionV2(pageId, version, options.signal);
    const raw = await this.request(`/content/${pageId}/version/${version}`, {
      query: { expand: "content.body.storage,content.space,content.ancestors" },
      signal: options.signal,
      logBody: "meta-only",
    });
    if (!isRecord(raw)) {
      throw new ExportPageReadError(
        "invalid-storage-response",
        `Confluence Storage response for page ${pageId} version ${version} is invalid.`,
        pageId,
      );
    }

    // The response structure nests content under 'content' key
    const content = isRecord(raw.content) ? raw.content : raw;
    const responseId = content.id;
    const nestedVersion = isRecord(content.version)
      ? content.version.number
      : undefined;
    const responseVersion = Number.isInteger(raw.number)
      ? raw.number
      : nestedVersion;
    if (responseId !== pageId || responseVersion !== version) {
      throw new ExportPageReadError(
        "page-version-mismatch",
        `Confluence page ${pageId} returned a different page or Storage version when version ${version} was requested.`,
        pageId,
        typeof responseVersion === "number" ? responseVersion : undefined,
      );
    }
    const body = isRecord(content.body) ? content.body : undefined;
    const storageBody = body && isRecord(body.storage) ? body.storage : undefined;
    if (!storageBody || typeof storageBody.value !== "string") {
      throw new ExportPageReadError(
        "invalid-storage-response",
        `Confluence Storage response for page ${pageId} version ${version} has no Storage body.`,
        pageId,
        version,
      );
    }
    const title = typeof content.title === "string"
      ? content.title
      : typeof raw.title === "string"
        ? raw.title
        : undefined;
    if (title === undefined) {
      throw new ExportPageReadError(
        "invalid-storage-response",
        `Confluence Storage response for page ${pageId} version ${version} has no title.`,
        pageId,
        version,
      );
    }

    // Extract ancestors
    const ancestors = Array.isArray(content.ancestors)
      ? content.ancestors.map((a: any) => ({ id: a.id, title: a.title }))
      : [];
    const parentId = ancestors.length > 0 ? ancestors[ancestors.length - 1].id : null;
    const links = isRecord(content._links) ? content._links : undefined;
    const url = links && typeof links.base === "string" && typeof links.webui === "string"
      ? `${links.base}${links.webui}`
      : undefined;

    return {
      id: pageId,
      title,
      url,
      version,
      spaceKey: isRecord(content.space) && typeof content.space.key === "string"
        ? content.space.key
        : undefined,
      parentId,
      ancestors,
      storage: storageBody.value,
    };
  }

  /** {@link getPageAtVersion} on Cloud: GET /api/v2/pages/{id}?version=N&body-format=storage. */
  private async getPageAtVersionV2(
    pageId: string,
    version: number,
    signal?: AbortSignal,
  ): Promise<ConfluencePage & { storage: string }> {
    const [raw, ancestors] = await Promise.all([
      this.requestV2(`/pages/${pageId}`, {
        query: { version, "body-format": "storage" },
        signal,
        logBody: "meta-only",
      }),
      this.getAncestorsV2(pageId, signal),
    ]);
    if (!isRecord(raw)) {
      throw new ExportPageReadError(
        "invalid-storage-response",
        `Confluence Storage response for page ${pageId} version ${version} is invalid.`,
        pageId,
      );
    }
    const data = raw as any;
    const responseVersion = data.version?.number;
    if (String(data.id) !== pageId || responseVersion !== version) {
      throw new ExportPageReadError(
        "page-version-mismatch",
        `Confluence page ${pageId} returned a different page or Storage version when version ${version} was requested.`,
        pageId,
        typeof responseVersion === "number" ? responseVersion : undefined,
      );
    }
    const storage = data.body?.storage?.value;
    if (typeof storage !== "string") {
      throw new ExportPageReadError(
        "invalid-storage-response",
        `Confluence Storage response for page ${pageId} version ${version} has no Storage body.`,
        pageId,
        version,
      );
    }
    if (typeof data.title !== "string") {
      throw new ExportPageReadError(
        "invalid-storage-response",
        `Confluence Storage response for page ${pageId} version ${version} has no title.`,
        pageId,
        version,
      );
    }
    const page = await this.parsePageV2({ ...data, type: "page" }, ancestors);
    return { ...page, id: pageId, version, storage };
  }

  /**
   * Acquire one exact page version for semantic diffing.
   *
   * Cloud performs exact-version ADF and Storage reads concurrently; Storage
   * becomes primary only for the narrowly classified unavailable-ADF case.
   * Data Center uses the existing v1 Storage path and never probes REST v2.
   */
  async getPageDiffSource(
    pageId: string,
    version: number,
    options: { signal?: AbortSignal } = {},
  ): Promise<PageDiffSourceV1> {
    requireRequestedPageVersion(pageId, version);

    const storageSource = (
      page: ConfluencePage & { storage: string },
      deployment: PageDiffSourceV1["deployment"],
      fallbackReason: PageDiffSourceV1["fallbackReason"],
    ): PageDiffSourceV1 => ({
      id: pageId,
      title: page.title,
      version,
      deployment,
      body: { representation: "storage", value: page.storage },
      fallbackReason,
    });

    if (this.deploymentType === "data-center") {
      const storage = await this.getPageAtVersion(pageId, version, options);
      return storageSource(storage, "data-center", "data-center");
    }

    const { controller, cleanup } = linkAbortSignal(options.signal);
    const readOptions = { signal: controller.signal };
    const storagePromise = this.getPageAtVersion(pageId, version, readOptions);
    const adfPromise = this.getPageAdfAtVersion(pageId, version, readOptions);

    try {
      try {
        const [storage, adf] = await Promise.all([storagePromise, adfPromise]);
        return {
          id: pageId,
          title: storage.title,
          version,
          deployment: "cloud",
          body: adf.body,
          storageSidecar: storage.storage,
        };
      } catch (error) {
        if (
          error instanceof ExportPageReadError &&
          error.kind === "adf-representation-unavailable"
        ) {
          // Representation fallback is allowed only after the exact Storage
          // read has independently proved page identity, permission and version.
          try {
            const storage = await storagePromise;
            return storageSource(
              storage,
              "cloud",
              "adf-version-unavailable",
            );
          } catch (storageError) {
            controller.abort(storageError);
            await Promise.allSettled([storagePromise, adfPromise]);
            throw storageError;
          }
        }

        controller.abort(error);
        await Promise.allSettled([storagePromise, adfPromise]);
        throw error;
      }
    } finally {
      cleanup();
    }
  }

  /**
   * Restore a page to a previous version.
   * Creates a new version with the content from the specified version.
   *
   * This fetches the old version's content and updates the page.
   */
  async restorePageVersion(
    pageId: string,
    version: number,
    message?: string
  ): Promise<ConfluencePage> {
    // Get the content at the specified version
    const oldVersion = await this.getPageAtVersion(pageId, version);

    // Get the current page to get the latest version number
    const current = await this.getPage(pageId);
    const newVersion = (current.version ?? 1) + 1;

    if (this.deploymentType === "cloud") {
      const data = (await this.requestV2(`/pages/${pageId}`, {
        method: "PUT",
        body: {
          id: pageId,
          status: "current",
          title: current.title,
          version: { number: newVersion, message: message ?? `Restored to version ${version}` },
          body: { representation: "storage", value: oldVersion.storage },
        },
        logBody: "meta-only",
      })) as any;
      const { id, title, url, version: restored, spaceKey } = await this.parsePageV2(data);
      return { id, title, url, version: restored, spaceKey };
    }

    // Update the page with the old content
    const data = (await this.request(`/content/${pageId}`, {
      method: "PUT",
      body: {
        id: pageId,
        type: "page",
        title: current.title,
        version: {
          number: newVersion,
          message: message ?? `Restored to version ${version}`,
        },
        body: {
          storage: {
            value: oldVersion.storage,
            representation: "storage",
          },
        },
      },
    })) as any;

    return {
      id: data.id,
      title: data.title,
      url: data._links?.base ? `${data._links.base}${data._links.webui}` : undefined,
      version: data.version?.number,
      spaceKey: data.space?.key,
    };
  }

  // ============ Comments Operations (v2 API) ============

  /**
   * Get footer (page-level) comments for a page.
   *
   * GET /api/v2/pages/{id}/footer-comments
   */
  async getFooterComments(
    pageId: string,
    options: { limit?: number } = {}
  ): Promise<FooterComment[]> {
    const comments = await this.listComments(
      `/pages/${pageId}/footer-comments`,
      options.limit ?? 100,
      (item) => this.parseFooterComment(item)
    );
    await mapChunked(comments, LOOKUP_CONCURRENCY, async (comment) => {
      comment.replies = await this.getFooterCommentReplies(comment.id);
    });
    return comments;
  }

  /**
   * Get replies to a footer comment.
   *
   * GET /api/v2/footer-comments/{id}/children
   */
  async getFooterCommentReplies(
    commentId: string,
    options: { limit?: number } = {}
  ): Promise<FooterComment[]> {
    return this.listComments(
      `/footer-comments/${commentId}/children`,
      options.limit ?? 50,
      (item) => this.parseFooterComment(item),
      true
    );
  }

  /**
   * Get inline comments for a page.
   *
   * GET /api/v2/pages/{id}/inline-comments
   */
  async getInlineComments(
    pageId: string,
    options: { limit?: number } = {}
  ): Promise<InlineComment[]> {
    const comments = await this.listComments(
      `/pages/${pageId}/inline-comments`,
      options.limit ?? 100,
      (item) => this.parseInlineComment(item)
    );
    await mapChunked(comments, LOOKUP_CONCURRENCY, async (comment) => {
      comment.replies = await this.getInlineCommentReplies(comment.id);
    });
    return comments;
  }

  /**
   * Get replies to an inline comment.
   *
   * GET /api/v2/inline-comments/{id}/children
   */
  async getInlineCommentReplies(
    commentId: string,
    options: { limit?: number } = {}
  ): Promise<InlineComment[]> {
    return this.listComments(
      `/inline-comments/${commentId}/children`,
      options.limit ?? 50,
      (item) => this.parseInlineComment(item),
      true
    );
  }

  /**
   * Every comment of a v2 comment listing; `limit` is the page size, not a cap.
   * `missingIsEmpty` is for reply listings: a parent deleted since it was
   * listed (404) has no replies. Any other failure is thrown, so a transient
   * error cannot pass for "no comments".
   */
  private async listComments<T>(
    path: string,
    limit: number,
    parse: (item: any) => T,
    missingIsEmpty = false
  ): Promise<T[]> {
    try {
      return await drainPaginated<T>(async (cursor) => {
        const data = (await this.requestV2(path, {
          query: { limit, "body-format": "storage", cursor },
        })) as any;
        const results = Array.isArray(data.results) ? data.results : [];
        return { items: results.map(parse), next: extractCursor(data._links?.next, this.confluenceBaseUrl) };
      });
    } catch (error) {
      if (missingIsEmpty && error instanceof ConfluenceV2RequestError && error.status === 404) return [];
      throw error;
    }
  }

  /**
   * Fetch the privacy-sensitive inline-comment sidecar used by ADF export.
   *
   * Root comments and replies are cursor-paginated, bounded together, and
   * response bodies are never copied into API logs. `complete:false` is an
   * explicit export fact when either the item or request budget is exhausted.
   */
  async listPageInlineCommentsForExport(
    pageId: string,
    options: { signal?: AbortSignal; maxInlineComments?: number; maxRequests?: number } = {},
  ): Promise<PageInlineCommentsExportResult> {
    const requested = options.maxInlineComments ?? DEFAULT_PAGE_INLINE_COMMENT_LIMIT;
    const maxComments = Math.max(0, Math.min(requested, MAX_PAGE_INLINE_COMMENT_LIMIT));
    const requestedRequests = options.maxRequests ?? MAX_PAGE_INLINE_COMMENT_REQUESTS;
    const maxRequests = Math.max(1, Math.min(requestedRequests, MAX_PAGE_INLINE_COMMENT_REQUESTS));
    if (maxComments === 0) return { comments: [], complete: false };

    let requests = 0;
    let observed = 0;
    let complete = true;
    const roots: InlineComment[] = [];

    const fetchPage = async (
      path: string,
      cursor: string | undefined,
      includeRootFilters: boolean,
    ): Promise<{ items: InlineComment[]; next?: string }> => {
      if (requests >= maxRequests) {
        complete = false;
        return { items: [] };
      }
      requests += 1;
      const remaining = maxComments - observed;
      if (remaining <= 0) {
        complete = false;
        return { items: [] };
      }
      const data = (await this.requestV2(path, {
        query: {
          limit: Math.min(250, remaining),
          cursor,
          "body-format": "storage",
          ...(includeRootFilters
            ? {
                status: ["current"],
                "resolution-status": ["open", "resolved"],
              }
            : {}),
        },
        signal: options.signal,
        logBody: "meta-only",
      })) as any;
      const raw = Array.isArray(data.results) ? data.results : [];
      const items = raw
        .slice(0, remaining)
        .map((item: any) => this.parseInlineComment(item));
      observed += items.length;
      const next = extractCursor(data._links?.next, this.confluenceBaseUrl);
      if (raw.length > items.length || (observed >= maxComments && next)) complete = false;
      return { items, next };
    };

    let rootCursor: string | undefined;
    const seenRootCursors = new Set<string>();
    for (;;) {
      const page = await fetchPage(
        `/pages/${pageId}/inline-comments`,
        rootCursor,
        true,
      );
      roots.push(...page.items);
      if (!page.next || observed >= maxComments || requests >= maxRequests) {
        if (page.next) complete = false;
        break;
      }
      if (seenRootCursors.has(page.next)) throw new PaginationLoopError(page.next);
      seenRootCursors.add(page.next);
      rootCursor = page.next;
    }

    for (const root of roots) {
      if (observed >= maxComments || requests >= maxRequests) {
        complete = false;
        break;
      }
      let cursor: string | undefined;
      const seen = new Set<string>();
      for (;;) {
        const page = await fetchPage(
          `/inline-comments/${root.id}/children`,
          cursor,
          false,
        );
        root.replies.push(...page.items);
        if (!page.next || observed >= maxComments || requests >= maxRequests) {
          if (page.next) complete = false;
          break;
        }
        if (seen.has(page.next)) throw new PaginationLoopError(page.next);
        seen.add(page.next);
        cursor = page.next;
      }
    }

    return { comments: roots, complete };
  }

  /**
   * Get all comments (footer + inline) for a page.
   */
  async getAllComments(
    pageId: string,
    options: { limit?: number; authorNames?: boolean } = {}
  ): Promise<PageComments> {
    const [footerComments, inlineComments] = await Promise.all([
      this.getFooterComments(pageId, options),
      this.getInlineComments(pageId, options),
    ]);
    if (options.authorNames) await this.nameCommentAuthors([...footerComments, ...inlineComments]);

    return {
      pageId,
      lastSynced: new Date().toISOString(),
      footerComments,
      inlineComments,
    };
  }

  /**
   * The v2 comment resources carry only the author's account id; this puts the
   * display name in its place. An author who cannot be looked up keeps the id.
   */
  private async nameCommentAuthors(comments: BaseComment[]): Promise<void> {
    const all: BaseComment[] = [];
    const collect = (list: BaseComment[]) => {
      for (const comment of list) {
        all.push(comment);
        collect(comment.replies);
      }
    };
    collect(comments);
    const ids = [...new Set(all.map((c) => c.author.accountId).filter((id): id is string => !!id))];
    const users = await this.getUsersBulk(ids).catch(() => new Map<string, UserInfo | null>());
    for (const comment of all) {
      const name = comment.author.accountId ? users.get(comment.author.accountId)?.displayName : undefined;
      if (name) comment.author.displayName = name;
    }
  }

  /**
   * Parse footer comment from v2 API response.
   */
  private parseFooterComment(item: any): FooterComment {
    return {
      id: item.id,
      author: {
        displayName: item.version?.authorId ?? "Unknown",
        accountId: item.version?.authorId,
      },
      created: item.version?.createdAt ?? item.createdAt,
      body: item.body?.storage?.value ?? "",
      status: item.resolutionStatus ?? "open",
      parentId: item.parentCommentId,
      replies: [],
    };
  }

  /**
   * Parse inline comment from v2 API response.
   */
  private parseInlineComment(item: any): InlineComment {
    const props = item.properties ?? item.inlineCommentProperties ?? {};
    return {
      id: item.id,
      author: {
        displayName: item.version?.authorId ?? "Unknown",
        accountId: item.version?.authorId,
      },
      created: item.version?.createdAt ?? item.createdAt,
      body: item.body?.storage?.value ?? "",
      status: item.resolutionStatus ?? "open",
      parentId: item.parentCommentId,
      replies: [],
      textSelection: props.textSelection ?? "",
      textSelectionMatchCount: props.textSelectionMatchCount,
      textSelectionMatchIndex: props.textSelectionMatchIndex,
      inlineMarkerRef: props.inlineMarkerRef,
      inlineOriginalSelection: props.inlineOriginalSelection,
    };
  }

  // ============ Comment Creation (v2 API) ============

  /**
   * Create a footer (page-level) comment.
   *
   * POST /api/v2/footer-comments
   */
  async createFooterComment(params: {
    pageId: string;
    body: string;
    parentCommentId?: string;
  }): Promise<FooterComment> {
    const { pageId, body, parentCommentId } = params;

    // API requires exactly ONE of pageId or parentCommentId, not both
    const requestBody: Record<string, unknown> = {
      body: {
        representation: "storage",
        value: body,
      },
    };

    if (parentCommentId) {
      requestBody.parentCommentId = parentCommentId;
    } else {
      requestBody.pageId = pageId;
    }

    const data = (await this.requestV2("/footer-comments", {
      method: "POST",
      retryServerErrors: false,
      body: requestBody,
    })) as any;

    return this.parseFooterComment(data);
  }

  /**
   * Create an inline comment on specific text.
   *
   * POST /api/v2/inline-comments
   */
  async createInlineComment(params: {
    pageId: string;
    body: string;
    textSelection: string;
    textSelectionMatchCount?: number;
    textSelectionMatchIndex?: number;
    parentCommentId?: string;
  }): Promise<InlineComment> {
    const {
      pageId,
      body,
      textSelection,
      textSelectionMatchCount = 1,
      textSelectionMatchIndex = 0,
      parentCommentId,
    } = params;

    // API requires exactly ONE of pageId or parentCommentId, not both.
    // Replies inherit the parent's anchor — inlineCommentProperties are only
    // valid on top-level inline comments.
    const requestBody: Record<string, unknown> = {
      body: {
        representation: "storage",
        value: body,
      },
    };

    if (parentCommentId) {
      requestBody.parentCommentId = parentCommentId;
    } else {
      requestBody.pageId = pageId;
      requestBody.inlineCommentProperties = {
        textSelection,
        textSelectionMatchCount,
        textSelectionMatchIndex,
      };
    }

    const data = (await this.requestV2("/inline-comments", {
      method: "POST",
      retryServerErrors: false,
      body: requestBody,
    })) as any;

    return this.parseInlineComment(data);
  }

  /**
   * Resolve an inline comment (mark as resolved).
   *
   * PUT /api/v2/inline-comments/{id} with `resolved: true`. Confluence Cloud
   * ignores unknown fields such as `resolutionStatus` and still answers 200,
   * so the state is read back and a comment that stays open is an error.
   * Footer comments have no resolved state in Confluence Cloud and are rejected.
   */
  async resolveComment(
    commentId: string,
    type: "footer" | "inline"
  ): Promise<void> {
    if (type === "footer") {
      throw new Error(
        `Cannot resolve footer comment ${commentId}: Confluence footer comments have no resolved state. Only inline comments can be resolved.`
      );
    }
    await this.setInlineCommentResolved(commentId, true);
  }

  /**
   * Reopen a resolved inline comment.
   *
   * PUT /api/v2/inline-comments/{id} with `resolved: false`, then read back.
   */
  async reopenComment(commentId: string): Promise<void> {
    await this.setInlineCommentResolved(commentId, false);
  }

  private async setInlineCommentResolved(commentId: string, resolved: boolean): Promise<void> {
    const path = `/inline-comments/${commentId}`;

    // Fetch the comment to get its current body and version
    const current = (await this.requestV2(`${path}?body-format=storage`, { method: "GET" })) as any;
    const version = current.version?.number ?? 1;
    const body = current.body?.storage?.value ?? "";

    await this.requestV2(path, {
      method: "PUT",
      body: {
        version: { number: version + 1 },
        body: { representation: "storage", value: body },
        resolved,
      },
    });

    const after = (await this.requestV2(path, { method: "GET" })) as any;
    const isResolved = after.resolutionStatus === "resolved";
    if (isResolved !== resolved) {
      throw new Error(
        `Inline comment ${commentId} is still ${isResolved ? "resolved" : "open"} after the update (resolutionStatus: ${after.resolutionStatus ?? "unknown"}).`
      );
    }
  }

  /**
   * Delete a comment.
   *
   * DELETE /api/v2/{type}-comments/{id}
   */
  async deleteComment(
    commentId: string,
    type: "footer" | "inline"
  ): Promise<void> {
    const endpoint = type === "footer" ? "footer-comments" : "inline-comments";

    await this.requestV2(`/${endpoint}/${commentId}`, {
      method: "DELETE",
    });
  }

  // ============ Folder Operations (v2 API) ============

  /**
   * Get a folder by ID.
   *
   * GET /api/v2/folders/{id}
   *
   * Note: Folders are a Confluence Cloud feature introduced in Sept 2024.
   */
  async getFolder(folderId: string): Promise<ConfluenceFolder> {
    const data = (await this.requestV2(`/folders/${folderId}`, {})) as any;

    return {
      id: data.id,
      title: data.title,
      spaceId: data.spaceId,
      parentId: data.parentId ?? null,
      url: this.buildWebUrl(data._links?.webui),
      createdAt: data.createdAt,
    };
  }

  /**
   * Update a folder (rename).
   *
   * Uses v1 content API: PUT /content/{id}
   * The v2 folder API doesn't support updates, only create/get/delete.
   *
   * Note: Folders are a Confluence Cloud feature introduced in Sept 2024.
   */
  async updateFolder(folderId: string, title: string): Promise<ConfluenceFolder> {
    if (this.deploymentType === "cloud") {
      // v2 has no folder update, and Cloud answers the v1 content PUT with 410 Gone.
      throw new Error("Confluence Cloud's REST API cannot rename folders. Rename the folder in the Confluence UI.");
    }
    // First get current folder to get version number
    const current = await this.getFolder(folderId);

    // Get current version from v1 API
    const currentContent = (await this.request(`/content/${folderId}`, {
      query: { expand: "version" },
    })) as any;
    const version = (currentContent.version?.number ?? 1) + 1;

    // Use v1 content API to update folder title
    const data = (await this.request(`/content/${folderId}`, {
      method: "PUT",
      body: {
        id: folderId,
        type: "folder",
        title,
        version: { number: version },
      },
    })) as any;

    return {
      id: data.id,
      title: data.title,
      spaceId: current.spaceId,
      parentId: current.parentId,
      url: data._links?.base ? `${data._links.base}${data._links.webui}` : undefined,
      createdAt: current.createdAt,
    };
  }

  /**
   * Get direct children of a folder.
   *
   * GET /api/v2/folders/{id}/direct-children
   *
   * Returns mixed content types (pages and folders).
   */
  async getFolderChildren(
    folderId: string,
    options: { limit?: number; signal?: AbortSignal } = {}
  ): Promise<FolderChild[]> {
    const { limit = 100 } = options;

    // Cursor pagination ends only on the absence of a next cursor (see
    // drainPaginated). The raw `item.type` is preserved (open union) so a
    // whiteboard/database child is never mislabeled as a "page".
    return drainPaginated<FolderChild>(async (cursor) => {
      const query: Record<string, string | number | undefined> = { limit };
      if (cursor) query.cursor = cursor;

      const data = (await this.requestV2(`/folders/${folderId}/direct-children`, {
        query,
        signal: options.signal,
        logBody: "meta-only",
      })) as any;

      const results = Array.isArray(data.results) ? data.results : [];
      const items: FolderChild[] = results.map((item: any) => ({
        id: item.id,
        title: item.title,
        type: item.type,
        ...(typeof item.status === "string" ? { status: item.status } : {}),
        spaceId: item.spaceId,
        parentId: folderId,
        position: typeof item.childPosition === "number" ? item.childPosition : null,
        url: this.buildWebUrl(item._links?.webui),
      }));

      return { items, next: extractCursor(data._links?.next, this.confluenceBaseUrl) };
    });
  }

  /**
   * Get all folders in a space, wherever they sit (space root, under a page at
   * any depth, inside another folder).
   *
   * @param spaceKey - The space key (e.g., "DOCSY")
   */
  async getSpaceFolders(spaceKey: string): Promise<ConfluenceFolder[]> {
    return this.searchFolders(`space="${escapeCqlValue(spaceKey)}" AND type=folder`);
  }

  /**
   * Folders matching a CQL query, in one paginated search.
   *
   * The v2 API has no endpoint that lists folders, and walking direct-children
   * only from folders misses a folder below a sub-page or at space root, while
   * walking every page costs one request per page. Like every CQL search this
   * reads the search index, which can trail a write by a few seconds.
   */
  private async searchFolders(cql: string): Promise<ConfluenceFolder[]> {
    // Folders are a Cloud feature; Data Center has none and rejects the type.
    if (this.deploymentType !== "cloud") return [];
    // Ends only on the absence of a next link (see drainPaginated).
    return drainPaginated<ConfluenceFolder>(async (nextLink) => {
      const data: any =
        nextLink === undefined
          ? await this.request("/content/search", { query: { cql, limit: 100, expand: "ancestors,space,version" } })
          : await this.request(this.v1NextPath(nextLink));
      const results = Array.isArray(data.results) ? data.results : [];
      const items: ConfluenceFolder[] = results.map((item: any) => ({
        version: typeof item.version?.number === "number" ? item.version.number : undefined,
        id: String(item.id),
        title: item.title,
        spaceId: item.space?.id === undefined ? "" : String(item.space.id),
        parentId: Array.isArray(item.ancestors) && item.ancestors.length > 0 ? String(item.ancestors.at(-1).id) : null,
        url: this.buildWebUrl(item._links?.webui),
      }));
      return { items, next: data._links?.next || undefined };
    });
  }

  /**
   * Create a folder in a space.
   *
   * POST /api/v2/folders
   */
  async createFolder(params: {
    spaceId: string;
    title: string;
    parentFolderId?: string;
  }): Promise<ConfluenceFolder> {
    const { spaceId, title, parentFolderId } = params;

    const body: Record<string, unknown> = {
      spaceId,
      title,
    };

    if (parentFolderId) {
      body.parentId = parentFolderId;
    }

    const data = (await this.requestV2("/folders", {
      method: "POST",
      retryServerErrors: false,
      body,
    })) as any;

    return {
      id: data.id,
      title: data.title,
      spaceId: data.spaceId,
      parentId: data.parentId ?? null,
      url: this.buildWebUrl(data._links?.webui),
      createdAt: data.createdAt,
    };
  }

  /**
   * Delete a folder.
   *
   * DELETE /api/v2/folders/{id}
   */
  async deleteFolder(folderId: string): Promise<void> {
    await this.requestV2(`/folders/${folderId}`, {
      method: "DELETE",
    });
  }

  /**
   * Get a folder's version number (v2 on Cloud, v1 content API on Data Center).
   */
  async getFolderVersion(folderId: string): Promise<number> {
    if (this.deploymentType === "cloud") {
      const folder = (await this.requestV2(`/folders/${folderId}`, {})) as any;
      return folder.version?.number ?? 1;
    }
    const data = (await this.request(`/content/${folderId}`, {
      query: { expand: "version" },
    })) as any;
    return data.version?.number ?? 1;
  }

  /**
   * Get all folders in scope with their versions.
   *
   * Used by the poller to track folder changes.
   */
  async getAllFoldersWithVersions(params: {
    scope: SyncScope;
  }): Promise<Array<{ id: string; title: string; version: number }>> {
    const { scope } = params;
    let folders: ConfluenceFolder[] = [];

    if (scope.type === "space") {
      folders = await this.getSpaceFolders(scope.spaceKey);
    } else if (scope.type === "tree") {
      folders = await this.getFoldersInTree(scope.ancestorId);
    }
    // For single page scope, no folders to track

    // The search already carries the version (measured against Cloud); only a
    // result without one costs a request. A folder deleted since it was listed
    // (404) is left out. Any other failure is thrown: the poller reports a
    // folder missing from this list as deleted.
    const results = await mapChunked(folders, LOOKUP_CONCURRENCY, async (folder) => {
      try {
        return { id: folder.id, title: folder.title, version: folder.version ?? (await this.getFolderVersion(folder.id)) };
      } catch (error) {
        if ((error instanceof ConfluenceRequestError || error instanceof ConfluenceV2RequestError) && error.status === 404) return undefined;
        throw error;
      }
    });
    return results.filter((folder) => folder !== undefined);
  }

  /**
   * Get all folders below a parent (page or folder), at any depth and whether
   * they hang off a page or a folder.
   */
  async getFoldersInTree(parentId: string): Promise<ConfluenceFolder[]> {
    return this.searchFolders(`ancestor="${escapeCqlValue(parentId)}" AND type=folder`);
  }

  /**
   * Move a page into a folder.
   *
   * Note: v2 API doesn't support folder as parent directly. We use
   * PUT /rest/api/content/{id}/move to move into a folder.
   */
  async movePageToFolder(pageId: string, folderId: string): Promise<ConfluencePage> {
    // Use the v1 move endpoint - move page to be a child of the folder
    await this.request(`/content/${pageId}/move/append/${folderId}`, {
      method: "PUT",
    });

    // Fetch the updated page
    return this.getPage(pageId);
  }

  // ============ User API ============

  /**
   * Get user information by account ID.
   *
   * GET /rest/api/user?accountId=xxx
   *
   * @param accountId - Atlassian account ID
   * @returns User info or null if not found
   */
  async getUser(
    accountId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<UserInfo | null> {
    try {
      const data = (await this.request("/user", {
        query: { accountId },
        signal: options.signal,
      })) as any;

      return {
        accountId: data.accountId,
        displayName: data.displayName ?? data.publicName ?? null,
        email: data.email ?? null,
        isActive: data.accountStatus === "active",
        profilePicture: data.profilePicture?.path ?? null,
      };
    } catch (error) {
      // User not found or no permission
      if (error instanceof Error && error.message.includes("404")) {
        return null;
      }
      throw error;
    }
  }

  /**
   * Get a space homepage's storage body in one call.
   *
   * Exists for the Page Properties space-homepage fallback (spec 001 gap
   * **G4**): Scroll's `$scroll.pageproperty.(key,true)` falls back to the
   * space homepage's Page Properties macro when the page itself lacks the key.
   * `expand=homepage.body.storage` returns the homepage inline, so this stays a
   * single round-trip rather than a space lookup followed by a page fetch.
   *
   * @param spaceKey - Space key.
   * @returns The homepage's storage XML, or `null` when the space has no
   *   homepage or it carries no storage body.
   */
  async getSpaceHomepageStorage(
    spaceKey: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<string | null> {
    if (this.deploymentType === "cloud") {
      const homepageId = await this.getSpaceHomepageId(spaceKey, options);
      if (!homepageId) return null;
      const page = (await this.requestV2(`/pages/${homepageId}`, {
        query: { "body-format": "storage" },
        signal: options.signal,
        logBody: "meta-only",
      })) as any;
      return page?.body?.storage?.value ?? null;
    }
    const data = (await this.request(`/space/${spaceKey}`, {
      query: { expand: "homepage.body.storage" },
      signal: options.signal,
    })) as { homepage?: { body?: { storage?: { value?: string } } } };
    return data?.homepage?.body?.storage?.value ?? null;
  }

  /**
   * Resolve a space's homepage page id in a **single** round-trip.
   *
   * Cloud uses `GET /api/v2/spaces?keys={spaceKey}` and reads `homepageId` from
   * the exact-key result. Data Center keeps the v1
   * `GET /space/{spaceKey}?expand=homepage.id` route. Both avoid
   * `getSpaceFolders`' CQL-search-then-N-sequential-`getPage()` homepage
   * detection, which costs up to 51 requests for a one-call lookup. This backs
   * the `space` export scope (spec 002): the homepage is the tree root.
   *
   * @returns The homepage id, or `null` when the space has no classic homepage
   *   (e.g. a folder-only space root) — the caller reports actionable guidance.
   */
  async getSpaceHomepageId(
    spaceKey: string,
    options: { signal?: AbortSignal } = {}
  ): Promise<string | null> {
    if (this.deploymentType === "cloud") {
      const data = (await this.requestV2("/spaces", {
        query: { keys: [spaceKey], limit: 2, status: "current" },
        signal: options.signal,
        logBody: "meta-only",
      })) as any;
      const results = Array.isArray(data?.results) ? data.results : [];
      const space = results.find((item: any) => item?.key === spaceKey);
      return typeof space?.homepageId === "string" && space.homepageId.length > 0
        ? space.homepageId
        : null;
    }

    const data = (await this.request(`/space/${spaceKey}`, {
      query: { expand: "homepage.id" },
      signal: options.signal,
      logBody: "meta-only",
    })) as { homepage?: { id?: string } };
    return data?.homepage?.id ?? null;
  }

  /**
   * Get a page's **owner** (Confluence Cloud) — deliberately distinct from its
   * creator: ownership can be transferred, so `ownerId !== authorId` in general.
   *
   * Only the **v2** API exposes this (`ownerId` on `GET /api/v2/pages/{id}`);
   * v1's `history` carries `createdBy` but no owner, which is why this needs its
   * own call rather than riding along on {@link getPageDetails}. Callers should
   * therefore invoke it lazily, only when something actually asks for the owner
   * (spec 001 mapping gap **G1**).
   *
   * @param pageId - Page id.
   * @returns The owner with a resolved display name, or `null` when the page has
   *   no owner or the account cannot be looked up (caller renders empty).
   */
  async getPageOwner(
    pageId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<ConfluenceUser | null> {
    const data = (await this.requestV2(`/pages/${pageId}`, {
      signal: options.signal,
    })) as {
      ownerId?: string | null;
    };
    const ownerId = data?.ownerId;
    if (!ownerId) return null;

    const user = await this.getUser(ownerId, options);
    if (!user?.displayName) return null;
    return {
      accountId: ownerId,
      displayName: user.displayName,
      email: user.email ?? undefined,
    };
  }

  /**
   * Get multiple users by account IDs.
   * Uses individual requests since Confluence doesn't have a bulk user endpoint.
   *
   * @param accountIds - List of Atlassian account IDs
   * @param options - Options for batch processing
   * @returns Map of accountId to UserInfo (missing users have null value)
   */
  /**
   * Display names for the user mentions in storage bodies, keyed by mention id
   * (`ConversionOptions.mentionNames`). Each id is looked up once per client: an
   * account id via `?accountId=`, a Server/Data Center `userkey:` id via `?key=`.
   * An unknown user or a failed lookup leaves the mention without a name.
   */
  async mentionNames(storages: readonly string[], options: { signal?: AbortSignal } = {}): Promise<Map<string, string>> {
    const ids = storageMentionIds(storages);
    const names = new Map<string, string>();
    // ponytail: fixed batches of 5 like getUsersBulk; a shared limiter if lookups start competing.
    for (let i = 0; i < ids.length; i += 5) {
      await Promise.all(
        ids.slice(i, i + 5).map(async (id) => {
          let lookup = this.mentionNameCache.get(id);
          if (!lookup) {
            lookup = this.lookupMentionName(id, options.signal).catch(() => null);
            this.mentionNameCache.set(id, lookup);
          }
          const name = await lookup;
          if (name) names.set(id, name);
        })
      );
    }
    return names;
  }

  private async lookupMentionName(id: string, signal?: AbortSignal): Promise<string | null> {
    if (!id.startsWith(USERKEY_MENTION_PREFIX)) return (await this.getUser(id, { signal }))?.displayName ?? null;
    const data = (await this.request("/user", { query: { key: id.slice(USERKEY_MENTION_PREFIX.length) }, signal })) as any;
    return data?.displayName ?? data?.publicName ?? null;
  }

  async getUsersBulk(
    accountIds: string[],
    options: { concurrency?: number; signal?: AbortSignal } = {},
  ): Promise<Map<string, UserInfo | null>> {
    const { concurrency = 5 } = options;
    const results = new Map<string, UserInfo | null>();
    const uniqueIds = [...new Set(accountIds)];

    // Process in batches to avoid overwhelming the API
    for (let i = 0; i < uniqueIds.length; i += concurrency) {
      options.signal?.throwIfAborted();
      const batch = uniqueIds.slice(i, i + concurrency);
      const promises = batch.map(async (id) => {
        const user = await this.getUser(id, { signal: options.signal });
        results.set(id, user);
      });
      await Promise.all(promises);
    }

    return results;
  }

  /** Users by account id via v1 `/user/bulk`, 100 per request; unknown ids are left out. */
  async getUsersDetails(accountIds: readonly string[], options: { signal?: AbortSignal } = {}): Promise<ConfluenceUserDetails[]> {
    const ids = [...new Set(accountIds)];
    const users: ConfluenceUserDetails[] = [];
    for (let i = 0; i < ids.length; i += 100) {
      const data = (await this.request("/user/bulk", {
        query: { accountId: ids.slice(i, i + 100).join(","), expand: "isExternalCollaborator", limit: 100 },
        signal: options.signal,
        logBody: "meta-only",
      })) as any;
      users.push(...(data?.results ?? []).map(userDetails));
    }
    return users;
  }

  // ============ Space Permissions and Roles ============

  /** Every permission record of a space (v2, all pages). */
  async getSpacePermissionsV2(spaceId: string, options: { signal?: AbortSignal } = {}): Promise<SpacePermissionV2[]> {
    return this.drainV2(`/spaces/${encodeURIComponent(spaceId)}/permissions`, options.signal, (r: any) => ({
      id: String(r.id),
      principal: { type: String(r.principal?.type), id: String(r.principal?.id) },
      operation: { key: String(r.operation?.key), targetType: String(r.operation?.targetType) },
    }));
  }

  /** The site's space permission model; a site without the endpoint predates roles. */
  async getSpaceRoleMode(options: { signal?: AbortSignal } = {}): Promise<"PRE_ROLES" | "ROLES_TRANSITION" | "ROLES"> {
    try {
      const data = (await this.requestV2("/space-role-mode", { signal: options.signal, logBody: "meta-only" })) as any;
      return data?.mode === "ROLES" || data?.mode === "ROLES_TRANSITION" ? data.mode : "PRE_ROLES";
    } catch (error) {
      if (error instanceof ConfluenceV2RequestError && error.status === 404) return "PRE_ROLES";
      throw error;
    }
  }

  async listSpaceRoles(options: { signal?: AbortSignal } = {}): Promise<SpaceRoleV2[]> {
    return this.drainV2("/space-roles", options.signal, (r: any) => ({
      id: String(r.id),
      type: String(r.type),
      name: String(r.name),
      ...(typeof r.description === "string" ? { description: r.description } : {}),
      spacePermissions: Array.isArray(r.spacePermissions) ? r.spacePermissions.map(String) : [],
    }));
  }

  async getSpaceRoleAssignments(spaceId: string, options: { signal?: AbortSignal } = {}): Promise<SpaceRoleAssignmentV2[]> {
    return this.drainV2(`/spaces/${encodeURIComponent(spaceId)}/role-assignments`, options.signal, (r: any) => ({
      roleId: String(r.roleId),
      principal: { principalType: String(r.principal?.principalType), principalId: String(r.principal?.principalId) },
    }));
  }

  /** Sets the principals' roles in a space; an entry without `roleId` removes that principal's assignment. */
  async setSpaceRoleAssignments(
    spaceId: string,
    entries: ReadonlyArray<{ principal: SpaceRolePrincipalV2; roleId?: string }>,
  ): Promise<void> {
    await this.requestV2(`/spaces/${encodeURIComponent(spaceId)}/role-assignments`, {
      method: "POST",
      retryServerErrors: false,
      body: entries.map((e) => ({ principal: e.principal, ...(e.roleId !== undefined ? { roleId: e.roleId } : {}) })),
      logBody: "meta-only",
    });
  }

  /** Removes one space permission record (v1); one already gone counts as removed. */
  async removeSpacePermission(spaceKey: string, permissionId: string): Promise<void> {
    try {
      await this.request(`/space/${encodeURIComponent(spaceKey)}/permission/${encodeURIComponent(permissionId)}`, {
        method: "DELETE",
        logBody: "meta-only",
      });
    } catch (error) {
      if (!(error instanceof ConfluenceRequestError && error.status === 404)) throw error;
    }
  }

  /** Every member of a group, by group id (v1, offset paged). */
  async getGroupMembersById(groupId: string, options: { signal?: AbortSignal } = {}): Promise<ConfluenceUserDetails[]> {
    const limit = 200;
    const members: ConfluenceUserDetails[] = [];
    for (let start = 0; ; start += limit) {
      const data = (await this.request(`/group/${encodeURIComponent(groupId)}/membersByGroupId`, {
        query: { start, limit, expand: "isExternalCollaborator" },
        signal: options.signal,
        logBody: "meta-only",
      })) as any;
      const results = data?.results ?? [];
      members.push(...results.map(userDetails));
      if (results.length < limit || !data?._links?.next) return members;
    }
  }

  /** All items of a cursor-paged v2 list. */
  private drainV2<T>(path: string, signal: AbortSignal | undefined, map: (item: unknown) => T): Promise<T[]> {
    return drainPaginated<T>(async (cursor) => {
      const data = (await this.requestV2(path, { query: { limit: 250, cursor }, signal, logBody: "meta-only" })) as any;
      return { items: (data?.results ?? []).map(map), next: extractCursor(data?._links?.next, this.confluenceBaseUrl) };
    });
  }

  // ============ Version History API ============

  /**
   * Get version history for a page.
   *
   * GET /content/{id}/version
   *
   * @param pageId - Page ID
   * @param options - Pagination options
   * @returns Page version history
   */
  async getVersionHistory(
    pageId: string,
    options: { limit?: number } = {}
  ): Promise<PageHistory> {
    const { limit = 100 } = options;
    if (this.deploymentType === "cloud") {
      const results = await drainPaginated<any>(async (cursor) => {
        const data = (await this.requestV2(`/pages/${pageId}/versions`, {
          query: { limit: Math.min(Math.max(limit, 1), 250), cursor },
        })) as any;
        return {
          items: Array.isArray(data.results) ? data.results : [],
          next: extractCursor(data._links?.next, this.confluenceBaseUrl),
        };
      });
      const versions = await this.parseVersionsV2(results);
      return { pageId, versions, latest: Math.max(0, ...versions.map((v) => v.number)) };
    }

    const versions: PageVersion[] = [];
    let start = 0;
    let latest = 0;

    while (true) {
      const data = (await this.request(`/content/${pageId}/version`, {
        query: { limit, start },
      })) as any;

      if (!data.results || data.results.length === 0) break;

      for (const item of data.results) {
        const version: PageVersion = {
          number: item.number,
          by: {
            accountId: item.by?.accountId,
            displayName: item.by?.displayName ?? item.by?.publicName ?? "Unknown",
            email: item.by?.email,
          },
          when: item.when,
          message: item.message,
          minorEdit: item.minorEdit ?? false,
        };
        versions.push(version);

        if (item.number > latest) {
          latest = item.number;
        }
      }

      if (data.results.length < limit) break;
      start += limit;
    }

    return {
      pageId,
      versions,
      latest,
    };
  }

  // ============ Editor Version API ============

  /**
   * Get the editor version for a page.
   *
   * GET /rest/api/content/{id}?expand=metadata.properties.editor
   *
   * @param pageId - The page ID
   * @returns 'v2' for new editor, 'v1' for legacy, or null if not set
   */
  async getEditorVersion(pageId: string): Promise<"v2" | "v1" | null> {
    const value = this.deploymentType === "cloud"
      ? (await this.getPageProperty(pageId, "editor"))?.value
      : ((await this.request(`/content/${pageId}`, {
          query: { expand: "metadata.properties.editor" },
        })) as any).metadata?.properties?.editor?.value;
    if (value === "v2") return "v2";
    if (value === "v1") return "v1";
    return null;
  }

  /**
   * Set the editor version for a page.
   *
   * Creates or updates the 'editor' content property.
   *
   * @param pageId - The page ID
   * @param version - 'v2' for new editor, 'v1' for legacy
   */
  async setEditorVersion(pageId: string, version: "v2" | "v1"): Promise<void> {
    if (this.deploymentType === "cloud") {
      await this.upsertPageProperty(pageId, "editor", version);
      return;
    }
    // Try to get existing property to determine if we need POST or PUT
    try {
      const existing = (await this.request(
        `/content/${pageId}/property/editor`
      )) as any;
      // Property exists, update it
      await this.request(`/content/${pageId}/property/editor`, {
        method: "PUT",
        body: {
          key: "editor",
          value: version,
          version: { number: existing.version.number + 1 },
        },
      });
    } catch (error) {
      // Property doesn't exist, create it
      if (error instanceof Error && error.message.includes("404")) {
        await this.request(`/content/${pageId}/property/editor`, {
          method: "POST",
          retryServerErrors: false,
          body: { key: "editor", value: version },
        });
      } else {
        throw error;
      }
    }
  }
}

/** Webhook registration info */
export interface WebhookRegistration {
  id: string;
  name: string;
  url: string;
  events: string[];
  active: boolean;
}

/** Label info from Confluence API */
export interface LabelInfo {
  /** Label prefix (usually "global" for user-created labels) */
  prefix: string;
  /** Label name */
  name: string;
  /** Label ID */
  id: string;
}

/** Page version info */
export interface PageVersion {
  /** Version number */
  number: number;
  /** User who created this version */
  by: {
    accountId?: string;
    displayName: string;
    email?: string;
  };
  /** When this version was created (ISO timestamp) */
  when: string;
  /** Version message/comment */
  message?: string;
  /** Whether this was a minor edit */
  minorEdit: boolean;
}

/** Page version history */
export interface PageHistory {
  /** Page ID */
  pageId: string;
  /** List of versions (newest first) */
  versions: PageVersion[];
  /** Latest version number */
  latest: number;
}

/** Search results with pagination info */
export interface SearchResults {
  /** Search results */
  results: ConfluenceSearchResult[];
  /** Start index */
  start: number;
  /** Requested limit */
  limit: number;
  /** Number of results returned */
  size: number;
  /** Total number of results (if available) */
  totalSize?: number;
  /** Whether there are more results */
  hasMore: boolean;
  /** URL for next page of results (cursor-based pagination) */
  nextLink?: string;
}

/** Comment author info */
export interface CommentAuthor {
  /** Display name */
  displayName: string;
  /** Atlassian account ID */
  accountId?: string;
  /** Email (if available) */
  email?: string;
}

/** Base comment interface */
export interface BaseComment {
  /** Comment ID */
  id: string;
  /** Comment author */
  author: CommentAuthor;
  /** When the comment was created (ISO timestamp) */
  created: string;
  /** Comment body (storage format HTML) */
  body: string;
  /** Resolution status */
  status: "open" | "resolved";
  /** Parent comment ID (for replies) */
  parentId?: string;
  /** Reply comments */
  replies: BaseComment[];
}

/** Footer (page-level) comment */
export interface FooterComment extends BaseComment {
  replies: FooterComment[];
}

/** Inline comment attached to text selection */
export interface InlineComment extends BaseComment {
  /** The selected text this comment is attached to */
  textSelection: string;
  /** Number of times the selection appears on the page */
  textSelectionMatchCount?: number;
  /** Which occurrence (0-indexed) this comment is attached to */
  textSelectionMatchIndex?: number;
  /** Exact correlation key used by the ADF annotation mark `attrs.id`. */
  inlineMarkerRef?: string;
  /** Original selected text reported by the v2 comment resource. */
  inlineOriginalSelection?: string;
  replies: InlineComment[];
}

/** Bounded inline-comment sidecar for ADF export. */
export interface PageInlineCommentsExportResult {
  comments: InlineComment[];
  complete: boolean;
}

/** All comments for a page */
export interface PageComments {
  /** Page ID */
  pageId: string;
  /** When comments were last synced (ISO timestamp) */
  lastSynced: string;
  /** Footer (page-level) comments */
  footerComments: FooterComment[];
  /** Inline comments */
  inlineComments: InlineComment[];
}

/** Result of a bulk operation */
export interface BulkOperationResult {
  /** Total number of pages */
  total: number;
  /** Number of successful operations */
  successful: number;
  /** Number of failed operations */
  failed: number;
  /** Details of each failure */
  errors: Array<{
    pageId: string;
    title?: string;
    error: string;
  }>;
}

/** User information from Confluence API */
export interface UserInfo {
  /** Atlassian account ID */
  accountId: string;
  /** Display name */
  displayName: string | null;
  /** Email address (may be hidden based on privacy settings) */
  email: string | null;
  /** Whether the user account is active */
  isActive: boolean;
  /** Profile picture URL path */
  profilePicture: string | null;
}
