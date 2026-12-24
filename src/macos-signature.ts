// PARITY_SPEC: docs/feature-parity/desktop-video-call-resilience.md (跨端对齐必读：产品红线、已下线项与实测避坑清单)
export interface MacCodeSigningDetails {
  identifier: string;
  teamIdentifier: string;
}

export function validateMacHelperIdentifiers(identifiers: readonly string[], appIdentifier = "com.senqisi.Jotmo"): void {
  const prefix = `${appIdentifier}.helper`;
  if (identifiers.length === 0 || identifiers.some(id => id !== prefix && !id.startsWith(`${prefix}.`))) {
    throw new Error(`Signed Helper identifiers must derive from ${prefix}`);
  }
}

const requiredRuntimeEntitlements = [
  "com.apple.security.cs.allow-jit",
  "com.apple.security.cs.allow-unsigned-executable-memory",
  "com.apple.security.cs.disable-library-validation",
  "com.apple.security.device.audio-input",
  "com.apple.security.device.camera"
] as const;

export function validateMacCodeSigningDetails(output: string, expected: {
  identifier?: string;
  teamIdentifier?: string;
  distribution?: boolean;
} = {}): MacCodeSigningDetails {
  const identifier = detailValue(output, "Identifier");
  const expectedIdentifier = expected.identifier ?? "com.senqisi.Jotmo";
  if (identifier !== expectedIdentifier) {
    throw new Error(
      `Signed Harness must use identifier ${expectedIdentifier}; received ${identifier ?? "none"}`
    );
  }

  const teamIdentifier = detailValue(output, "TeamIdentifier");
  if (
    detailValue(output, "Signature") === "adhoc"
    || teamIdentifier === undefined
    || teamIdentifier === "not set"
  ) {
    throw new Error("Harness requires a valid Apple code-signing identity with a TeamIdentifier");
  }
  if (expected.teamIdentifier !== undefined && teamIdentifier !== expected.teamIdentifier) {
    throw new Error(`Signed Harness team must be ${expected.teamIdentifier}; received ${teamIdentifier}`);
  }
  if (expected.distribution) {
    if (!detailValue(output, "Authority")?.startsWith("Developer ID Application:")) {
      throw new Error("Distribution requires a Developer ID Application certificate");
    }
    if (!/^CodeDirectory .*flags=0x[0-9a-f]+\([^)]*\bruntime\b[^)]*\)/imu.test(output)) {
      throw new Error("Distribution requires Hardened Runtime in the code signature");
    }
  }

  return { identifier, teamIdentifier };
}

export function validateMacMainProcessEntitlements(output: string): void {
  validateEntitlements(output, [...requiredRuntimeEntitlements, "com.apple.security.personal-information.location"], "main process");
}

export function validateMacHelperProcessEntitlements(output: string): void {
  validateEntitlements(output, requiredRuntimeEntitlements, "Helper process");
}

function validateEntitlements(output: string, required: readonly string[], processName: string): void {
  for (const entitlement of required) {
    const escaped = entitlement.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (!new RegExp(`<key>\\s*${escaped}\\s*</key>\\s*<true\\s*/>`).test(output)) {
      throw new Error(`Signed Harness ${processName} is missing entitlement ${entitlement}`);
    }
  }
}

export function validateMacLocationUsageDescriptions(values: {
  location: string;
  whenInUse: string;
}): void {
  if (values.location.trim() === "" || values.whenInUse.trim() === "") {
    throw new Error("Signed Harness requires non-empty macOS location usage descriptions");
  }
}

export function validateMacMediaUsageDescriptions(values: {
  camera: string;
  microphone: string;
}): void {
  if (values.microphone.trim() === "") {
    throw new Error("Signed Harness requires a non-empty macOS microphone usage description");
  }
  if (values.camera.trim() === "") {
    throw new Error("Signed Harness requires a non-empty macOS camera usage description");
  }
}

function detailValue(output: string, name: string): string | undefined {
  const prefix = `${name}=`;
  for (const line of output.split(/\r?\n/)) {
    if (!line.startsWith(prefix)) continue;
    const value = line.slice(prefix.length).trim();
    return value === "" ? undefined : value;
  }
  return undefined;
}
