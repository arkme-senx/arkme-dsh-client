export interface LocalPluginSource {
  kind: "local";
  packageName: string;
  packageVersion: string;
  contentSha256: string;
}

export function assertRuntimePluginReady(manifest: unknown, harnessVersion?: string): void;

export function stageLocalRuntimePlugin(options: {
  localPluginDir: string;
  pluginDir: string;
}): Promise<LocalPluginSource>;

export function verifyRuntimePlugin(options: {
  pluginDir: string;
  runtimeRoot: string;
  source: LocalPluginSource;
}): Promise<{
  packageName: string;
  packageVersion: string;
}>;

export function writePluginProvenance(options: {
  pluginDir: string;
  source: LocalPluginSource;
  packageVersion: string;
}): Promise<string>;

export function validatePackagedPluginMetadata(options: {
  manifest: unknown;
  provenance: unknown;
  expectedSource: LocalPluginSource;
}): void;

export function verifyRuntimePluginProvenance(options: {
  pluginDir: string;
  runtimeRoot: string;
  source: LocalPluginSource;
}): Promise<{
  packageName: string;
  packageVersion: string;
}>;

export function prepareRuntimePlugin(options: {
  pluginDir: string;
  runtimeRoot: string;
  source: LocalPluginSource;
  importPlugin: (pluginEntry: string) => Promise<void>;
}): Promise<{
  packageName: string;
  packageVersion: string;
  provenancePath: string;
}>;

export function prepareRuntimePluginTransaction(options: {
  pluginDir: string;
  runtimeRoot: string;
  source: LocalPluginSource;
  importPlugin: (pluginEntry: string) => Promise<void>;
  finalizeRuntime: () => Promise<void>;
}): Promise<{
  packageName: string;
  packageVersion: string;
  provenancePath: string;
}>;
