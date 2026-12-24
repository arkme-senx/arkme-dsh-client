import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  validateMacCodeSigningDetails,
  validateMacHelperIdentifiers,
  validateMacHelperProcessEntitlements,
  validateMacLocationUsageDescriptions,
  validateMacMainProcessEntitlements,
  validateMacMediaUsageDescriptions
} from "../src/macos-signature.js";

describe("production Helper identities", () => {
  it("requires signed Helpers to derive from the new production bundle ID", () => {
    expect(() => validateMacHelperIdentifiers(["com.senqisi.Jotmo.helper", "com.senqisi.Jotmo.helper.GPU"])).not.toThrow();
    expect(() => validateMacHelperIdentifiers(["com.senx.arkme.harness.helper"])).toThrow(/Helper/);
    expect(() => validateMacHelperIdentifiers(["com.senqisi.Jotmo.test.helper"])).toThrow(/Helper/);
    expect(() => validateMacHelperIdentifiers([])).toThrow(/Helper/);
  });
});

describe("validateMacCodeSigningDetails", () => {
  const signedTestApp = `
Identifier=cc.jiwo.arkme.test
Authority=Developer ID Application: Jotmo (ABCDE12345)
TeamIdentifier=ABCDE12345
CodeDirectory v=20500 size=123 flags=0x10000(runtime) hashes=7+7 location=embedded
`;

  it("accepts the test identity only when explicitly requested", () => {
    expect(() => validateMacCodeSigningDetails(signedTestApp)).toThrow(/com\.senqisi\.Jotmo/);
    expect(validateMacCodeSigningDetails(signedTestApp, {
      identifier: "cc.jiwo.arkme.test",
      teamIdentifier: "ABCDE12345",
      distribution: true
    })).toEqual({ identifier: "cc.jiwo.arkme.test", teamIdentifier: "ABCDE12345" });
  });

  it("rejects a distribution signature from a different team", () => {
    expect(() => validateMacCodeSigningDetails(signedTestApp, {
      identifier: "cc.jiwo.arkme.test",
      teamIdentifier: "OTHER12345",
      distribution: true
    })).toThrow(/team/i);
  });

  it.each([
    ["development certificate", signedTestApp.replace("Developer ID Application", "Apple Development")],
    ["missing Hardened Runtime", signedTestApp.replace("0x10000(runtime)", "0x0(none)")]
  ])("rejects %s for CI distribution", (_name, output) => {
    expect(() => validateMacCodeSigningDetails(output, {
      identifier: "cc.jiwo.arkme.test", distribution: true
    })).toThrow(/Developer ID|Hardened Runtime/);
  });

  it("accepts a team-signed Harness bundle", () => {
    expect(validateMacCodeSigningDetails(`
Identifier=com.senqisi.Jotmo
Authority=Developer ID Application: Jotmo (ABCDE12345)
TeamIdentifier=ABCDE12345
Sealed Resources version=2 rules=13 files=42
`)).toEqual({
      identifier: "com.senqisi.Jotmo",
      teamIdentifier: "ABCDE12345"
    });
  });

  it("rejects the ad-hoc signature produced without an Apple signing identity", () => {
    expect(() => validateMacCodeSigningDetails(`
Identifier=com.senqisi.Jotmo
Signature=adhoc
TeamIdentifier=not set
`)).toThrow(/Apple code-signing identity/);
  });

  it("rejects a signed bundle with the wrong application identifier", () => {
    expect(() => validateMacCodeSigningDetails(`
Identifier=Electron
Authority=Apple Development: Developer (ABCDE12345)
TeamIdentifier=ABCDE12345
`)).toThrow(/com\.senqisi\.Jotmo/);
  });
});

describe("validateMacMainProcessEntitlements", () => {
  const complete = `
<plist version="1.0"><dict>
  <key>com.apple.security.cs.allow-jit</key><true/>
  <key>com.apple.security.cs.allow-unsigned-executable-memory</key><true/>
  <key>com.apple.security.cs.disable-library-validation</key><true/>
  <key>com.apple.security.device.audio-input</key><true/>
  <key>com.apple.security.device.camera</key><true/>
  <key>com.apple.security.personal-information.location</key><true/>
</dict></plist>`;

  it("accepts Electron runtime and main-process location entitlements", () => {
    expect(() => validateMacMainProcessEntitlements(complete)).not.toThrow();
  });

  it("rejects the shipped signature that omits hardened-runtime microphone or camera access", () => {
    expect(() => validateMacMainProcessEntitlements(
      complete.replace("com.apple.security.device.audio-input", "missing-audio-input")
    )).toThrow(/device\.audio-input/);
    expect(() => validateMacMainProcessEntitlements(
      complete.replace("com.apple.security.device.camera", "missing-camera")
    )).toThrow(/device\.camera/);
  });

  it("requires microphone and camera access in Helpers without granting main-process location access", () => {
    const helper = complete.replace("<key>com.apple.security.personal-information.location</key><true/>", "");
    expect(() => validateMacHelperProcessEntitlements(helper)).not.toThrow();
    expect(() => validateMacHelperProcessEntitlements(helper.replace("com.apple.security.device.audio-input", "missing-audio-input")))
      .toThrow(/Helper process.*device\.audio-input/);
    expect(() => validateMacHelperProcessEntitlements(helper.replace("com.apple.security.device.camera", "missing-camera")))
      .toThrow(/Helper process.*device\.camera/);
  });

  it("rejects a signature that cannot own the CoreLocation permission", () => {
    expect(() => validateMacMainProcessEntitlements(
      complete.replace("com.apple.security.personal-information.location", "missing-location")
    )).toThrow(/personal-information\.location/);
  });

  it("rejects a location-only entitlement file that breaks Electron hardened runtime", () => {
    expect(() => validateMacMainProcessEntitlements(`
<plist><dict><key>com.apple.security.personal-information.location</key><true/></dict></plist>
    `)).toThrow(/allow-jit/);
  });
});

describe("validateMacLocationUsageDescriptions", () => {
  it("requires both legacy and when-in-use bundle descriptions", () => {
    expect(() => validateMacLocationUsageDescriptions({
      location: "Arkme location",
      whenInUse: "Arkme location"
    })).not.toThrow();
    expect(() => validateMacLocationUsageDescriptions({
      location: "",
      whenInUse: "Arkme location"
    })).toThrow(/location usage descriptions/);
  });
});

describe("validateMacMediaUsageDescriptions", () => {
  it("requires non-empty camera and microphone usage descriptions", () => {
    expect(() => validateMacMediaUsageDescriptions({
      camera: "即我需要访问摄像头，用于视频通话。",
      microphone: "即我需要访问麦克风，用于语音通话、视频通话和录音。"
    })).not.toThrow();
    expect(() => validateMacMediaUsageDescriptions({
      camera: "   ",
      microphone: "mic"
    })).toThrow(/camera usage description/);
    expect(() => validateMacMediaUsageDescriptions({
      camera: "cam",
      microphone: ""
    })).toThrow(/microphone usage description/);
  });
});

describe("CI verify-macos.cjs helper, entitlement and usage description gates", () => {
  async function runVerifyWithStubs(options: {
    helpers?: string[];
    mainEntitlements?: string;
    helperEntitlements?: string;
    cameraUsage?: string;
    micUsage?: string;
  }) {
    const require = createRequire(import.meta.url);
    const signingPath = require.resolve("../scripts/macos-ci-signing.cjs");
    const verifyPath = require.resolve("../scripts/ci/verify-macos.cjs");
    const origSigning = require.cache[signingPath];
    const origVerify = require.cache[verifyPath];
    const root = await mkdtemp(path.join(tmpdir(), "ci-verify-mac-"));
    const appDir = path.join(root, "Arkme.app");
    const frameworksDir = path.join(appDir, "Contents/Frameworks");
    await mkdir(frameworksDir, { recursive: true });
    for (const helper of options.helpers ?? ["Arkme Helper.app"]) {
      await mkdir(path.join(frameworksDir, helper), { recursive: true });
    }
    const completeMain = options.mainEntitlements ?? `<plist><dict>
      <key>com.apple.security.device.audio-input</key><true/>
      <key>com.apple.security.device.camera</key><true/>
      <key>com.apple.security.personal-information.location</key><true/>
    </dict></plist>`;
    const completeHelper = options.helperEntitlements ?? `<plist><dict>
      <key>com.apple.security.device.audio-input</key><true/>
      <key>com.apple.security.device.camera</key><true/>
    </dict></plist>`;
    try {
      const stubModule = {
        id: signingPath,
        filename: signingPath,
        loaded: true,
        exports: {
          runCommand: (cmd: string, args: string[]) => {
            if (cmd === "codesign" && args[0] === "-d" && args[1] === "--verbose=4") {
              return "Authority=Developer ID Application: Jotmo (ABCDE12345)\nTeamIdentifier=ABCDE12345\nCodeDirectory v=20500 flags=0x10000(runtime)";
            }
            if (cmd === "codesign" && args[0] === "-d" && args[1] === "--entitlements") {
              return args[3]?.includes("Frameworks") ? completeHelper : completeMain;
            }
            if (cmd === "/usr/libexec/PlistBuddy") {
              if (args[1] === "Print :NSCameraUsageDescription") return options.cameraUsage ?? "即我需要访问摄像头";
              if (args[1] === "Print :NSMicrophoneUsageDescription") return options.micUsage ?? "即我需要访问麦克风";
              if (args[1] === "Print :CFBundleExecutable") return "Arkme";
            }
            if (cmd === "lipo") return "arm64 x86_64";
            return "";
          },
        },
      };
      require.cache[signingPath] = stubModule as never;
      delete require.cache[verifyPath];
      const { verifyMacApp } = require(verifyPath) as { verifyMacApp: (app: string, env: Record<string, string>) => void };
      verifyMacApp(appDir, { APPLE_TEAM_ID: "ABCDE12345" });
    } finally {
      if (origSigning) require.cache[signingPath] = origSigning; else delete require.cache[signingPath];
      if (origVerify) require.cache[verifyPath] = origVerify; else delete require.cache[verifyPath];
      await rm(root, { recursive: true, force: true });
    }
  }

  it("passes when Helper bundles, camera/mic entitlements, and usage descriptions are present", async () => {
    await expect(runVerifyWithStubs({})).resolves.toBeUndefined();
  });

  it("rejects an app bundle with zero Helper bundles in Contents/Frameworks", async () => {
    await expect(runVerifyWithStubs({ helpers: [] })).rejects.toThrow(/missing Helper bundles/i);
  });

  it("rejects missing com.apple.security.device.camera on Helper or main process", async () => {
    await expect(runVerifyWithStubs({
      helperEntitlements: "<plist><dict><key>com.apple.security.device.audio-input</key><true/></dict></plist>",
    })).rejects.toThrow(/device\.camera/);
    await expect(runVerifyWithStubs({
      mainEntitlements: "<plist><dict><key>com.apple.security.device.audio-input</key><true/><key>com.apple.security.personal-information.location</key><true/></dict></plist>",
    })).rejects.toThrow(/device\.camera/);
  });

  it("rejects empty NSCameraUsageDescription", async () => {
    await expect(runVerifyWithStubs({ cameraUsage: "   " })).rejects.toThrow(/NSCameraUsageDescription/);
  });
});
