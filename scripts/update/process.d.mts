export function serviceOf(pid: number, options?: { read?: unknown; systemctl?: unknown }): string | null;
export function answers(dataDir: string, options?: { pid?: number; tries?: number }): Promise<boolean>;
export function running(dataDir: string): { pid: number; port: number; unit: string | null } | null;
export function start(root: string, was: { port: number }, options: { dataDir: string; env: NodeJS.ProcessEnv; log?: (text: string) => void }): Promise<boolean>;
