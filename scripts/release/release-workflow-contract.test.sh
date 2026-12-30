#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

python3 - "${ROOT}" <<'PY'
import json
import re
import sys
import os
import subprocess
import tempfile
from pathlib import Path

root = Path(sys.argv[1])
workflows = {
    path.name: path.read_text(encoding="utf-8")
    for path in sorted((root / ".github/workflows").glob("*.yml"))
}
image = workflows["image-publish.yml"]
release = workflows["release.yml"]
release_publish = workflows["release-publish.yml"]
sign_attest = workflows["sign-attest.yml"]
ci = workflows["ci.yml"]
all_workflows = "\n".join(workflows.values())
deploy_readme = (root / "deploy/README.md").read_text(encoding="utf-8")
agents_reference = (root / "AGENTS.md").read_text(encoding="utf-8")
upgrade_runbook = (root / "docs/deployment/upgrade-2.260902.5-to-2.260908.20.md").read_text(encoding="utf-8")
errors: list[str] = []

# Run the workflow's actual version pipeline: trailing diagnostics must not SIGPIPE
# the executable under GitHub's bash -e -o pipefail shell.
version_line = next(line.strip() for line in workflows["build-tarballs.yml"].splitlines()
                    if 'ACTUAL=$("${STAGE}/omni" --version' in line)
with tempfile.TemporaryDirectory(prefix="tarball-version-") as stage:
    executable = Path(stage) / "omni"
    executable.write_text("#!/usr/bin/env bash\nset -euo pipefail\nprintf 'omni v2.260830.2\\n'\ndd if=/dev/zero bs=1048576 count=1 2>/dev/null\n")
    executable.chmod(0o755)
    result = subprocess.run(["bash", "-eo", "pipefail", "-c",
                             version_line + '\n[[ "$ACTUAL" == "2.260830.2" ]]'],
                            env={**os.environ, "STAGE": stage}, capture_output=True, text=True)
    if result.returncode:
        errors.append(f"tarball version pipeline truncated producer output (exit {result.returncode})")


def require(text: str, pattern: str, message: str) -> None:
    if re.search(pattern, text, flags=re.MULTILINE | re.DOTALL) is None:
        errors.append(message)


def uncommented(text: str) -> str:
    return "\n".join(line for line in text.splitlines() if not line.lstrip().startswith("#"))

def forbid(text: str, pattern: str, message: str) -> None:
    if re.search(pattern, text, flags=re.MULTILINE | re.DOTALL | re.IGNORECASE) is not None:
        errors.append(message)


def indentation(line: str) -> int:
    return len(line) - len(line.lstrip())


def permissions_at(lines: list[str], indent: int) -> dict[str, str] | None:
    prefix = " " * indent
    for index, line in enumerate(lines):
        if not line.startswith(f"{prefix}permissions:") or indentation(line) != indent:
            continue
        value = line.split(":", 1)[1].split("#", 1)[0].strip()
        if value == "{}":
            return {}
        if value in ("read-all", "write-all"):
            return {"*": value.removesuffix("-all")}
        permissions: dict[str, str] = {}
        for nested in lines[index + 1 :]:
            if not nested.strip() or nested.lstrip().startswith("#"):
                continue
            nested_indent = indentation(nested)
            if nested_indent <= indent:
                break
            match = re.match(r"^\s*([a-z-]+):\s*(read|write|none)(?:\s+#.*)?$", nested)
            if nested_indent == indent + 2 and match:
                permissions[match.group(1)] = match.group(2)
        return permissions
    return None


def job_blocks(text: str) -> dict[str, list[str]]:
    lines = text.splitlines()
    jobs_index = next(
        (index for index, line in enumerate(lines) if line == "jobs:"),
        None,
    )
    if jobs_index is None:
        return {}
    blocks: dict[str, list[str]] = {}
    current_name: str | None = None
    current_lines: list[str] = []
    for line in lines[jobs_index + 1 :]:
        if line.strip() and not line.lstrip().startswith("#") and indentation(line) == 0:
            break
        header = re.match(r"^  ([A-Za-z0-9_-]+):\s*(?:#.*)?$", line)
        if header:
            if current_name is not None:
                blocks[current_name] = current_lines
            current_name = header.group(1)
            current_lines = [line]
        elif current_name is not None:
            current_lines.append(line)
    if current_name is not None:
        blocks[current_name] = current_lines
    return blocks


def effective_job_permissions(text: str) -> dict[str, dict[str, str]]:
    lines = text.splitlines()
    workflow_permissions = permissions_at(lines, 0)
    if workflow_permissions is None:
        workflow_permissions = {}
    effective: dict[str, dict[str, str]] = {}
    for job_name, block in job_blocks(text).items():
        job_permissions = permissions_at(block, 4)
        effective[job_name] = (
            workflow_permissions.copy()
            if job_permissions is None
            else job_permissions
        )
    return effective


require(image, r"branches:\s*\[main\]", "promotion verification is not bound to main")
require(image, r"timeout-minutes:\s*[0-9]+", "promotion verification has no finite job timeout")
# The candidate is derived from the main tree, never hand-pinned (#1057):
# version from the package, SHA from the immutable tag, digest from the alias
# that provenance then binds to that SHA and to image-build.yml.
forbid(image, r"^\s+CANDIDATE_(?:VERSION|SHA|DIGEST):\s*\S", "promotion workflow hand-pins a candidate version, SHA, or digest")
require(image, r"candidate_version=\$\(jq -r \.version packages/cli/package\.json\)", "promotion workflow does not derive the candidate version from the tree")
require(image, r"candidate_sha=\$\(git rev-parse \"refs/tags/v\$\{candidate_version\}\^\{commit\}\"", "promotion workflow does not derive the candidate SHA from the immutable tag")
require(image, r"jq -r \.version \.well-known/latest\.json\)\" == \"\$\{candidate_version\}\"", "promotion workflow does not require the public channel pin to match the promoted version")
require(image, r"verify-promotion-candidate\.sh", "final image build inputs are not compared to the candidate")
require(image, r"name:\s*Checkout immutable candidate source[\s\S]{0,500}path:\s*release-candidate", "immutable OCI verification has no separate candidate checkout")
require(image, r"--source-digest\s+\"\$\{CANDIDATE_SHA\}\"", "release provenance is not bound to the derived candidate SHA")
require(image, r"verify-release-assets\.py", "existing public release asset inventory is not verified read-only")
require(image, r"cosign verify-blob", "existing release bundle signatures are not verified")
require(
    image,
    r'gh attestation verify "\$\{tarball\}" \\\n\s+--bundle "\$\{tarball\}\.provenance\.json" \\\n\s+--repo "\$\{GITHUB_REPOSITORY\}" \\\n\s+--source-digest "\$\{CANDIDATE_SHA\}" \\\n\s+--signer-workflow "\$\{GITHUB_REPOSITORY\}/\.github/workflows/sign-attest\.yml"',
    "existing release provenance bundles are not verified offline against the candidate source and signer",
)

for pattern, message in (
    (r"docker/build-push-action", "promotion workflow can rebuild the candidate"),
    (r"(?:packages|contents|actions|attestations|id-token):\s*write", "promotion workflow grants mutation permissions"),
    (r"\bgh\s+workflow\s+run\b", "promotion workflow dispatches a mutating publisher"),
    (r"\bgh\s+release\s+(?:create|edit|upload|delete)\b", "promotion workflow can republish a release"),
    (r"\bnpm\s+(?:publish|dist-tag)\b", "promotion workflow can publish or move an npm alias"),
    (r"\bgit\s+push\b", "promotion workflow can move a Git ref"),
    (r"\bgh\s+api\b[^\n]*(?:--method|-X)\s+(?:POST|PATCH|PUT|DELETE)", "promotion workflow performs a mutating API call"),
    (r"imagetools\s+create", "promotion workflow can create or retag an OCI manifest"),
    (r"\b(?:kubectl|helm\s+(?:upgrade|install)|docker\s+service\s+update|aws\s+)", "promotion workflow can mutate production infrastructure"),
):
    forbid(image, pattern, message)

# image-build.yml is the only public builder and the stable orchestrator: it
# mints one immutable candidate at an exact v* tag on explicit dispatch and
# never carries the retired push-to-main publication or the public pin.
image_build = workflows.get("image-build.yml", "")
require(image_build, r"^on:\n  workflow_dispatch:\n    inputs:\n      version:", "image builds are not dispatch-only")
forbid(uncommented(image_build), r"^  (?:push|pull_request|workflow_call|schedule):", "image build has an automatic trigger")
require(image_build, r"required: false\n        default: ''", "image selection does not default to the newest candidate")
require(image_build, r"releases/latest", "default image source is not the latest stable candidate")
require(image_build, r'version="\$\{tag#v\}"', "image input does not resolve a version tag")
require(image_build, r"verify-remote-tag\.sh[\s\S]{0,120}--mode exact", "image build lost exact remote tag binding")
require(image_build, r"verify-oci-release\.sh", "image build lost immutable source/package/chart preflight")
require(image_build, r"grep -qx 'publish_required=true'", "image build can overwrite a published version")
require(image_build, r"outputs: type=image,name=\$\{\{ env\.IMAGE \}\},push-by-digest=true,name-canonical=true,push=true", "platforms do not push only by digest")
forbid(image_build, r"^\s+tags:|cache-(?:from|to):|type=gha", "release image imports cache or tags a platform")
require(image_build, r"application/vnd\.oci\.image\.index\.v1\+json[\s\S]{0,600}\{\"linux/amd64\", \"linux/arm64\"\}", "image finalization lost the OCI index/platform check")
require(image_build, r"subject-digest: \$\{\{ steps\.merge\.outputs\.digest \}\}[\s\S]{0,300}push-to-registry: true", "merged index lost GitHub registry provenance")
require(image_build, r'\[\[ "\$\{GITHUB_REF\}" == "refs/tags/\$\{tag\}" \]\]', "image workflow no longer starts at its selected tag")
require(image_build, r'"\$\{sha\}" == "\$\{GITHUB_SHA\}"', "image source SHA is not the attestation event SHA")
require(image_build, r"gh attestation verify \"oci://\$\{IMAGE\}@\$\{DIGEST\}\"[\s\S]{0,300}--source-digest \"\$\{SOURCE_SHA\}\"", "on-demand image provenance is not independently verified")
require(image_build, r"group: image-build-version-\$\{\{ needs\.resolve\.outputs\.version \}\}\n      cancel-in-progress: false", "default and explicit requests can race the same version alias")
forbid(image_build, r"^\s+gh workflow run (?:release|version|release-stable)\.yml|^\s+npm (?:publish|dist-tag)", "image workflow still publishes software")
expected_image_build_permissions = {
    "resolve": {"contents": "read"},
    "build-push": {"contents": "read", "packages": "write"},
    "merge": {"contents": "read", "packages": "write", "id-token": "write", "attestations": "write"},
    "finalize": {"contents": "read", "packages": "read", "attestations": "read", "actions": "write"},
}
if effective_job_permissions(image_build) != expected_image_build_permissions:
    errors.append("on-demand image job permissions changed")
image_build_jobs = job_blocks(image_build)
build_job = "\n".join(image_build_jobs["build-push"])
merge_job = "\n".join(image_build_jobs["merge"])
finalize_job = "\n".join(image_build_jobs["finalize"])
require(merge_job, r"^    needs: \[resolve, build-push\]$", "index merge does not wait for every platform")
require(finalize_job, r"^    needs: \[resolve, merge\]$", "finalization does not wait for the attested merged index")
for output in ("digest", "version", "source_sha"):
    require(finalize_job, rf"needs\.merge\.outputs\.{output}", f"finalize lost merged {output} output")
require(merge_job, r"digest: \$\{\{ steps\.merge\.outputs\.digest \}\}", "merged digest output is not the created index digest")
require(merge_job, r"source_sha: \$\{\{ steps\.source\.outputs\.sha \}\}", "merge lost its validated source SHA output")
require(merge_job, r"verify-oci-release\.sh", "merge does not re-check alias absence before tagging")
require(merge_job, r"grep -qx 'publish_required=true'", "merge can overwrite an existing version alias")
require(merge_job, r"pattern: image-digest-\*\n\s+path: \$\{\{ runner\.temp \}\}/digests\n\s+merge-multiple: true", "merge does not download this run's platform digest artifacts")
require(build_job, r"name: image-digest-\$\{\{ matrix\.arch \}\}", "platform digest artifacts are not distinct")
forbid(build_job, r"imagetools\s+create|actions/attest-build-provenance", "a platform builder can tag or attest the combined index")
require(build_job, r"provenance: true", "platform builds lost BuildKit provenance")
require(merge_job, r"subject-digest: \$\{\{ steps\.merge\.outputs\.digest \}\}", "attestation is not bound to the merged index")
require(merge_job, r"EXPECTED_DIGEST: \$\{\{ steps\.merge\.outputs\.digest \}\}", "alias readback is not bound to the created index")
if image_build.count("docker buildx imagetools create") != 1:
    errors.append("candidate minting must create exactly one index alias")
require(merge_job, r'docker buildx imagetools create --tag "\$\{IMAGE\}:v\$\{VERSION\}"', "merge does not create only the exact version alias")
require(merge_job, r'--metadata-file "\$\{RUNNER_TEMP\}/merge-metadata.json"', "merge does not capture the created digest independently of alias readback")

native_check = workflows.get("image-native-check.yml", "")
require(native_check, r"^on:\n  pull_request:\n    paths:\n      - .github/workflows/image-build.yml\n      - deploy/Dockerfile\n      - .github/workflows/image-native-check.yml\n", "native PR check trigger or path filters changed")
forbid(native_check, r"^  (?:workflow_dispatch|push|pull_request_target|workflow_run|schedule):", "native PR check has a non-PR trigger")
require(native_check, r"^permissions: \{\}$", "native PR check inherits token permissions")
if effective_job_permissions(native_check) != {"build": {"contents": "read"}}:
    errors.append("native PR check must have exactly contents:read")
forbid(uncommented(native_check), r"docker/login-action|secrets\.|github\.token|attest|cache-(?:from|to):|type=gha|setup-qemu-action", "native PR check can authenticate, attest, cache, or emulate")
require(native_check, r"push: false", "native PR check can publish an image")
require(native_check, r"outputs: type=oci,dest=\$\{\{ runner\.temp \}\}/image-\$\{\{ matrix\.arch \}\}.tar", "native PR check does not export only a local OCI archive")
require(native_check, r"provenance: false\n\s+sbom: false", "native PR check produces attestations")
# Compare all compilation inputs, allowing only publication/metadata to differ.
# A new build arg, target, secret or action revision must not silently drift.
def build_inputs(workflow):
    match = re.search(r"uses: (docker/build-push-action@[0-9a-f]{40})[^\n]*\n        with:\n((?:          [^\n]*\n|            [^\n]*\n)+)", workflow)
    if not match:
        errors.append("cannot read native image build action inputs")
        return {}
    inputs = dict(re.findall(r"^          ([a-z-]+): (.*)$", match[2], re.MULTILINE))
    for field in ("push", "outputs", "provenance", "sbom", "labels"):
        inputs.pop(field, None)
    return {"action": match[1], **inputs}
expected_inputs = {"action": "docker/build-push-action@10e90e3645eae34f1e60eeb005ba3a3d33f178e8", "context": ".", "file": "deploy/Dockerfile", "platforms": "${{ matrix.platform }}"}
if build_inputs(build_job) != expected_inputs or build_inputs(native_check) != expected_inputs:
    errors.append("release and PR compilation inputs differ from the native build contract")
for workflow in (build_job, native_check):
    require(workflow, r"runs-on: \$\{\{ matrix\.runner \}\}", "native build does not use its matrix runner")
    require(workflow, r"- arch: amd64\n\s+platform: linux/amd64\n\s+runner: ubuntu-latest\n\s+- arch: arm64\n\s+platform: linux/arm64\n\s+runner: ubuntu-24.04-arm", "native platform-to-runner mapping changed")
    forbid(workflow, r"setup-qemu-action", "native build uses emulation")
    require(workflow, r"docker/setup-buildx-action@8d2750c68a42422c14e847fe6c8ac0403b4cbd6f", "native builds use different Buildx setup actions")

software = workflows.get("release-stable.yml", "")
require(software, r"^on:\n  workflow_dispatch:\n    inputs:\n      version:", "software publisher is not tag-dispatched")
require(software, r'\[\[ "\$\{GITHUB_REF\}" == "refs/tags/v\$\{VERSION\}" \]\]', "software publication is not bound to its exact tag")
require(software, r"verify-tag-ruleset\.py", "software publication lost tag immutability enforcement")
require(software, r"verify-remote-tag\.sh[\s\S]{0,120}--mode exact", "software publication lost remote tag binding")
require(software, r"gh workflow run release\.yml[\s\S]{0,300}--field channel=stable[\s\S]{0,200}orchestrator_run_id=", "software orchestrator does not dispatch the stable release")
require(software, r"verify-release-assets\.py", "existing stable release assets are not verified before reuse")
require(software, r"cosign verify-blob", "existing stable release signatures are not verified")
require(software, r'--certificate-identity\s+"https://github\.com/\$\{GITHUB_REPOSITORY\}/\.github/workflows/sign-attest\.yml@refs/tags/v\$\{VERSION\}"', "existing release signer identity is not exact")
require(software, r"reconcile-npm-stable\.sh[\s\S]{0,200}--verify-only", "software publication does not verify an existing npm artifact")
require(software, r"for attempt in 1 2 3; do[\s\S]{0,2000}grep -q 'npm_registry_transient'", "software publication lost bounded transient-only retries")
require(software, r"gh workflow run version\.yml[\s\S]{0,200}--ref \"refs/tags/v\$\{VERSION\}\"[\s\S]{0,100}--field stable_publish_only=true", "stable npm is not dispatched at its candidate tag")
require(software, r"gh run list[\s\S]{0,200}--event workflow_dispatch", "publisher run resolution does not use the API run list")
require(software, r"gh workflow run pin-candidate\.yml", "software publication does not hand off its software pin")
# #2002: gh run watch asks every 3 seconds, which used up the API limit of the
# token while a macOS build waited for a runner, and the release stopped.
# Whole lines, so that a comment, a negation or an ignored exit code does not pass.
require(software, r'^ +scripts/release/wait-for-run\.sh "\$\{release_run_id\}" --retry-unstarted 2\n +fi$', "software publication does not repeat a build that never got a runner")
require(software, r'^ +if scripts/release/wait-for-run\.sh "\$\{npm_run_id\}"; then\n +exit 0$', "software publication does not wait for stable npm with few API calls")
require(software, r"^    timeout-minutes: 240$", "software publication cannot outlast three waits for a runner and the npm job")
forbid(uncommented(software), r"gh run watch", "software publication polls the API every few seconds")
if not (0 <= software.find("- name: Write candidate receipt") < software.find("- name: Dispatch the candidate pin") < software.find("- name: Install dependencies for stable npm verification")):
    errors.append("software pin must follow the stable release receipt before any npm work")
forbid(uncommented(software), r"oci://|imagetools|docker/|expected_digest|image-build\.yml", "software publication still depends on an image")
if effective_job_permissions(software) != {"publish": {"contents": "read", "attestations": "read", "actions": "write"}}:
    errors.append("software publication permissions changed")
require(software, r"environment: release", "software publication lost its existing protected environment")
for other in ("release.yml", "release-publish.yml", "version.yml"):
    require(workflows[other], r"verify-orchestrator-run\.py[\s\S]{0,300}--expected-workflow \.github/workflows/release-stable\.yml\s*\\\n\s+--allowed-event workflow_dispatch", f"{other} lost exact software orchestrator authorization")
    forbid(uncommented(workflows[other]), r"oci://|expected_digest|imagetools", f"{other} still requires an image for software publication")
for workflow in (image, software, ci):
    if workflow is not image_build:
        forbid(uncommented(workflow), r'gh attestation verify "oci://', "software promotion still waits for image provenance")

# image-dev.yml is the dev image channel: one image per merged PR to dev. It
# has no push trigger (no paths filter, no branches filter), so a direct
# commit to dev never builds. It is a local reusable workflow: version.yml
# calls it once per dev version cut with the bump commit it pushed to dev,
# and a manual dispatch rebuilds the dev head or one exact dev commit. Both
# entries take exactly one `ref` input, and the guard requires the resolved
# commit to be a full SHA reachable from origin/dev. It builds and attests
# that commit, pushes only the `dev-<sha12>` and floating `dev` aliases, and
# is never a candidate path. It must not be able to create a tag, a
# `v<version>` alias, a release, an npm publication, or public channel
# metadata, and it runs in no environment.
image_dev = workflows.get("image-dev.yml")
if image_dev is None:
    errors.append("dev image channel workflow image-dev.yml is missing")
else:
    require(image_dev, r"^on:\n  workflow_dispatch:\n    inputs:\n      ref:", "dev image channel is not dispatch-only")
    forbid(image_dev, r"^  workflow_call:", "dev image channel can be called automatically")
    forbid(image_dev, r"^  push:", "dev image channel can run on a push; images are built once per merged PR via the version.yml call, never per commit")
    forbid(image_dev, r"^\s+paths(?:-ignore)?:", "dev image channel carries a paths filter, which only makes sense for a push trigger it must not have")
    forbid(image_dev, r"^\s+branches(?:-ignore)?:", "dev image channel carries a branches filter, which only makes sense for a push trigger it must not have")
    forbid(image_dev, r"^  (?:schedule|repository_dispatch|workflow_run|merge_group|create|release|pull_request(?:_target)?):", "dev image channel has a trigger other than workflow_call and workflow_dispatch")
    forbid(image_dev, r"^    tags:", "dev image channel can run on a tag push")
    forbid(image_dev, r"refs/tags", "dev image channel names a tag ref")
    forbid(image_dev, r"\bv\$\{", "dev image channel can push or name a v<version> alias")
    require(image_dev, r"^permissions:\s*\{\s*\}\s*$", "dev image channel does not clear top-level token permissions")
    require(image_dev, r"^    concurrency:\n      group: image-dev\n      cancel-in-progress: true", "dev image channel does not cancel superseded builds under one constant group (only the newest dev cut matters)")
    require(image_dev, r"timeout-minutes:\s*[0-9]+", "dev image channel has no finite job timeout")
    # The source is always the dev branch, never the calling ref: under the
    # version.yml call on a merged pull_request the caller's ref is the PR
    # merge ref. Full history so the ancestry guard sees every dev commit.
    require(image_dev, r"actions/checkout@[0-9a-f]{40}[^\n]*\n\s+with:\n\s+ref: dev\n\s+fetch-depth: 0\n\s+persist-credentials: false", "dev image channel does not check out the dev branch with full history and without persisted credentials")
    forbid(image_dev, r"^\s+ref: \$\{\{ (?:github\.(?:ref|sha|head_ref)|inputs\.ref) \}\}", "dev image channel checks out the calling ref or the unverified input instead of the dev branch")
    require(image_dev, r"- name: Resolve and require a commit on dev\n\s+id: guard\n\s+env:\n\s+REQUESTED_REF: \$\{\{ inputs\.ref \}\}\n", "dev image channel guard does not read the `ref` input through env")
    require(image_dev, r"dev_head=\$\(git rev-parse \"refs/remotes/origin/dev\^\{commit\}\"\)", "dev image channel guard does not resolve the dev head from origin/dev")
    require(image_dev, r"target=\"\$\{REQUESTED_REF:-\$\{dev_head\}\}\"", "dev image channel guard does not default an empty `ref` to the dev head")
    require(image_dev, r"\[\[ \"\$\{target\}\" =~ \^\[0-9a-f\]\{40\}\$ \]\] \|\| \{", "dev image channel guard does not require a full 40-hex commit SHA")
    require(image_dev, r"git merge-base --is-ancestor \"\$\{target\}\" origin/dev \|\| \{", "dev image channel guard does not require the commit to be on the dev branch")
    require(image_dev, r"git checkout --detach \"\$\{target\}\"", "dev image channel guard does not check out the resolved dev commit")
    require(image_dev, r"echo \"sha=\$\{target\}\" >> \"\$GITHUB_OUTPUT\"\n\s+echo \"sha12=\$\{target:0:12\}\" >> \"\$GITHUB_OUTPUT\"", "dev image channel does not derive the immutable alias from the resolved dev commit SHA")
    require(image_dev, r"- name: Bind the checked-out source to the resolved dev commit\n\s+env:\n\s+TARGET_SHA: \$\{\{ steps\.guard\.outputs\.sha \}\}\n[\s\S]{0,200}\[\[ \"\$\{source_sha\}\" == \"\$\{TARGET_SHA\}\" \]\] \|\| \{", "dev image channel does not bind the checked-out tree to the resolved dev commit")
    # Non-comment lines only: the workflow's comments explain why the
    # calling ref is the wrong identity, and may name it.
    image_dev_code = "\n".join(line for line in image_dev.splitlines() if not line.lstrip().startswith("#"))
    forbid(image_dev_code, r"GITHUB_SHA|github\.sha|GITHUB_REF\b|github\.ref\b", "dev image channel derives identity from the calling ref or SHA, which is the PR merge ref under the version.yml call")
    require(image_dev, r"docker/build-push-action@[0-9a-f]{40}", "dev image channel does not build with the pinned build-push action")
    require(image_dev, r"platforms:\s*linux/amd64,linux/arm64", "dev image channel does not build both supported platforms")
    require(image_dev, r"^\s+push: true\n(?:\s+#[^\n]*\n)*\s+tags: \|\n\s+\$\{\{ env\.IMAGE \}\}:dev-\$\{\{ steps\.guard\.outputs\.sha12 \}\}\n\s+\$\{\{ env\.IMAGE \}\}:dev\n", "dev image channel does not push exactly the dev-<sha12> and floating dev aliases")
    require(image_dev, r"org\.opencontainers\.image\.revision=\$\{\{ steps\.guard\.outputs\.sha \}\}\n\s+org\.opencontainers\.image\.version=dev-\$\{\{ steps\.guard\.outputs\.sha12 \}\}", "dev image channel does not label the image with the resolved dev commit identity")
    require(image_dev, r"verify-oci-alias\.sh \\\n\s+--image \"\$\{IMAGE\}\" --tag \"dev-\$\{SHA12\}\" --expected-digest \"\$\{EXPECTED_DIGEST\}\"", "dev image channel does not read back the immutable dev alias digest")
    require(image_dev, r"verify-oci-alias\.sh \\\n\s+--image \"\$\{IMAGE\}\" --tag dev --expected-digest \"\$\{EXPECTED_DIGEST\}\"", "dev image channel does not read back the floating dev alias digest")
    require(image_dev, r"actions/attest-build-provenance@[0-9a-f]{40}[\s\S]{0,300}push-to-registry:\s*true", "dev image channel does not register GitHub provenance in the registry")
    require(image_dev, r"echo \"DEV_IMAGE_DIGEST=\$\{DIGEST\}\"", "dev image channel does not print the digest the GitOps pin consumes")
    for pattern, message in (
        (r"\bgh\s+workflow\s+run\b", "dev image channel dispatches a publisher"),
        (r"\bgh\s+release\b", "dev image channel touches a GitHub release"),
        (r"\bnpm\s+(?:publish|dist-tag)\b", "dev image channel can publish or move an npm alias"),
        (r"\bgit\s+(?:push|tag)\b", "dev image channel can move or create a Git ref"),
        (r"\bgh\s+api\b[^\n]*(?:--method|-X)\s+(?:POST|PATCH|PUT|DELETE)", "dev image channel performs a mutating API call"),
        (r"secrets\.", "dev image channel reads a repository secret instead of github.token"),
        (r"secrets:\s*inherit", "dev image channel inherits repository secrets"),
        (r"^\s+environment:", "dev image channel runs in a protected environment; dev is not gated"),
        (r"contents:\s*write", "dev image channel grants a Git-writing token"),
        (r"actions:\s*write", "dev image channel grants a dispatching token"),
        (r"\.well-known", "dev image channel touches public channel metadata"),
        (r"imagetools\s+create", "dev image channel can retag an OCI manifest"),
        (r"persist-credentials:\s*true", "dev image channel persists checkout credentials"),
        (r"\b(?:kubectl|helm\s+(?:upgrade|install)|docker\s+service\s+update|aws\s+)", "dev image channel can mutate infrastructure"),
        (r"^\s+(?:[A-Z_]+=\S+\s+)?scripts/release/verify-(?:promotion-candidate|oci-release)\.sh\b", "dev image channel runs a promotion candidate verifier"),
    ):
        forbid(image_dev, pattern, message)
    expected_image_dev_permissions = {
        "build-push-dev": {"contents": "read", "packages": "write", "id-token": "write", "attestations": "write"},
    }
    image_dev_permissions = effective_job_permissions(image_dev)
    if set(image_dev_permissions) != set(expected_image_dev_permissions):
        errors.append(f"dev image channel job set changed: {sorted(image_dev_permissions)}")
    for job_name, expected in expected_image_dev_permissions.items():
        actual = image_dev_permissions.get(job_name)
        if actual != expected:
            errors.append(f"dev image channel job {job_name} permissions are {actual}, expected exactly {expected}")
    # Only the candidate minter may sign OCI provenance that the stable
    # publishers accept; nothing may name image-dev.yml as a signer.
    forbid(all_workflows, r"--signer-workflow\s+\"\$\{GITHUB_REPOSITORY\}/\.github/workflows/image-dev\.yml\"", "a workflow treats the dev image channel as the candidate OCI signer")


# Tarball provenance is GitHub-native and produced in-repo. The repository
# requires every action to be pinned to a full-length commit SHA; the SLSA
# generator reusable workflow references its own helper actions by tag, so it
# fails that rule inside the callee where no caller pin can reach. The signing
# workflow attests each tarball with the pinned action, ships the bundle as
# <tarball>.provenance.json, self-verifies it offline, and never needs a
# Git-writing token.
forbid(
    all_workflows,
    r"slsa-framework/|slsa-verifier|\.intoto\.jsonl",
    "a workflow still depends on the SLSA generator, slsa-verifier, or the retired .intoto.jsonl asset",
)
require(
    sign_attest,
    r"actions/attest-build-provenance@[0-9a-f]{40}[^\n]*\n\s+with:\n\s+subject-path:\s*dist/omni-\$\{\{ needs\.prepare\.outputs\.version \}\}-\$\{\{ matrix\.platform \}\}\.tar\.gz",
    "tarball signing does not attest each platform tarball with the pinned GitHub-native provenance action",
)
require(
    sign_attest,
    r"ATTEST_BUNDLE_PATH:\s*\$\{\{ steps\.attest\.outputs\.bundle-path \}\}",
    "tarball signing does not stage the attestation bundle from the action's bundle-path output",
)
require(
    sign_attest,
    r'gh attestation verify "\$\{TARBALL\}" \\\n\s+--bundle "\$\{TARBALL\}\.provenance\.json" \\\n\s+--repo "\$\{GITHUB_REPOSITORY\}" \\\n\s+--source-digest "\$\{GITHUB_SHA\}" \\\n\s+--signer-workflow "\$\{GITHUB_REPOSITORY\}/\.github/workflows/sign-attest\.yml"',
    "tarball signing does not self-verify the shipped provenance bundle offline against the release source and signer",
)
require(
    sign_attest,
    r'gh attestation verify "\$\{MUTATED\}" \\\n\s+--bundle "\$\{TARBALL\}\.provenance\.json"',
    "tarball signing tamper self-test does not require the provenance bundle to reject a mutated tarball",
)
require(
    sign_attest,
    r"\.tar\.gz\.bundle\n\s+dist/omni-\$\{\{ needs\.prepare\.outputs\.version \}\}-\$\{\{ matrix\.platform \}\}\.tar\.gz\.provenance\.json\n\s+retention-days",
    "tarball signing does not upload the provenance bundle beside the tarball and cosign bundle",
)
forbid(sign_attest, r"contents:\s*write", "tarball signing grants a Git-writing token")
release_sign_call = "\n".join(job_blocks(release).get("sign-attest", []))
require(release_sign_call, r"^\s+contents:\s*read", "release orchestration does not call tarball signing with a read-only contents token")
forbid(release_sign_call, r"contents:\s*write", "release orchestration still grants tarball signing a Git-writing token")
require(
    release_publish,
    r'for suffix in "" \.bundle \.provenance\.json; do',
    "release publication inventory does not expect the provenance bundle per platform",
)
require(
    release_publish,
    r'gh attestation verify "\$\{tarball\}" \\\n\s+--bundle "\$\{provenance\}" \\\n\s+--repo "\$\{REPOSITORY\}" \\\n\s+--source-digest "\$\{GITHUB_SHA\}" \\\n\s+--signer-workflow "\$\{REPOSITORY\}/\.github/workflows/sign-attest\.yml"',
    "release publication does not verify every provenance bundle offline against the release source before publishing",
)

if re.search(r"\bhomolog\b", all_workflows, flags=re.IGNORECASE):
    errors.append("active workflows still encode a homolog branch or channel")

for workflow_name in ("image-publish.yml", "release-publish.yml"):
    workflow = workflows[workflow_name]
    forbid(workflow, r"\bgit\s+push\b[^\n]*\bmain\b|\bgit\s+push\s+origin\s+HEAD:main", f"{workflow_name} remains a direct-main writer")
    forbid(workflow, r"VERSION_BUMP_PAT", f"{workflow_name} still requests the direct-main writer credential")

forbid(release_publish, r"\.well-known/|MANIFEST_FILES|release-manifest", "release publication still owns public channel metadata")
require(release_publish, r"release_id=\$\(gh release view \"v\$\{VERSION\}\"[\s\S]{0,120}--json databaseId", "post-upload readback does not resolve the draft release id")
require(release_publish, r"gh api \"repos/\$\{GITHUB_REPOSITORY\}/releases/\$\{release_id\}\"", "post-upload readback is not by release id")
forbid(release_publish, r"releases/tags/v\$\{VERSION\}\" \\\n\s*> \"\$\{RUNNER_TEMP\}/uploaded-release\.json\"", "post-upload readback looks up a draft by tag")
forbid(all_workflows, r"values-prod-gitops\.yaml|pin-production-image\.sh", "a workflow still treats the public repo as production pin authority")
if (root / "deploy/helm/omni/values-prod-gitops.yaml").exists():
    errors.append("public canonical production pin still exists")
if (root / "scripts/release/pin-production-image.sh").exists():
    errors.append("obsolete production-pin writer helper still exists")

for name, document in (
    ("deploy/README.md", deploy_readme),
    ("AGENTS.md", agents_reference),
):
    require(document, r"direct `dev` → `main`", f"{name} does not state the direct dev-to-main public topology")
    require(document, r"`main`[^\n]*verification-only", f"{name} does not identify main as verification-only")
    require(document, r"HML[\s\S]{0,160}legacy/reference-only", f"{name} does not identify HML as legacy/reference-only")
    require(document, r"`hml\.omni\.khal\.ai` is the legacy HML endpoint", f"{name} does not name the literal legacy HML endpoint")
    require(document, r"This change neither mutates nor cleans it up", f"{name} does not preserve the legacy HML endpoint verbatim")
    require(document, r"Production\s+authority[\s\S]{0,160}separate/private", f"{name} does not identify separate/private production authority")

for pattern, message in (
    (r"\bhomolog branch\b", "documentation still describes a homolog branch"),
    (r"`:homolog` tag", "documentation still describes a homolog image tag"),
    (r"\btwo-hop\b", "documentation still describes a two-hop promotion"),
    (r"\bdormant\b[^\n]*\bworkflows?\b", "documentation still describes dormant workflow plumbing"),
    (r"v-tags published on merge to `main`", "documentation still says main publishes version tags"),
    (r"`main` is production", "documentation still identifies main as production authority"),
    (r"`main` merge triggers release-please", "documentation still says main merge publishes a release"),
):
    forbid(f"{deploy_readme}\n{agents_reference}", pattern, message)

forbid(deploy_readme, r"make -C deploy deploy REALM=homolog", "deployment guide still instructs an HML deployment")
forbid(deploy_readme, r"helm upgrade --install omni[^`]*values-homolog", "deployment guide still instructs an HML co-tenant deployment")

require(
    upgrade_runbook,
    r"--set-string 'image\.digest=sha256:<64-lowercase-hex>'",
    "upgrade runbook does not prescribe the chart's supported image.digest field",
)
require(
    upgrade_runbook,
    r"image\.digest must be a lowercase sha256 digest \(sha256 followed by 64 hexadecimal characters\)",
    "upgrade runbook does not quote the exact invalid-digest renderer failure",
)
require(
    upgrade_runbook,
    r"Refuse the render unless[\s\S]{0,100}exactly[\s\S]{0,100}"
    r"`ghcr\.io/automagik-dev/omni-api@sha256:<64-lowercase-hex>`[\s\S]{0,100}tag-only API image",
    "upgrade runbook does not state the exact rendered-digest refusal contract",
)
require(
    upgrade_runbook,
    r"does not pin a public production digest or grant public production deployment authority",
    "upgrade runbook claims or omits the boundary around public production authority",
)
forbid(
    upgrade_runbook,
    r"set the repository to\s*`ghcr\.io/automagik-dev/omni-api@sha256`[^\n]*tag to the bare 64-hex digest",
    "upgrade runbook still prescribes the pre-image.digest repository/tag workaround",
)

version_workflow = workflows["version.yml"]
require(version_workflow, r"name:\s*Publish to npm via OIDC[^\n]*\n\s*if:\s*inputs\.candidate != true", "a candidate cut still publishes the version to npm next, which blocks the OIDC-only stable publish")
forbid(
    version_workflow,
    r"^concurrency:",
    "the version workflow still takes one workflow-level concurrency group for both its writer and its read-only publisher",
)
forbid(
    version_workflow,
    r"^\s*group:[^\n]*(?:github\.ref_name|github\.event\.pull_request\.base\.ref)",
    "version concurrency is keyed by the trigger ref instead of the branch the job writes",
)
require(
    version_workflow,
    r"^  auto-version:\n    name: Auto Version\n(?:    #[^\n]*\n)*"
    r"    concurrency:\n      group: version-dev\n      cancel-in-progress: false\n",
    "the dev version writer does not serialize every trigger under one constant version-dev group",
)

# A merged PR labelled `no-release` skips the dev release. The check lives only
# in the merged-PR clause, so dispatch and candidate cuts never read it and an
# unlabelled merge still bumps.
require(
    version_workflow,
    r"^    if: >-\n"
    r"      \(github\.event_name == 'workflow_dispatch' && inputs\.stable_publish_only != true\) \|\|\n"
    r"      \(github\.event_name == 'push' && inputs\.candidate == true\) \|\|\n"
    r"      \(github\.event_name == 'pull_request' &&\n"
    r"       github\.event\.pull_request\.merged == true &&\n"
    r"       github\.event\.pull_request\.base\.ref == 'dev' &&\n"
    r"       github\.event\.pull_request\.head\.repo\.full_name == github\.repository &&\n"
    r"       !contains\(github\.event\.pull_request\.labels\.\*\.name, 'no-release'\)\)\n",
    "the auto-version job does not skip a merged PR labelled no-release, or the label check reaches past the merged-PR clause",
)

# Bounded fresh-tip retry (#1624 review). dev can move between the checkout and
# the bump push (a no-release merge runs no writer; a direct commit never queues
# in version-dev), and the rejected non-fast-forward push used to lose that
# release. Each attempt must derive the version inside the loop from freshly
# fetched tags, retry only on git's non-fast-forward status for the dev ref,
# keep an update that landed although git reported failure, and stop after three.
prepare_dev_version = (root / "scripts/release/prepare-dev-version.sh").read_text(encoding="utf-8")
require(
    prepare_dev_version,
    r'EXISTING=\$\(git tag --list "v2\.\$\{TODAY\}\.\*" \| wc -l\)\n',
    "prepare-dev-version.sh does not derive the build number from this checkout's tags",
)
require(prepare_dev_version, r'^printf \x27%s\\n\x27 "\$\{VERSION\}"\n\Z', "prepare-dev-version.sh does not print the version as its last stdout line")
forbid(version_workflow, r"- name: Derive version\n|steps\.version\.outputs", "the version is derived once outside the bump retry loop, so a retry would reuse a stale number")
require(
    version_workflow,
    r"- name: Commit and tag\n        id: bump\n[\s\S]{0,600}?"
    r"          MAX_ATTEMPTS=3\n          attempt=1\n          while :; do\n"
    r"            BASE_SHA=\$\(git rev-parse \"HEAD\^\{commit\}\"\)\n"
    r"            VERSION=\$\(scripts/release/prepare-dev-version\.sh \| tail -n 1\)\n"
    r"[\s\S]{0,2400}?"
    r"            PUSH_STATUS=\$\(mktemp\)\n"
    r"            if git -c http\.https://github\.com/\.extraheader= \\\n"
    r"              push --porcelain \"https://x-access-token:\$\{VERSION_WRITER_TOKEN\}@github\.com/\$\{GITHUB_REPOSITORY\}\.git\" \\\n"
    r"              \"HEAD:refs/heads/\$\{PUSH_REF\}\" > \"\$\{PUSH_STATUS\}\"; then\n"
    r"              cat \"\$\{PUSH_STATUS\}\"\n              break\n            fi\n"
    r"            cat \"\$\{PUSH_STATUS\}\"\n\n"
    r"            git -c http\.https://github\.com/\.extraheader= \\\n"
    r"              fetch [^\n]*\n"
    r"              \"\+refs/heads/\$\{PUSH_REF\}:refs/remotes/origin/\$\{PUSH_REF\}\"\n"
    r"            FRESH_SHA=\$\(git rev-parse \"refs/remotes/origin/\$\{PUSH_REF\}\^\{commit\}\"\)\n"
    # A landed update whose acknowledgement was lost is kept, never re-bumped.
    r"            if git merge-base --is-ancestor \"\$\{BUMP_SHA\}\" \"\$\{FRESH_SHA\}\"; then\n"
    r"              echo \"::warning::[^\n]*\"\n              break\n            fi\n"
    # Only git's own non-fast-forward status for the dev ref admits a retry.
    r"            if ! awk -F '\\t' -v ref=\"HEAD:refs/heads/\$\{PUSH_REF\}\" \\\n"
    r"              '\$1 == \"!\" && \$2 == ref && \(\$3 == \"\[rejected\] \(fetch first\)\" \|\| \$3 == \"\[rejected\] \(non-fast-forward\)\"\) \{ found = 1 \} END \{ exit !found \}' \\\n"
    r"              \"\$\{PUSH_STATUS\}\"; then\n"
    r"              echo \"::error::[^\n]*\"\n              exit 1\n            fi\n"
    r"            if \(\( attempt >= MAX_ATTEMPTS \)\); then\n              echo \"::error::[^\n]*\"\n              exit 1\n            fi\n"
    r"            echo \"::warning::[^\n]*\"\n"
    r"            git tag -d \"v\$\{VERSION\}\"\n"
    r"            git -c http\.https://github\.com/\.extraheader= \\\n"
    r"              fetch --force [^\n]*\n"
    r"              \"\+refs/tags/\*:refs/tags/\*\"\n"
    r"            git reset --hard \"\$\{FRESH_SHA\}\"\n"
    r"            attempt=\$\(\(attempt \+ 1\)\)\n"
    r"          done\n",
    "the dev bump push has no bounded fresh-tip retry: at most 3 attempts, each recomputing the version inside the loop, retrying only on a non-fast-forward rejection of dev, keeping a landed bump, failing loudly otherwise",
)
require(
    version_workflow,
    # Only 4-space-indented or blank lines, so this cannot reach past
    # publish-stable into a job appended after it.
    r"^  publish-stable:\n(?:(?:    [^\n]*)?\n)*?"
    r"    concurrency:\n      group: version-stable-publish-\$\{\{ inputs\.expected_version \}\}\n",
    "the read-only stable publisher shares the dev writer's concurrency group",
)

# A candidate cut must not publish the dev prerelease that would make its tag
# unmintable; the merged-PR path never sets the flag and stays a dev cut.
require(
    version_workflow,
    r"^  workflow_dispatch:\n    inputs:\n      candidate:\n        description: '[^\n]*'\n        type: boolean\n        default: false\n",
    "the version workflow has no boolean candidate dispatch input",
)
require(
    version_workflow,
    r"- name: Dispatch release pipeline for the new tag\n(?:        [^\n]*\n)*?          CANDIDATE: \$\{\{ inputs\.candidate \}\}\n[\s\S]{0,600}"
    r"if \[\[ \"\$\{CANDIDATE\}\" == \"true\" \]\]; then\n\s+echo \"[^\n]*release-stable\.yml[^\n]*\"\n\s+exit 0\n\s+fi\n[\s\S]{0,200}gh workflow run release\.yml",
    "the version workflow dispatches the dev prerelease even for a candidate cut",
)

# Image production is never called from software publication or merge workflows.
for other_name, other in workflows.items():
    if other_name in ("image-build.yml", "image-dev.yml"):
        continue
    forbid(uncommented(other), r"uses:\s*\./\.github/workflows/image-(?:build|dev)\.yml|gh\s+workflow\s+run\s+image-(?:build|dev)\.yml", f"{other_name} automatically produces an image")

require(release, r"authorize:[\s\S]{0,200}timeout-minutes:\s*[0-9]+", "release authorization has no finite timeout")
require(release, r"bare tag pushes do not release", "release workflow still misstates bare-tag authorization")

latest = json.loads((root / ".well-known/latest.json").read_text(encoding="utf-8"))
dev = json.loads((root / ".well-known/dev.json").read_text(encoding="utf-8"))
# pin-candidate.yml writes both manifests from the verified release, so the
# contract is structural and cross-checked, never a literal version (#1057).
for channel, document in (("stable", latest), ("dev", dev)):
    if document.get("channel") != channel:
        errors.append(f"{channel} public manifest has the wrong channel")
    pinned_version = str(document.get("version", ""))
    if re.fullmatch(r"(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)", pinned_version) is None:
        errors.append(f"{channel} public manifest version {pinned_version!r} is not a canonical dotted version")
    if re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z", str(document.get("released_at", ""))) is None:
        errors.append(f"{channel} public manifest does not carry the release's published_at timestamp")
    if not str(document.get("tarball_base", "")).endswith(f"/releases/download/v{pinned_version}"):
        errors.append(f"{channel} public manifest tarball base does not match its own pinned version")
if latest.get("version") != dev.get("version") or latest.get("released_at") != dev.get("released_at"):
    errors.append("stable and dev public manifests are pinned to different candidates")
if (root / ".well-known/homolog.json").exists():
    errors.append("retired homolog public channel metadata still exists")

for gate in (
    "release-workflow-contract.test.sh",
    "stable-release-order.test.sh",
    "release-notes-body-guard.test.sh",
    "verify-promotion-candidate.test.sh",
    "verify-oci-release.test.sh",
    "verify-release-source.test.sh",
    "verify-release-assets.test.sh",
    "verify-orchestrator-run.test.sh",
    "verify-npm-stable-state.test.sh",
    "verify-npm-artifact.test.sh",
    "reconcile-npm-stable.test.sh",
    "verify-remote-tag.test.sh",
    "verify-tag-ruleset.test.sh",
    "verify-oci-alias.test.sh",
    "authorize-release-entry.test.sh",
    "verify-version-only-diff.test.sh",
    "verify-release-state.test.sh",
    "test-helm-image-digest.sh",
    "test-helm-replicas.sh",
):
    if gate not in ci:
        errors.append(f"protected CI does not invoke {gate}")
require(ci, r"actionlint[^\n]*\.github/workflows/\*\.yml", "protected CI does not actionlint every workflow")
# Tool downloads flake with 403/504 and must retry instead of blocking releases (#1140).
for line in ci.splitlines():
    if re.search(r"\bcurl\b.*(?:releases/download|get\.helm\.sh|autopg/main/install\.sh)", line) and "--retry 5 --retry-all-errors" not in line:
        errors.append(f"protected CI tool download does not retry: {line.strip()}")

# The promotion pin gate: a stale candidate pin must fail ON the promotion PR
# (base main), not after the merge — image-publish.yml only runs on push to
# main, so without this gate build-input drift is discovered when main is
# already red. The gate compares the pinned CANDIDATE_VERSION to the tree's
# package version and binds the candidate to the PR merge commit with the
# same verifier the post-merge workflow runs.
require(ci, r"^  promotion-pin-gate:", "protected CI has no pre-merge promotion pin gate")
require(
    ci,
    r"^  promotion-pin-gate:\n(?:(?:    [^\n]*)?\n)*?    if: github\.base_ref == 'main'\n",
    "the promotion pin gate is not restricted to promotion PRs (base main)",
)
require(
    ci,
    r"^  promotion-pin-gate:\n(?:(?:    [^\n]*)?\n)*?\s+fetch-depth: 0\n\s+fetch-tags: true\n\s+persist-credentials: false\n",
    "the promotion pin gate cannot resolve the candidate commit and immutable tag (full history, tags, no persisted credentials)",
)
require(ci, r"candidate_version=\$\(jq -r \.version packages/cli/package\.json\)", "the promotion pin gate does not derive the candidate version from the tree")
require(ci, r"candidate_sha=\$\(git rev-parse \"refs/tags/v\$\{candidate_version\}\^\{commit\}\"", "the promotion pin gate does not derive the candidate SHA from the immutable tag")
forbid(ci, r"sed -n 's/\^\[\[:space:\]\]\*CANDIDATE_", "the promotion pin gate still parses a hand-pasted candidate pin")
require(
    ci,
    r"verify-promotion-candidate\.sh \\\n\s+--candidate-sha \"\$\{candidate_sha\}\" \\\n\s+--final-sha \"\$\(git rev-parse 'HEAD\^\{commit\}'\)\"",
    "the promotion pin gate does not bind the derived candidate to the PR merge commit",
)
require(ci, r"pinned_version=\$\(jq -r \.version \.well-known/latest\.json\)", "the promotion pin gate does not require the public channel pin to match the promoted version")
require(ci, r"candidate=true", "the promotion pin gate error text does not name the one true minting path")

# pin-candidate.yml is the only writer of the public channel pins: it
# re-verifies the candidate from public state (tag, attested alias, stable
# release), writes exactly four files (the three public channel pins and the
# market index listing Omni's plugins at the candidate), and pushes to dev
# with the same machine credential and concurrency group as version.yml's bump. Its
# github.token stays read-only and it never builds, tags, or publishes.
pin_candidate = workflows.get("pin-candidate.yml")
if pin_candidate is None:
    errors.append("candidate pin workflow pin-candidate.yml is missing")
else:
    require(pin_candidate, r"^on:\n  workflow_dispatch:\n    inputs:\n      version:", "candidate pin is not a dispatch-only workflow keyed by an exact version input")
    forbid(pin_candidate, r"^  (?:push|pull_request(?:_target)?|workflow_run|schedule|release):", "candidate pin has a trigger other than workflow_dispatch")
    require(pin_candidate, r"^permissions:\s*\{\s*\}\s*$", "candidate pin does not clear top-level token permissions")
    require(pin_candidate, r"^concurrency:\n  group: version-dev\n  cancel-in-progress: false", "candidate pin does not serialize with the dev version writer under the version-dev group")
    require(pin_candidate, r"timeout-minutes:\s*[0-9]+", "candidate pin has no finite job timeout")
    require(pin_candidate, r"actions/checkout@[0-9a-f]{40}[^\n]*\n\s+with:\n\s+ref: dev\n\s+fetch-depth: 0\n\s+fetch-tags: true\n\s+persist-credentials: false", "candidate pin does not check out dev with full history and tags and without persisted credentials")
    require(pin_candidate, r"candidate_sha=\$\(git rev-parse \"refs/tags/v\$\{VERSION\}\^\{commit\}\"", "candidate pin does not resolve the candidate from the immutable tag")
    require(pin_candidate, r"verify-remote-tag\.sh[\s\S]{0,120}--mode exact", "candidate pin does not bind the remote tag to the candidate")
    require(pin_candidate, r"== \$'false\\tfalse' \]\] \|\| \{", "candidate pin does not require a public stable release at the tag")
    require(pin_candidate, r'if \[\[ "\$\{IMAGE_ONLY\}" != "true" && "\$\{tree_version\}" != "\$\{VERSION\}" \]\]', "software pin does not refuse an obsolete candidate")
    require(pin_candidate, r"- name: Verify and pin the on-demand image in Helm\n\s+if: inputs.image_only == true", "image pin can verify OCI during software pinning")
    require(pin_candidate, r"- name: Write the public channel pins\n\s+if: inputs.image_only != true", "image-only pin can rewrite software metadata")
    require(pin_candidate, r"- name: List the candidate's plugins in the market index\n\s+if: inputs.image_only != true", "image-only pin can rewrite plugin metadata")
    require(pin_candidate, r'git add deploy/helm/omni/values\.yaml\n\s+else\n\s+git add \.well-known/latest\.json \.well-known/dev\.json marketplace/automagik\.json', "pin modes do not stage disjoint file sets")
    require(pin_candidate, r'--source-digest "\$\{SOURCE_SHA\}"', "image-only pin does not verify the selected tag source")
    require(pin_candidate, r"bun scripts/marketplace\.ts pin \"v\$\{VERSION\}\"\n\s+bun scripts/marketplace\.ts check\n", "candidate pin does not list Omni's plugins at the candidate's version in the market index")
    require(pin_candidate, r"bun install --frozen-lockfile --ignore-scripts\n", "candidate pin does not install the market tooling without install scripts (they could leave git hooks for the commit)")
    require(pin_candidate, r'git commit -m "chore\(release\): pin candidate v\$\{VERSION\}"', "candidate pin commit is not a conventional chore(release) commit")
    require(pin_candidate, r"VERSION_WRITER_TOKEN\}@github\.com/\$\{GITHUB_REPOSITORY\}\.git\" \\\n\s+\"HEAD:refs/heads/dev\"", "candidate pin does not push to dev with the machine writer credential")
    for pattern, message in (
        (r"docker/build-push-action", "candidate pin can build an image"),
        (r"(?:packages|actions|attestations|id-token|contents):\s*write", "candidate pin grants a mutating token permission"),
        (r"\bgh\s+workflow\s+run\b", "candidate pin dispatches a publisher"),
        (r"\bgh\s+release\b", "candidate pin touches a GitHub release"),
        (r"\bnpm\s+(?:publish|dist-tag)\b", "candidate pin can publish or move an npm alias"),
        (r"\bgit\s+tag\b", "candidate pin can create a tag"),
        (r"\bgh\s+api\b[^\n]*(?:--method|-X)\s+(?:POST|PATCH|PUT|DELETE)", "candidate pin performs a mutating API call"),
        (r"imagetools\s+create", "candidate pin can retag an OCI manifest"),
        (r"refs/heads/main", "candidate pin can write main"),
        (r"secrets:\s*inherit", "candidate pin inherits repository secrets"),
        (r"persist-credentials:\s*true", "candidate pin persists checkout credentials"),
        (r"\b(?:kubectl|helm\s+(?:upgrade|install)|docker\s+service\s+update|aws\s+)", "candidate pin can mutate infrastructure"),
    ):
        forbid(pin_candidate, pattern, message)
    expected_pin_permissions = {"pin": {"contents": "read", "packages": "read", "attestations": "read"}}
    pin_permissions = effective_job_permissions(pin_candidate)
    if pin_permissions != expected_pin_permissions:
        errors.append(f"candidate pin job permissions are {pin_permissions}, expected exactly {expected_pin_permissions}")

    require(pin_candidate, r"^  workflow_call:\n    inputs:\n      version:\n[\s\S]{0,500}    secrets:\n      VERSION_BUMP_PAT:\n        required: true\n", "candidate pin cannot be called in-run by release-candidate.yml with an explicit writer secret")

# release-candidate.yml (#1142): cut -> mint -> pin in one run, orchestration
# only. The cut and pin are local reusable calls; the mint stays a dispatch of
# image-build.yml because the stable publishers verify that exact dispatched
# run (path, event, in_progress) and build-push binds the tag ref.
release_candidate = workflows.get("release-candidate.yml")
if release_candidate is None:
    errors.append("one-shot candidate pipeline release-candidate.yml is missing")
else:
    require(release_candidate, r"^on:\n  push:\n    branches: \[dev\]\n  workflow_dispatch:\n\n", "candidate pipeline is not triggered by exactly a dev push and workflow_dispatch")
    require(release_candidate, r"^concurrency:\n  group: >-\n    \$\{\{ [^\n]*'release-candidate' \|\| format\('release-candidate-ignored-\{0\}', github\.run_id\) \}\}\n  cancel-in-progress: true\n", "candidate pipeline does not collapse eligible runs into one cancel-in-progress release-candidate group while isolating ignored pushes")
    require(release_candidate, r"^permissions:\s*\{\s*\}\s*$", "candidate pipeline does not clear top-level token permissions")
    # Loop guard: only the auto-bump subject fires; the candidate cut and the
    # pin commit under different subjects, so the pipeline never re-triggers.
    guard = "startsWith(github.event.head_commit.message, 'chore(version): bump to ')"
    if release_candidate.count(guard) != 2:
        errors.append("candidate pipeline concurrency group and verification job do not share the auto-bump subject guard")
    require(release_candidate, r"head_commit\.author\.email == 'github-actions\[bot\]@users\.noreply\.github\.com'", "candidate pipeline does not require the auto-bump author")
    require(version_workflow, r'git commit -m "chore\(version\): cut candidate \$\{VERSION\}"', "a candidate cut commits the auto-bump subject and would re-trigger the candidate pipeline")
    forbid("\n".join(line for line in release_candidate.splitlines() if not line.lstrip().startswith("#")), r"chore\(version\): cut candidate|chore\(release\): pin candidate", "candidate pipeline fires on its own candidate cut or pin commit")
    rc_jobs = job_blocks(release_candidate)
    if list(rc_jobs) != ["verify-bump", "cut", "mint", "pin"]:
        errors.append(f"candidate pipeline job set changed: {list(rc_jobs)}")
    verify_job = "\n".join(rc_jobs.get("verify-bump", []))
    require(verify_job, r"BEFORE: \$\{\{ github\.event\.before \}\}", "candidate verifier does not bind the previous dev tip")
    require(verify_job, r"gh api .*GITHUB_SHA.* --jq '\.parents\[\]\.sha'", "candidate verifier does not read all commit parents")
    require(verify_job, r'if \[\[ "\$\{parents\}" == "\$\{BEFORE\}" \]\]; then\n\s+echo "eligible=true"', "candidate verifier does not require exactly one matching parent")
    cut_job = "\n".join(rc_jobs.get("cut", []))
    require(cut_job, r"^    needs: verify-bump\n", "candidate cut does not depend on the verifier")
    require(cut_job, r"github.event_name == 'workflow_dispatch' \|\| needs\.verify-bump\.outputs\.eligible == 'true'", "candidate cut does not require verified automatic pushes")
    require(cut_job, r"^    uses: \./\.github/workflows/version\.yml\n", "candidate pipeline does not call version.yml for the cut")
    require(cut_job, r"^    with:\n      candidate: true\n", "candidate pipeline cut is not a candidate=true cut")
    mint_job = "\n".join(rc_jobs.get("mint", []))
    require(mint_job, r"^    needs: cut\n", "candidate pipeline mint does not follow the cut")
    require(mint_job, r'gh workflow run release-stable\.yml --repo "\$\{GITHUB_REPOSITORY\}" \\\n\s+--ref "refs/tags/\$\{tag\}" --field version="\$\{VERSION\}"', "candidate chain does not dispatch software at the exact tag")
    require(mint_job, r"^    timeout-minutes: 300$", "candidate pipeline gives up before the software publication does")
    require(mint_job, r"^ +gh run watch \"\$\{run_id\}\" --repo \"\$\{GITHUB_REPOSITORY\}\" --exit-status --interval 60$", "candidate pipeline does not wait for the mint to succeed, asking once a minute")
    pin_job = "\n".join(rc_jobs.get("pin", []))
    require(pin_job, r"^    needs: mint\n", "candidate pipeline pin does not follow the mint")
    # #1635: the pin runs once the stable release exists at the tag, even when
    # the mint failed later in its stable npm step; never on always().
    require(mint_job, r"stable_released: \$\{\{ steps\.release\.outputs\.stable_released \}\}", "candidate pipeline mint does not report whether the stable release exists")
    require(mint_job, r"- name: Check whether the stable release exists at the tag\n\s+id: release\n\s+if: \$\{\{ !cancelled\(\) \}\}", "candidate pipeline mint does not check the stable release after a failed mint without always()")
    require(mint_job, r"releases/tags/v\$\{VERSION\}[\s\S]{0,200}\[\[ \"\$\{state\}\" == \$'false\\tfalse' \]\][\s\S]{0,100}stable_released=true", "candidate pipeline mint does not require a public, non-prerelease stable release before reporting it")
    require(pin_job, r"^    if: \$\{\{ !cancelled\(\) && needs\.mint\.outputs\.stable_released == 'true' \}\}\n", "candidate pipeline pin is not gated on the stable release existing (independent of the npm step)")
    forbid(uncommented(release_candidate), r"always\(\)", "candidate pipeline gates a job or step on always()")
    require(pin_job, r"^    uses: \./\.github/workflows/pin-candidate\.yml\n", "candidate pipeline does not call pin-candidate.yml")
    forbid(release_candidate, r"uses:\s*\./\.github/workflows/image-build\.yml", "candidate pipeline calls image-build.yml, which breaks the dispatched-orchestrator binding")
    for pattern, message in (
        (r"secrets:\s*inherit", "candidate pipeline inherits repository secrets"),
        (r"docker/build-push-action|imagetools\s+create", "candidate pipeline builds or retags an image itself"),
        (r"\bgit\s+(?:push|tag)\b", "candidate pipeline moves a Git ref itself"),
        (r"\bgh\s+release\b|\bnpm\s+(?:publish|dist-tag)\b", "candidate pipeline publishes itself"),
        (r"refs/heads/main|ref:\s*main\b", "candidate pipeline touches main"),
    ):
        forbid(release_candidate, pattern, message)
    # Idempotent mint (#1209): an existing alias is attestation-verified and
    # its run resumed instead of re-dispatching a refused mint.
    require(mint_job, r"completed/success\) exit 0 ;;\n\s+completed/\*\) gh run rerun \"\$\{run_id\}\" --repo \"\$\{GITHUB_REPOSITORY\}\" --failed", "candidate pipeline mint does not resume the existing image-build.yml run on rerun")
    expected_mint = {"contents": "read", "actions": "write"}
    if permissions_at(rc_jobs.get("mint", []), 4) != expected_mint:
        errors.append(f"candidate pipeline mint permissions are {permissions_at(rc_jobs.get('mint', []), 4)}, expected exactly {expected_mint}")
    if permissions_at(rc_jobs.get("pin", []), 4) != {"contents": "read", "packages": "read", "attestations": "read"}:
        errors.append("candidate pipeline pin permissions are not exactly read-only")
require(version_workflow, r"^  workflow_call:\n    inputs:\n      candidate:\n[\s\S]{0,300}    secrets:\n      VERSION_BUMP_PAT:\n        required: true\n[\s\S]{0,600}    outputs:\n      version:\n", "the version workflow cannot be called for an in-run candidate cut that emits its version")
require(version_workflow, r"\(github\.event_name == 'push' && inputs\.candidate == true\)", "the version writer admits a called push that is not a candidate cut")
back_merge = workflows.get("back-merge-main.yml")
if back_merge is None:
    errors.append("back-merge-main.yml is missing")
else:
    require(back_merge, r"^on:\n  push:\n    branches: \[main\]\n\n", "back-merge must trigger only on push to main")
    require(back_merge, r"if: github\.ref == 'refs/heads/main'", "back-merge job does not refuse non-main refs")
    require(back_merge, r"git merge-base --is-ancestor origin/main HEAD", "back-merge is not a no-op when main is already in dev")
    require(back_merge, r'-m "chore\(merge\): back-merge main into dev after v\$\{version\} promotion"', "back-merge commit message is not the conventional chore(merge) message")
    require(back_merge, r"git diff --quiet origin/dev HEAD -- packages/cli/package\.json \.well-known/", "back-merge does not refuse to change the version or .well-known pins")
    pushes = re.findall(r'"HEAD:(refs/[^"]+)"', back_merge)
    if pushes != ["refs/heads/dev"]:
        errors.append(f"back-merge pushes {pushes}, expected exactly ['refs/heads/dev']")
    for pattern, message in (
        (r"workflow_dispatch|pull_request|schedule|workflow_run", "back-merge has a non-push trigger"),
        (r"refs/heads/main\"|HEAD:main", "back-merge can push main"),
        (r"\bgit\s+(?:tag|push\s+--force|push\s+-f)\b|--force", "back-merge can tag or force-push"),
        (r"git add|git commit", "back-merge makes non-merge commits"),
        (r"(?:packages|actions|attestations|id-token|contents):\s*write", "back-merge grants a mutating token permission"),
        (r"persist-credentials:\s*true", "back-merge persists checkout credentials"),
    ):
        forbid(back_merge, pattern, message)
    back_merge_permissions = effective_job_permissions(back_merge)
    if back_merge_permissions != {"back-merge": {"contents": "read"}}:
        errors.append(f"back-merge job permissions are {back_merge_permissions}, expected exactly contents: read")

if errors:
    for error in errors:
        print(f"FAIL: {error}", file=sys.stderr)
    raise SystemExit(1)
print("PASS: read-only public promotion, docs topology, and PR-owned metadata contract")
PY

bash "${ROOT}/scripts/release/native-image-merge.test.sh"
bash "${ROOT}/scripts/release/software-image-decoupling.test.sh"
