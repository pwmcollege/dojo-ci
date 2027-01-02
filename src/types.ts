import type { Config } from "./selection/config.ts";
import type { DiskSnapshot } from "./images/storage.ts";

export type { Config };

export interface Interface {
  name?: string;
  icon?: string;
  service?: string;
  port?: number;
}

export interface Workspace {
  reference: string;
  owner: string;
}

export interface Placement {
  workspace?: Workspace;
  key: string;
  image: string;
  privileged: boolean;
  contentPath?: string;
  variants: string[];
  digests: Record<string, string>;
  interfaces: Interface[];
  imported?: string;
}

export interface BuildInfo {
  revision: string;
  metadata: string;
  content?: string;
  bytes: number;
  compressed: number;
  paths: number;
  imports: string[];
  generated?: Record<string, number>;
  images: number;
}

export type Scope = "public" | "private";

export interface Script {
  id: string;
  path: string;
  name: string;
  scope: Scope;
  solve: boolean;
  needsUnlock: boolean;
  encrypted?: boolean;
  digest?: string;
  attempts: number;
  timeout: number;
  initTimeout: number;
  variant?: string;
  readyPort?: number;
}

export interface Task {
  workspace?: Workspace;
  key: string;
  image: string;
  privileged: boolean;
  tests: Script[];
  contentPath?: string | null;
  generated?: Map<string, string>;
  entrypoint?: string[];
}

export interface Profile {
  mean_seconds: number;
  deviation_seconds: number;
  retry_rate: number;
  retry_seconds: number;
}

export type RuntimeProfile = "standard" | "legacy";

export interface ImageInfo {
  digest?: string | null;
  index_digest?: string | null;
  platform?: string;
  status?: string;
  estimate_bytes?: number | null;
  warning?: string | null;
  error?: string | null;
  pull_seconds?: number;
  setup_seconds?: number;
  plain_setup_seconds?: number;
  unlock_setup_seconds?: number;
  disk_bytes?: number;
  worker_hint?: number;
  write_bytes_per_worker?: number;
  startup_seconds?: number;
  firecracker_profiles?: RuntimeProfile[];
  [key: string]: unknown;
}

export interface History {
  version?: number;
  scripts?: Record<string, number>;
  profiles?: Record<string, Profile>;
  images?: Record<string, ImageInfo>;
  firecracker?: Record<string, ImageInfo>;
  fingerprints?: Record<string, string>;
  profile?: string;
}

export interface MatrixEntry {
  id: string;
  name: string;
  timeout: number;
  needs_unlock: boolean;
}

export interface Assignment {
  workspaces?: Record<string, Workspace>;
  image: string;
  tests: Record<string, string[]>;
  privileged: string[];
  timeout: number;
  needs_unlock: boolean;
  checkout: string[];
  content?: Record<string, string | null>;
  digest?: string;
}

export interface MatrixPlan {
  version: number;
  generation: string;
  total: number;
  config: Config;
  selected: string[];
  untested: string[];
  blocked: Record<string, string>;
  locked: string[];
  issues: string[];
  batches: Record<string, string[]>;
  details: Record<string, Assignment>;
  scripts: Record<string, string[]>;
  images: Record<string, ImageInfo>;
  history?: History;
  build?: BuildInfo;
  profile?: string;
  fingerprints?: Record<string, string>;
  variants?: Record<string, string[]>;
}

export type ScriptVerdict = "checked" | "solved" | "failed";
export type Verdict = ScriptVerdict | "missing" | "untested";
export type FailureReason =
  "" | "infrastructure" | "init" | "init-timeout" | "ready-timeout" | "script" | "timeout";

export interface Attempt {
  verdict: ScriptVerdict;
  setup?: number | null;
  init?: number | null;
  ready?: number | null;
  script?: number | null;
  cleanup?: number | null;
  reason?: FailureReason;
  retryable?: boolean;
  exitCode?: number;
}

export interface TestResult {
  name: string;
  scope: Scope;
  verdict: ScriptVerdict | "missing";
  seconds: number;
  attempts: number;
  details: Attempt[];
  variant?: string;
}

export interface Result {
  key: string;
  verdict: Verdict;
  seconds: number;
  attempts: number;
  tests: TestResult[];
}

export interface BatchMetrics extends ImageInfo {
  host_profiles?: RuntimeProfile[];
  fallback_profile?: RuntimeProfile;
  guest_capacity?: number;
  image?: string;
  image_id?: string | null;
  reserve_bytes?: number;
  reference?: string;
  pulled?: boolean;
  needs_unlock?: boolean;
  execution_seconds?: number;
  peak_bytes?: number;
  challenges?: number;
  workers?: number;
  engine?: string;
  storage?: {
    before?: DiskSnapshot | null;
    after_pull?: DiskSnapshot | null;
    after_cleanup?: DiskSnapshot | null;
    ready?: DiskSnapshot | null;
  };
}
