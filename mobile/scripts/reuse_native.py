"""Recover a trusted native artifact only when its application inputs still match."""

import argparse
import json
import os
import shutil
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
INPUTS = [
    "mobile/App.tsx",
    "mobile/src",
    "mobile/assets",
    "mobile/package.json",
    "mobile/package-lock.json",
    "mobile/app.json",
    "mobile/tsconfig.json",
    "mobile/babel.config.js",
    "mobile/metro.config.js",
    "mobile/expo.config.js",
    "mobile/expo.config.ts",
    "mobile/plugins",
    "mobile/modules",
    "mobile/scripts/build_native.py",
]
ARTIFACTS = {
    "android": ("android-personal-apk", "PersonalConsole.apk", 'java-version: "17"'),
    "ios": (
        "ios-sidestore-unsigned-ipa",
        "PersonalConsole-unsigned.ipa",
        "DEVELOPER_DIR: /Applications/Xcode_26.6.app/Contents/Developer",
    ),
    "simulator": (
        "ios-simulator-app",
        "PersonalConsole-simulator.tar",
        "DEVELOPER_DIR: /Applications/Xcode_26.6.app/Contents/Developer",
    ),
}


def output(command: list[str]) -> str:
    """Read a fixed Git or GitHub CLI command without shell interpolation.

    Args:
        command: Executable and literal argument strings, with no shell expansion.

    Returns:
        UTF-8 stdout from the command, leaving private tokens in the environment.

    Raises:
        subprocess.CalledProcessError: If Git or GitHub rejects the read operation.
        OSError: If the required executable cannot run.
        subprocess.TimeoutExpired: If the read takes more than 180 seconds.
    """
    return subprocess.check_output(command, cwd=ROOT, text=True, encoding="utf-8", timeout=180)


def restore(platform: str, repository: str) -> bool:
    """Restore an existing binary from a same-repository main-branch push build.

    Args:
        platform: android, ios, or simulator; determines artifact and expected file.
        repository: Current GitHub owner/name from the runner environment.

    Returns:
        True after recovering exactly one binary into mobile/build. False when no
        eligible artifact exists. Verifies native source inputs and toolchain marker
        before downloading; a missing or changed input always requires a new build.

    Raises:
        KeyError: For an unknown platform or malformed GitHub metadata.
        ValueError: If GitHub returns malformed JSON.
        subprocess.CalledProcessError: If metadata, Git, or download operations fail.
        OSError: If copying the verified output fails.
        subprocess.TimeoutExpired: If metadata, Git, or download operations time out.
    """
    name, filename, toolchain = ARTIFACTS[platform]
    listing = json.loads(
        output(["gh", "api", f"repos/{repository}/actions/artifacts?name={name}&per_page=10"])
    )
    for artifact in listing["artifacts"]:
        if artifact["expired"] or artifact["name"] != name:
            continue
        run_id = artifact["workflow_run"]["id"]
        run = json.loads(output(["gh", "api", f"repos/{repository}/actions/runs/{run_id}"]))
        if (
            run["event"] != "push"
            or run["head_branch"] != "main"
            or run["head_repository"]["full_name"] != repository
            or run["path"] != ".github/workflows/mobile.yml"
        ):
            continue
        sha = run["head_sha"]
        if len(sha) != 40 or any(c not in "0123456789abcdef" for c in sha):
            continue
        output(["git", "fetch", "--no-tags", "--depth=1", "origin", sha])
        changed = subprocess.run(
            ["git", "diff", "--quiet", sha, "HEAD", "--", *INPUTS],
            cwd=ROOT,
            check=False,
            timeout=30,
        )
        if changed.returncode != 0:
            continue
        workflow = output(["git", "show", sha + ":.github/workflows/mobile.yml"])
        if toolchain not in workflow:
            continue
        destination = ROOT / "artifacts" / "native-reuse" / platform / str(run_id)
        destination.mkdir(parents=True, exist_ok=True)
        output(
            [
                "gh",
                "run",
                "download",
                str(run_id),
                "--repo",
                repository,
                "--name",
                name,
                "--dir",
                str(destination),
            ]
        )
        matches = list(destination.rglob(filename))
        if len(matches) != 1 or not matches[0].is_file() or matches[0].is_symlink():
            continue
        target = ROOT / "mobile" / "build" / filename
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(matches[0], target)
        print(f"Reused {name} from trusted push {sha}, run {run_id}; native sources match.")
        return True
    return False


def main() -> None:
    """Try artifact recovery and tell the workflow whether compilation is required.

    Returns:
        None. Appends restored=true/false to GITHUB_OUTPUT. Missing tools, expired
        artifacts, changed sources, or API failures fall back to a fresh build.
        Uses GH_TOKEN supplied by the runner with read-only Actions permission.
    """
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("platform", choices=list(ARTIFACTS))
    args = parser.parse_args()
    restored = False
    try:
        restored = restore(args.platform, os.environ["GITHUB_REPOSITORY"])
    except (
        subprocess.CalledProcessError,
        subprocess.TimeoutExpired,
        OSError,
        KeyError,
        ValueError,
    ):
        print("Prior binary unavailable or unverifiable; compiling fresh.")
    with Path(os.environ["GITHUB_OUTPUT"]).open("a", encoding="utf-8") as stream:
        stream.write(f"restored={str(restored).lower()}\n")


if __name__ == "__main__":
    main()
