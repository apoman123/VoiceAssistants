"""Build personal-use Android APKs and unsigned SideStore IPAs on native runners."""

import argparse
import os
import shutil
import subprocess
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def run(command: list[str], directory: Path = ROOT) -> None:
    """Run a fixed native build command with explicit arguments.

    Args:
        command: Executable and argument list; no shell interpolation.
        directory: Optional working directory within this mobile project.

    Returns:
        None. Streams native build logs to the invoking terminal or CI job.

    Raises:
        subprocess.CalledProcessError: If the native build command fails.
    """
    subprocess.run(
        command, cwd=directory, env={**os.environ, "CI": "1", "EXPO_NO_TELEMETRY": "1"}, check=True
    )


def main() -> None:
    """Generate native projects and produce an installable personal-use artifact.

    Returns:
        None. Writes APK, unsigned IPA, or simulator app beneath mobile/build/.
        Android uses Expo's development signing key for personal testing; iOS
        is deliberately unsigned for the user's SideStore signing workflow.

    Raises:
        RuntimeError: If required native SDKs or expected build outputs are missing.
        subprocess.CalledProcessError: If prebuild, CocoaPods, Gradle, or Xcode fails.
    """
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("platform", choices=["android", "ios"])
    parser.add_argument(
        "--simulator", action="store_true", help="Build an iOS simulator app instead of an IPA"
    )
    args = parser.parse_args()
    npx = "npx.cmd" if os.name == "nt" else "npx"
    build = ROOT / "build"
    build.mkdir(exist_ok=True)
    run([npx, "expo", "prebuild", "--platform", args.platform, "--no-install"])
    if args.platform == "android":
        gradle = ROOT / "android" / ("gradlew.bat" if os.name == "nt" else "gradlew")
        if os.name != "nt":
            gradle.chmod(gradle.stat().st_mode | 0o100)
        run([str(gradle), "assembleRelease", "--no-daemon", "--max-workers=2"], ROOT / "android")
        apk = ROOT / "android/app/build/outputs/apk/release/app-release.apk"
        if not apk.is_file():
            raise RuntimeError("Release APK was not produced")
        shutil.copy2(apk, build / "PersonalConsole.apk")
        return
    if sys.platform != "darwin":
        raise RuntimeError("iOS builds require macOS and Xcode; use the GitHub macOS runner")
    run(["pod", "install", "--project-directory=ios"])
    sdk = "iphonesimulator" if args.simulator else "iphoneos"
    derived = build / sdk
    run(
        [
            "xcodebuild",
            "-workspace",
            "ios/PersonalConsole.xcworkspace",
            "-scheme",
            "PersonalConsole",
            "-configuration",
            "Release",
            "-sdk",
            sdk,
            "-derivedDataPath",
            str(derived),
            "-jobs",
            "2",
            "CODE_SIGNING_ALLOWED=NO",
            "CODE_SIGNING_REQUIRED=NO",
            "CODE_SIGN_IDENTITY=",
            "build",
        ]
    )
    app = derived / "Build/Products" / ("Release-" + sdk) / "PersonalConsole.app"
    if not app.is_dir():
        raise RuntimeError("Xcode did not produce the expected application")
    if args.simulator:
        destination = build / "PersonalConsole-simulator.app"
        if destination.exists():
            shutil.rmtree(destination)
        shutil.copytree(app, destination, symlinks=True)
        return
    with zipfile.ZipFile(
        build / "PersonalConsole-unsigned.ipa", "w", zipfile.ZIP_DEFLATED
    ) as archive:
        for file in app.rglob("*"):
            if file.is_file():
                archive.write(file, Path("Payload/PersonalConsole.app") / file.relative_to(app))
    print("Unsigned IPA ready for SideStore. No App Store credentials were used.")


if __name__ == "__main__":
    main()
