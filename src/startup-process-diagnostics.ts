/** Bounded, allowlisted observations only: never retain child output in reports. */
export class StartupProcessDiagnostics {
  private readonly started: number;
  private stdoutBytes = 0;
  private stderrBytes = 0;
  private first: number | null = null;
  private last: number | null = null;
  private suffix = { stdout: '', stderr: '' };
  private moduleError = 'none';
  private missingDependency = 'none';

  constructor(private readonly now: () => number = Date.now) { this.started = now(); }

  output(stream: 'stdout' | 'stderr', chunk: Buffer | string): void {
    const text = chunk.toString();
    const bytes = Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk);
    if (stream === 'stdout') this.stdoutBytes += bytes; else this.stderrBytes += bytes;
    if (bytes === 0) return;
    const at = this.now();
    this.first ??= at;
    this.last = at;
    // Keep only a short per-stream boundary for split error lines.
    const scan = this.suffix[stream] + text;
    if (/\bERR_MODULE_NOT_FOUND\b/.test(scan)) this.moduleError = 'ERR_MODULE_NOT_FOUND';
    else if (this.moduleError === 'none' && /\bMODULE_NOT_FOUND\b/.test(scan)) this.moduleError = 'MODULE_NOT_FOUND';
    for (const match of scan.matchAll(/Cannot find (?:package|module) ['"]([^'"\r\n]+)['"]/g)) {
      const target = match[1]!;
      for (const name of ['ali-oss', 'ws', 'semver']) {
        if (target === name || target.replaceAll('\\', '/').split('/').includes(name)) this.missingDependency = name;
      }
    }
    this.suffix[stream] = scan.slice(-1024);
  }

  snapshot() {
    const at = this.now();
    return { elapsedMs: Math.max(0, at - this.started), stdoutBytes: this.stdoutBytes, stderrBytes: this.stderrBytes,
      firstOutputMs: this.first === null ? null : Math.max(0, this.first - this.started),
      lastOutputAgoMs: this.last === null ? null : Math.max(0, at - this.last),
      moduleError: this.moduleError, missingDependency: this.missingDependency };
  }
}
