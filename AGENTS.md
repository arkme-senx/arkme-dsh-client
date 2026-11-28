# Arkme desktop shell guidance

- Read `docs/feature-parity/INDEX.md` and the matching specification before aligning product behavior or release contracts. Update the specification and primary `PARITY_SPEC:` anchors with non-trivial changes.
- Keep cold startup independent of DSH. Login-shell PATH hydration belongs only to actual DSH launch/loading.
- Follow `scripts/ci/README.md` for signed releases. Verify source identity, signatures, notarization, immutable artifacts, Runtime compatibility and the public feed separately from upload completion.
- Use existing scoped CI uploads and manager activation for an authorized platform-specific recovery. Never activate Windows from a Mac-only recovery or weaken signing checks.
