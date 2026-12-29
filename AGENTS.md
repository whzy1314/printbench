# PrintBench contributor instructions

## Commits and releases

- Use Conventional Commits. A `fix:` bumps patch, a `feat:` bumps minor, and a breaking change bumps major even before 1.0. Scopes such as `fix(viewer):` are supported. Mark a breaking change with `!` before the colon or a `BREAKING CHANGE:` footer.
- Preserve the intended prefix and breaking-change marker in the final squash message. For a normal merge, CI also sees the original commits. The largest change since the last release wins once. Changes under `charts/printbench/` trigger at least a patch release. Use `feat(chart):` for new capabilities or `feat(chart)!:` for breaking ones. Documentation, test and CI changes outside the chart keep the current version unless a release prefix or breaking marker is present.
- Preview committed changes with `python3 tools/version.py` in a full Git checkout. The default is read-only. Fetch tags first. CI tests and tags a detached release commit without writing to protected `main`. The version files on `main` can lag the latest tag. Use the release tag for packages. Use the [explicit release procedure](README.md#software-releases) only when a particular version is requested.
- Keep the application, bundled skill, Helm chart `version` and `appVersion` aligned. Regenerate the bundled client with `python3 tools/sync_skill.py` and verify it with `python3 tools/sync_skill.py --check`. Run `python3 -m unittest discover -s tests -v` and the [deployment tests](README.md#helm-chart) for release changes.

## Delivery

- CI versions the image and verifies its source SHA, platform and digest before advancing `deploy/image:release.json`. The release number is shared. The SHA and digest identify the exact build. Keep all three fields and compatibility with older two-field pointers.
- For deployment verification, match the running image digest and Settings commit to the pointer. Check that Argo CD uses `sourceSha` for the chart and the verified digest for the image. Homelab values stay independently pinned. Keep infrastructure changes in the GitOps workflow.
- Software versions are separate from project revision IDs. Preserve immutable published files, checks, print reports and pins.
