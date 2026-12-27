import type { Release } from "./update.mjs";
export class UpdateError extends Error {}
export function compareVersions(a: string, b: string): number;
export function listReleases(options?: { fetchImpl?: typeof fetch }): Promise<Release[]>;
export function newerThan(releases: Release[], current: string): Release[];
