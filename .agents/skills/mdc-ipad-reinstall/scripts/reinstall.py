"""Private, in-place Personal Team refresh. Never prints raw device or signing output."""
import argparse
import datetime as dt
import fcntl
import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import shutil
import stat
import subprocess as sp
import sys
import tempfile
import time
import urllib.request

ROOT = Path.home() / "Library/Application Support/MDC iPad Reinstall"
BUNDLE = "com.multidevicecontext.ipad"
OPTIONS = "MdcNativeFirebase-Info.plist"
STATE = ROOT / "state.json"


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def private(path):
    st = path.lstat()
    require(stat.S_ISREG(st.st_mode) and st.st_uid == os.getuid() and not st.st_mode & 0o077
            and st.st_nlink == 1, "Expected private owner-only regular file")
    return path.read_bytes()


def save(obj):
    with tempfile.NamedTemporaryFile(dir=ROOT, delete=False) as f:
        f.write(json.dumps(obj).encode())
        f.flush()
        os.fsync(f.fileno())
    os.replace(f.name, STATE)


def run(*cmd, cwd=None, timeout=120, env=None):
    result = sp.run(cmd, cwd=cwd, stdin=sp.DEVNULL, capture_output=True, timeout=timeout, env=env)
    require(result.returncode == 0, f"{Path(cmd[0]).name} failed ({result.returncode})")
    return result.stdout


def dc(*args):
    return json.loads(run("xcrun", "devicectl", *args, "--timeout", "90", "--json-output", "-"))["result"]


def choose(devices):
    matches = [d for d in devices if d["connectionProperties"].get("transportType") == "wired"
               and d["hardwareProperties"].get("marketingName", "").startswith("iPad")]
    require(len(matches) == 1, "Connect exactly one physical iPad by USB")
    d = matches[0]
    require(d["connectionProperties"]["pairingState"] == "paired"
            and d["deviceProperties"].get("developerModeStatus") == "enabled", "Trust Mac and enable Developer Mode")
    return d


def installed(d):
    device = d["identifier"]
    apps = dc("device", "info", "apps", "--device", device)["apps"]
    targets = [a for a in apps if a["bundleIdentifier"] == BUNDLE and a["builtByDeveloper"]]
    require(len(targets) == 1, "Expected existing development installation; never uninstall")
    return targets[0]


def running(d, app):
    processes = dc("device", "info", "processes", "--device", d["identifier"])["runningProcesses"]
    path = app["url"].removeprefix("file://").rstrip("/") + "/App"
    return any(p.get("executable", "").endswith(path.removeprefix("/private")) for p in processes)


def signed(app, d, team=None):
    run("codesign", "--verify", "--deep", "--strict", app)
    run("xcrun", "lipo", "-verify_arch", "arm64", app / "App")
    ent = plistlib.loads(run("codesign", "-d", "--entitlements", ":-", app))
    profile = plistlib.loads(run("security", "cms", "-D", "-i", app / "embedded.mobileprovision"))
    info = plistlib.loads((app / "Info.plist").read_bytes())
    actual = ent["com.apple.developer.team-identifier"]
    require((team is None or actual == team) and profile["TeamIdentifier"] == [actual]
            and ent.get("get-task-allow") is True
            and ent["application-identifier"] == profile["Entitlements"]["application-identifier"] == actual + "." + BUNDLE
            and d["hardwareProperties"]["udid"] in profile["ProvisionedDevices"]
            and info["CFBundleIdentifier"] == BUNDLE, "Signing identity, device, or bundle mismatch")
    expires = profile["ExpirationDate"].replace(tzinfo=dt.timezone.utc)
    require(expires > dt.datetime.now(dt.timezone.utc), "Signing profile has expired")
    return actual, expires.astimezone().isoformat(), info


def configure(src, state, full):
    project = src / "apps/mobile/ios/App"
    info = project / "App/Info.plist"
    metadata = plistlib.loads(info.read_bytes())
    options = private(ROOT / OPTIONS)
    require(hashlib.sha256(options).hexdigest() == state["optionsHash"], "Firebase binding changed")
    fb = plistlib.loads(options)
    require(fb["BUNDLE_ID"] == BUNDLE, "Wrong Firebase client")
    metadata.update(MdcNativeIpadAuth=state["auth"], MdcNativeFirebaseProjectID=fb["PROJECT_ID"],
                    MdcNativeFirebaseAppID=fb["GOOGLE_APP_ID"])
    if full:
        metadata.update(MdcNativeIpadWorkspace=True, MdcNativeIpadWritesEnabled=True)
    info.write_bytes(plistlib.dumps(metadata))
    (project / "App" / OPTIONS).write_bytes(options)
    pbx = project / "App.xcodeproj/project.pbxproj"
    text = pbx.read_text()
    # Mirror a folder resource as a single file reference in this disposable copy.
    lines = []
    for line in text.splitlines(keepends=True):
        lines.append(line)
        if "/* public " in line:
            lines.append(line.replace("public", OPTIONS).replace("50B271D", "65A182F")
                         .replace("lastKnownFileType = folder;", "lastKnownFileType = file;"))
    require(sum(OPTIONS in line for line in lines) == 4, "Unexpected Xcode resource layout")
    pbx.write_text("".join(lines))


def build(src, state, d, number, full):
    configure(src, state, full)
    version = json.loads((src / "apps/mobile/package.json").read_text())["version"]
    require(re.fullmatch(r"[0-9]{1,4}(\.[0-9]{1,4}){2}", version) and 0 < number <= 9999,
            "Unsupported build metadata")
    config = src / "Signing.xcconfig"
    require(re.fullmatch("[A-Z0-9]{10}", state["team"]), "Invalid signing team")
    config.write_text("DEVELOPMENT_TEAM = " + state["team"] + "\n")
    derived = src / "DerivedData"
    with (ROOT / "build.log").open("wb") as log:
        rc = sp.call(["xcodebuild", "-project", "apps/mobile/ios/App/App.xcodeproj", "-scheme", "App",
                      "-configuration", "Release", "-destination", "generic/platform=iOS",
                      "-derivedDataPath", derived, "-clonedSourcePackagesDirPath", ROOT / "SourcePackages",
                      "-onlyUsePackageVersionsFromResolvedFile", "-allowProvisioningUpdates", "-xcconfig", config,
                      "MARKETING_VERSION=" + version, "CURRENT_PROJECT_VERSION=" + str(number), "build"],
                     cwd=src, stdout=log, stderr=sp.STDOUT)
    require(rc == 0, "Xcode build failed; inspect private build.log for signing or dependency diagnostics")
    app = derived / "Build/Products/Release-iphoneos/App.app"
    _, expiry, info = signed(app, d, state["team"])
    require(plistlib.loads((app / OPTIONS).read_bytes()) == plistlib.loads(private(ROOT / OPTIONS))
            and info["MdcNativeIpadAuth"] == state["auth"]
            and info.get("MdcNativeIpadWorkspace", False) is full
            and info.get("MdcNativeIpadWritesEnabled", False) is full
            and (app / "public/index.html").is_file() and not (app / "public/mobile-config.json").exists(),
            "Native binding or renderer mismatch")
    run("node", "apps/mobile/scripts/ios-device-metadata.mjs", "--version", version, "--build", str(number),
        "--previous-build", str(number - 1), "--device-os", d["deviceProperties"]["osVersionNumber"],
        "--app-info", app / "Info.plist", cwd=src)
    renderer = json.loads((app / "public/version.json").read_bytes())
    require(renderer["uiBuild"] == run("git", "rev-parse", "HEAD", cwd=src).decode().strip(),
            "Renderer provenance mismatch")
    return app, version, expiry


def github(repo, *args, fetch=False):
    require(run("git", "remote", "get-url", "origin", cwd=repo).strip() ==
            b"https://github.com/pbuchman/multi-device-context.git", "Unexpected repository")
    env = {k:v for k,v in os.environ.items() if k not in ("GH_TOKEN", "GITHUB_TOKEN", "GH_REPO", "GH_HOST")}
    run("gh", "auth", "switch", "--hostname", "github.com", "--user", "pbuchman", env=env)
    env["GH_TOKEN"] = run("gh", "auth", "token", "--hostname", "github.com", "--user", "pbuchman", env=env).decode().strip()
    require(run("gh", "api", "user", "--jq", ".login", env=env).strip() == b"pbuchman", "Wrong GitHub identity")
    if fetch:
        return run("git", "-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential",
                   "fetch", "origin", "main", cwd=repo, env=env)
    return json.loads(run("gh", *args, cwd=repo, env=env))


def compatible(state):
    try:
        origin = state["auth"]["origin"]
        require(origin.startswith("https://"), "Untrusted origin")
        url = origin + "/api/ios/workspace-version"
        with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent":"MDC-iPad-Refresh/1"}), timeout=10) as r:
            return r.url == url and json.loads(r.read(1024)) == {"version":1}
    except (OSError, ValueError):
        return False


def green(runs):
    latest = {}
    for r in runs:
        if r["event"] == "push":
            latest.setdefault(r["workflowName"], r["conclusion"])
    return all(latest.get(name) == "success" for name in ("Quality", "Android checks", "iPad checks"))


def select(state, repo):
    try:
        github(repo, fetch=True)
    except (RuntimeError, sp.TimeoutExpired):
        require(state.get("accepted"), "Fetch failed and no previously accepted build")
        print("Remote unavailable; rebuilding previously accepted local revision")
        return state["accepted"]
    if compatible(state):
        commits = run("git", "rev-list", "--first-parent", "-30", "origin/main", cwd=repo).decode().splitlines()
        for sha in commits:
            if sha == state.get("accepted"):
                break
            runs = github(repo, "run", "list", "--commit", sha, "--branch", "main", "--limit", "80",
                          "--json", "workflowName,conclusion,event")
            if green(runs):
                return sha
    require(state.get("accepted"), "No qualified workspace build or previously verified installation")
    return state["accepted"]


def status(d):
    with tempfile.TemporaryDirectory(dir=ROOT) as folder:
        path = Path(folder) / "status.json"
        dc("device", "copy", "from", "--device", d["identifier"], "--domain-type", "appDataContainer",
           "--domain-identifier", BUNDLE, "--source", "Library/Application Support/mdc-status.json",
           "--destination", path)
        return json.loads(path.read_bytes())


def safe(report, number, started=0):
    return (report.get("build") == str(number) and report.get("ready") is True
            and report.get("recording") is False and report.get("saving") is False
            and type(report.get("queued")) is int and report["queued"] >= 0
            and type(report.get("drafts")) is int and report["drafts"] >= 0
            and type(report.get("connected")) is bool and isinstance(report.get("session"), str)
            and isinstance(report.get("updatedAt"), (float, int)) and report["updatedAt"] >= started)


def accept(state, report):
    require(safe(report, state["issued"], state["started"]), "Waiting for a fresh, idle renderer")
    before = state.get("before")
    if before:
        require(before["drafts"] == report["drafts"] and before["queued"] + before.get("delivered", 0) ==
                report["queued"] + report.get("delivered", 0),
                "Counts changed; verify delivered items and drafts before acceptance")
        require(before["session"] == report["session"] or before["session"] == "signedOut",
                "Session changed; verify sign-in")
    require(report["session"] == "ready" and report["connected"] and report.get("synced") is True
            and report.get("writesEnabled") is True and compatible(state),
            "Installed; finish sign-in and verify authorization and server sync")
    state.update(accepted=state.pop("pending"), acceptedBuild=state["issued"])
    state.pop("before", None)
    save(state)
    print("Workspace connected; session, read sync and write eligibility confirmed")


def verify(d, number, version, started):
    for _ in range(15):
        time.sleep(2)
        app = installed(d)
        if app["bundleVersion"] != str(number) or app["version"] != version or not running(d, app):
            continue
        try:
            result = status(d)
            if safe(result, number, started) and result.get("synced") is True:
                return result
        except (RuntimeError, ValueError, OSError):
            pass
    raise RuntimeError("New installation not confirmed ready. Do not remove it. Check unlock, app and sign-in.")


def refresh(state, repo, d, app, sha, dry, renewing=False):
    require(re.fullmatch("[0-9a-f]{40}", sha), "Expected exact commit")
    old = int(app["bundleVersion"])
    number = max(old, state["issued"]) + 1
    full = sha != state.get("legacySource")
    require(full or old == state["legacyBuild"] or renewing, "Do not replace a workspace with a pilot")
    with tempfile.TemporaryDirectory(dir=ROOT, prefix="source-") as work:
        src = Path(work)
        run("git", "clone", "--local", "--no-checkout", repo, src)
        run("git", "checkout", "--detach", sha, cwd=src)
        require(run("node", "-v").decode().strip() == "v" + (src / ".node-version").read_text().strip()
                and "pnpm@" + run("pnpm", "-v", cwd=src).decode().strip() ==
                json.loads((src / "package.json").read_text())["packageManager"], "Use pinned Node and pnpm")
        print("Building", sha, "build", number, flush=True)
        run("pnpm", "install", "--frozen-lockfile", cwd=src, timeout=600)
        run("pnpm", "--filter", "@mdc/mobile", "ios:sync", "--release", cwd=src, timeout=600)
        candidate, version, expires = build(src, state, d, number, full)
        print("Signed", version, number, "profile expires", expires, flush=True)
        if dry:
            return
        require(installed(d)["bundleVersion"] == str(old), "Installed app changed; recheck")
        require(not dc("device", "info", "lockState", "--device", d["identifier"])["passcodeRequired"],
                "Unlock iPad and retry")
        before = None
        if renewing:
            before = state.get("before")
        elif old != state["legacyBuild"]:
            before = status(d)
            require(safe(before, old), "Wait for a safe idle state before updating")
        state.update(issued=number, pending=sha, expires=expires, version=version, before=before, started=time.time()-3)
        save(state)
        dc("device", "install", "app", "--device", d["identifier"], str(candidate))
        started = time.time() - 3
        dc("device", "process", "launch", "--device", d["identifier"], BUNDLE)
        if not full:
            time.sleep(5)
            current = installed(d)
            require(current["version"] == version and current["bundleVersion"] == str(number)
                    and running(d, current), "Legacy process not confirmed")
            state.update(legacyBuild=number, accepted=sha, acceptedBuild=number)
            state.pop("pending")
            save(state)
            print("Read-only legacy app running; workspace, login and sync not verified")
            return
        report = verify(d, number, version, started)
        print("UI ready; connected:", report["connected"], "queued:", report["queued"], "drafts:", report["drafts"])
        accept(state, report)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=["inspect", "build", "refresh"])
    args = parser.parse_args()
    os.umask(0o077)
    os.environ["DEVELOPER_DIR"] = "/Applications/Xcode.app/Contents/Developer"
    require(ROOT.is_dir() and not ROOT.is_symlink() and ROOT.stat().st_uid == os.getuid()
            and not ROOT.stat().st_mode & 0o077, "Private operator workspace required")
    with (ROOT / "lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        state = json.loads(private(STATE))
        d = choose(dc("list", "devices")["devices"])
        require(hashlib.sha256(d["hardwareProperties"]["udid"].encode()).hexdigest() == state["device"],
                "Unexpected iPad")
        app = installed(d)
        print("iPadOS", d["deviceProperties"]["osVersionNumber"], "MDC", app["version"], "build",
              app["bundleVersion"], "running:", running(d, app), flush=True)
        if args.action == "inspect":
            print("Workspace API:", compatible(state), "last signed profile expires:", state.get("expires"))
            return
        if args.action == "refresh" and state.get("pending") and int(app["bundleVersion"]) == state["issued"]:
            require(app["version"] == state["version"], "Unexpected app version")
            if dt.datetime.fromisoformat(state["expires"]) <= dt.datetime.now(dt.timezone.utc):
                refresh(state, Path(state["repo"]), d, app, state["pending"], False, renewing=True)
                return
            if not running(d, app):
                dc("device", "process", "launch", "--device", d["identifier"], BUNDLE)
                time.sleep(5)
                require(running(d, app), "Pending installation not running")
            if state["pending"] == state.get("legacySource"):
                state.update(accepted=state.pop("pending"), acceptedBuild=state["issued"], legacyBuild=state["issued"])
                save(state)
                print("Read-only legacy process confirmed")
            else:
                accept(state, status(d))
            return
        repo = Path(state["repo"])
        sha = select(state, repo)
        refresh(state, repo, d, app, sha, args.action == "build")


if __name__ == "__main__":
    try:
        main()
    except RuntimeError as error:
        sys.exit(str(error))
    except Exception as error:
        sys.exit("Refresh stopped: " + type(error).__name__)
