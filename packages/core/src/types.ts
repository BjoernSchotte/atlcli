/**
 * Pure, browser-safe type declarations shared across the isomorphic core.
 *
 * This module MUST have zero imports so it can be resolved by a browser
 * bundler without dragging any Node-only code into the graph.
 */

export type AuthType = "apiToken" | "bearer" | "oauth" | "session";

export type DeploymentType = "cloud" | "data-center";

export type AuthConfig = {
  type: AuthType;
  // Basic auth (Cloud)
  email?: string;
  token?: string;
  // Bearer auth (Server/Data Center)
  pat?: string;
  username?: string; // For keychain lookup
  // OAuth (future)
  clientId?: string;
};

export type Profile = {
  name: string;
  baseUrl: string;
  /** Atlassian hosting model. Optional for backwards compatibility with existing profiles. */
  deploymentType?: DeploymentType;
  auth: AuthConfig;
  cloudId?: string;
  /** Profile-specific Jira project key */
  project?: string;
  /** Profile-specific Confluence space key */
  space?: string;
  /**
   * Confluence macro that ```mermaid fences are pushed as: the paid
   * "Mermaid Integration for Confluence" (default) or the free Narva
   * "Mermaid Diagram" Forge app. Pull decodes both.
   */
  mermaidMacro?: "mermaid-integration" | "narva";
  /** Profile-specific Jira board ID */
  board?: number;
  /** Path to a custom CA certificate file (PEM format) for self-signed/private CA certificates */
  tlsCaFile?: string;
  /** Skip TLS certificate verification. Not recommended for production use. */
  tlsSkipVerify?: boolean;
  /**
   * Virtual filesystem settings for this profile, overriding the global ones.
   * Typed as a record rather than importing `VfsConfig` because `config.ts`
   * already imports this module, and the other direction would be a cycle.
   */
  vfs?: {
    cacheDir?: string;
    mode?: "ro" | "rw";
    spaces?: string[];
    cacheMaxMb?: number;
    prefetchMaxPages?: number;
    cqlGrep?: boolean;
  };
  /** Flow metrics settings for this profile; `statusMap` wins per key over the global one. */
  flow?: {
    statusMap?: Record<string, "todo" | "wip" | "done">;
  };
  /** `atlcli digest` settings for this profile; `projects` replace the global list. */
  digest?: {
    projects?: string[];
  };
  /** `audit jira` settings for this profile, overriding the global ones. */
  audit?: {
    jira?: { staleDays?: [number, number, number] };
  };
};
