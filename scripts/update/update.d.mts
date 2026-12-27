export interface Release {
  tag: string;
  version: string;
  prerelease: boolean;
  publishedAt: string;
  notes: string;
}
export interface CheckResult {
  checkedAt: number;
  current: string;
  published: boolean;
  newer: Release[];
  error: string | null;
}
export function check(options: { root: string; dataDir: string; fetchImpl?: typeof fetch; now?: number }): Promise<CheckResult>;
export function previousOf(root: string): string;
export function updateDir(dataDir: string): string;
export function runUpdate(ctx: Record<string, unknown>, options?: Record<string, unknown>): Promise<number>;
