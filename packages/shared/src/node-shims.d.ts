declare module "node:child_process" {
  export interface ChildProcess {
    stdout: {
      setEncoding(encoding: string): void;
      on(event: "data", handler: (chunk: string) => void): void;
    };
    stderr: {
      setEncoding?(encoding: string): void;
      on(event: "data", handler: (chunk: string) => void): void;
    };
    on(event: "error", handler: (error: Error) => void): void;
    on(event: "close", handler: (code: number | null) => void): void;
    kill(signal?: string): boolean;
    unref(): void;
  }
  export function spawn(command: string, args?: string[], options?: unknown): ChildProcess;
  export function spawnSync(command: string, args?: string[], options?: unknown): {
    status: number | null;
    stdout?: string;
    stderr?: string;
    error?: Error;
  };
}

declare module "node:crypto" {
  export function createHash(algorithm: string): {
    update(data: string): { update(data: string): unknown; digest(encoding: "hex"): string };
    digest(encoding: "hex"): string;
  };
  export function randomUUID(): string;
}

declare module "node:assert/strict" {
  const assert: {
    equal(actual: unknown, expected: unknown, message?: string): void;
    deepEqual(actual: unknown, expected: unknown, message?: string): void;
    ok(value: unknown, message?: string): void;
    match(value: string, regexp: RegExp, message?: string): void;
    doesNotThrow(fn: () => unknown, message?: string): void;
  };
  export default assert;
}

declare module "node:fs" {
  export const constants: { W_OK: number };
  export function accessSync(path: string, mode?: number): void;
  export function cpSync(source: string, destination: string, options?: unknown): void;
  export function existsSync(path: string): boolean;
  export function mkdirSync(path: string, options?: unknown): void;
  export function realpathSync(path: string): string;
  export namespace realpathSync {
    function native(path: string): string;
  }
  export function readdirSync(path: string): string[];
  export function readdirSync(path: string, options: { withFileTypes: true }): Array<{ isDirectory(): boolean; name: string }>;
  export function readFileSync(path: string, encoding: string): string;
  export function renameSync(oldPath: string, newPath: string): void;
  export function rmSync(path: string, options?: unknown): void;
  export function statSync(path: string): { mtimeMs: number; size: number; isDirectory(): boolean; isFile(): boolean };
  export function unlinkSync(path: string): void;
  export function writeFileSync(path: string, data: string, encoding?: string): void;
}

declare module "node:fs/promises" {
  export function appendFile(path: string, data: string, options?: unknown): Promise<void>;
  export function lstat(path: string): Promise<{ isSymbolicLink(): boolean }>;
  export function mkdtemp(prefix: string): Promise<string>;
  export function mkdir(path: string, options?: unknown): Promise<void>;
  export function open(path: string, flags: string): Promise<{
    read(buffer: Uint8Array, offset: number, length: number, position: number): Promise<{ bytesRead: number }>;
    close(): Promise<void>;
  }>;
  export function readFile(path: string, encoding: string): Promise<string>;
  export function readdir(path: string, options?: unknown): Promise<Array<{ isDirectory(): boolean; isFile(): boolean; name: string }>>;
  export function rename(oldPath: string, newPath: string): Promise<void>;
  export function rm(path: string, options?: unknown): Promise<void>;
  export function stat(path: string): Promise<{ mtimeMs: number; size: number; isDirectory(): boolean; isFile(): boolean }>;
  export function unlink(path: string): Promise<void>;
  export function writeFile(path: string, data: string, options?: unknown): Promise<void>;
}

declare module "node:os" {
  export function homedir(): string;
  export function tmpdir(): string;
}

declare module "node:perf_hooks" {
  export const performance: { now(): number };
}

declare module "node:path" {
  export const delimiter: string;
  export const sep: string;
  export function basename(path: string): string;
  export function dirname(path: string): string;
  export function isAbsolute(path: string): boolean;
  export function join(...parts: string[]): string;
  export function relative(from: string, to: string): string;
  export function resolve(...parts: string[]): string;
}

declare module "node:url" {
  export function fileURLToPath(url: string | URL): string;
}

declare module "node:test" {
  export default function test(name: string, fn: () => void | Promise<void>): void;
}

declare const process: {
  argv: string[];
  chdir(path: string): void;
  cwd(): string;
  env: Record<string, string | undefined>;
  execPath: string;
  exit(code?: number): never;
  exitCode?: number;
  pid: number;
  platform: string;
  stdin: {
    isTTY?: boolean;
    setEncoding(encoding: string): void;
    on(event: "data", handler: (chunk: string) => void): void;
    on(event: "end", handler: () => void): void;
  };
  stdout: { isTTY?: boolean; write(data: string): void };
  stderr: { isTTY?: boolean; write(data: string): void };
};

interface Buffer extends Uint8Array {
  subarray(start?: number, end?: number): Buffer;
  toString(encoding?: string): string;
}

declare const Buffer: {
  alloc(size: number): Buffer;
};

declare namespace NodeJS {
  interface ErrnoException extends Error {
    code?: string;
  }
  interface ProcessEnv extends Record<string, string | undefined> {}
  interface WriteStream {
    write(data: string): void;
  }
}
