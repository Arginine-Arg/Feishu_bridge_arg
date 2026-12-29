#!/usr/bin/env python3
"""Bind an evidence-backed Project RSI draft to Bridge without adopting it."""

import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path


LIMIT = 512 * 1024
RUN_ID = re.compile(r"rsi-[a-f0-9]{32}")
THREAD_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}")
SHA256 = re.compile(r"[a-f0-9]{64}")
CONFIG = ".project-rsi/config.json"
OUTPUTS = ("manifest.json", "form.html", "form-binding.json")
SCOPE = "pinned-upstream-preapproval-revalidation"


def require(condition, message):
    if not condition:
        raise ValueError(message)


def contained(root, name):
    path = Path(name)
    require(path.parts and not path.is_absolute() and ".." not in path.parts,
            "a contained relative path is required")
    for component in path.parts:
        root = root / component
        require(not root.is_symlink(), "symlink in RSI inputs or outputs")
    return root


def read(path):
    require(path.is_file() and not path.is_symlink(), f"missing regular RSI file: {path.name}")
    with path.open("rb") as handle:
        data = handle.read(LIMIT + 1)
    require(len(data) <= LIMIT, f"RSI file exceeds the size limit: {path.name}")
    return data


def digest(data):
    return hashlib.sha256(data).hexdigest()


def write_json(path, value):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as temporary:
        staged = Path(temporary.name)
        try:
            temporary.write((json.dumps(value, ensure_ascii=False, indent=2) + "\n").encode())
            temporary.flush()
            os.fsync(temporary.fileno())
            temporary.close()
            staged.replace(path)
        finally:
            staged.unlink(missing_ok=True)


def engine_files(engine):
    require(engine.is_absolute() and engine.name == "project_rsi.py", "use an absolute upstream engine path")
    return {name: digest(read(contained(engine.parent.parent, name))) for name in (
        "scripts/project_rsi.py", "scripts/harness_adapters.py", "assets/harnesses.json", "assets/confirmation.html",
    )}


def require_fresh(path, context):
    require(path.stat().st_mtime_ns // 1_000_000 >= context["turnStartedAt"],
            f"draft input predates the Bridge turn: {path.name}")


def draft_inputs(directory, root, context, check_freshness=False):
    plan_path = contained(directory, "plan.json")
    plan_bytes = read(plan_path)
    plan = json.loads(plan_bytes)
    if check_freshness:
        require_fresh(plan_path, context)
    require(plan.get("project_root") == str(root)
            and plan.get("thread_id") == context["threadId"], "draft project or thread does not match")
    require(not set(plan) & {"test_mode", "test_choices", "harness", "transport", "instruction_files", "skill_roots", "application_adapter"},
            "Bridge drafts must follow the initialized project policy")
    binding = plan["bridge"]
    require(binding.get("taskSha256") == context["taskHash"], "draft task hash does not match")
    evidence = binding["evidenceSha256"]
    require(isinstance(evidence, dict) and evidence, "draft requires hashed project evidence")
    changes = [change for item in plan["items"] for change in item["changes"]]
    probes = {change["probe"] for change in changes}
    candidates = {change["candidate"] for change in changes}
    require(not evidence.keys() & (probes | candidates | {plan["review_file"]}),
            "draft inputs are not their own evidence")
    names = {plan["review_file"], *probes, *evidence, *candidates}
    require(0 < len(names) <= 48 and not names & {"plan.json", *OUTPUTS, "validator.json", "receipt.json"},
            "invalid or oversized draft input set")
    for name in names:
        require(Path(name).as_posix() == name and not any(part.startswith(".") for part in Path(name).parts),
                "use non-hidden normalized draft paths")
    inputs = {name: read(contained(directory, name)) for name in sorted(names)}
    for name, expected in evidence.items():
        require(expected == digest(inputs[name]), "project evidence hash does not match")
    for name in probes:
        for check in json.loads(inputs[name])["checks"]:
            require(check.get("evidence") in evidence, "probe must cite a hashed evidence file")
    if check_freshness:
        for name in probes | evidence.keys():
            require_fresh(contained(directory, name), context)
    return {"plan.json": plan_bytes, **inputs}


def copy_inputs(directory, inputs):
    for name, data in inputs.items():
        destination = contained(directory, name)
        destination.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        with destination.open("xb") as output:
            output.write(data)


def build(engine, directory, root, thread):
    environment = {key: os.environ[key] for key in ("PATH", "LANG", "LC_ALL", "SYSTEMROOT") if key in os.environ}
    result = subprocess.run([
        sys.executable, "-I", "-B", str(engine), "build", "--plan", str(directory / "plan.json"),
        "--output", str(directory / "form.html"), "--session-id", thread,
    ], cwd=root, env=environment, capture_output=True, check=False, timeout=30)
    require(result.returncode == 0, f"upstream build rejected the draft (exit {result.returncode})")
    report = json.loads(result.stdout)
    require(report.get("status") == "AWAITING_USER_CONFIRMATION" and report.get("active_targets_written") == 0,
            "upstream did not produce a pending review")
    frozen = read(directory / "manifest.json")
    binding = json.loads(read(directory / "form-binding.json"))
    require(binding["spec"]["manifest_sha256"] == digest(frozen)
            and binding["sha256"] == digest(read(directory / "form.html")), "upstream form binding mismatch")
    return json.loads(frozen)


def run_project(root, config, runs, engine, request_path):
    request = json.loads(read(request_path))
    require(request.get("version") == 1 and request.get("requestedBy") == "arg-bridge"
            and request.get("cwd") == str(root), "request does not belong to this Bridge project")
    context = {name: request[name] for name in ("threadId", "taskHash", "turnStartedAt")}
    require(THREAD_ID.fullmatch(context["threadId"]) and SHA256.fullmatch(context["taskHash"]),
            "a valid Bridge thread ID and original task digest are required")
    cutoff = context["turnStartedAt"]
    require(type(cutoff) is int and 0 < cutoff <= time.time_ns() // 1_000_000,
            "a genuine Bridge turn-start timestamp is required")
    if request.get("turnId"):
        context["turnId"] = request["turnId"]
    draft = contained(root, f".project-rsi/bridge-drafts/{context['threadId']}/{context['taskHash']}")
    inputs = draft_inputs(draft, root, context, check_freshness=True)
    trusted_files = engine_files(engine)
    runs.mkdir(parents=True, exist_ok=True, mode=0o700)
    run = runs / ("rsi-" + uuid.uuid4().hex)
    run.mkdir(mode=0o700)
    review = run / "review"
    copy_inputs(review, inputs)
    pending = build(engine, review, root, context["threadId"])
    require(pending.get("config_sha256") == digest(config) == digest(read(contained(root, CONFIG))),
            "project policy changed during upstream build")
    require(trusted_files == engine_files(engine), "upstream files changed during build")
    manifest = {
        "runId": run.name, "projectRoot": str(root), **context,
        "validationScope": SCOPE, "configSha256": digest(config), "upstreamFiles": trusted_files,
        "draftInputs": {name: digest(data) for name, data in inputs.items()},
        "upstreamOutputs": {name: digest(read(review / name)) for name in OUTPUTS},
    }
    write_json(run / "manifest.json", manifest)
    return {"runId": run.name, "runDir": str(run), "status": "AWAITING_VALIDATION"}


def validate_project(root, config, runs, engine, requested):
    run = contained(runs, requested.name)
    require(requested == run and RUN_ID.fullmatch(run.name)
            and os.environ.get("PROJECT_RSI_RUN_ID") == run.name
            and os.environ.get("PROJECT_RSI_RUN_DIR") == str(run), "validator run path or ID does not match")
    manifest_path = run / "manifest.json"
    manifest_bytes = read(manifest_path)
    manifest = json.loads(manifest_bytes)
    require(manifest.get("runId") == run.name and manifest.get("projectRoot") == str(root)
            and manifest.get("validationScope") == SCOPE, "not a Bridge compatibility run")
    trusted_files = engine_files(engine)
    require(manifest.get("configSha256") == digest(config) and manifest.get("upstreamFiles") == trusted_files,
            "project policy or pinned upstream files changed")
    review = contained(run, "review")
    inputs = draft_inputs(review, root, manifest)
    require(manifest.get("draftInputs") == {name: digest(data) for name, data in inputs.items()},
            "frozen draft inputs changed")
    outputs = {name: read(contained(review, name)) for name in OUTPUTS}
    require(manifest.get("upstreamOutputs") == {name: digest(data) for name, data in outputs.items()},
            "frozen upstream artifacts changed")

    with tempfile.TemporaryDirectory(prefix="recheck-", dir=run) as temporary:
        scratch = Path(temporary)
        copy_inputs(scratch, inputs)
        rebuilt = build(engine, scratch, root, manifest["threadId"])
    frozen = json.loads(outputs["manifest.json"])
    frozen.pop("created_at")
    rebuilt.pop("created_at")
    require(frozen == rebuilt, "upstream revalidation disagrees with the frozen review")
    require(manifest_bytes == read(manifest_path) and digest(config) == digest(read(contained(root, CONFIG)))
            and trusted_files == engine_files(engine), "run, policy or upstream files changed during validation")
    require(all(data == read(contained(review, name)) for name, data in (inputs | outputs).items()),
            "review evidence changed during validation")

    receipt = {
        "runId": run.name, "manifestSha256": digest(manifest_bytes),
        "passed": True, "exitCode": 0, "validationScope": SCOPE,
        "reason": "Pinned upstream build independently reproduced the frozen bindings; no approval or adoption",
    }
    write_json(contained(run, "validator.json"), receipt)
    return receipt


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--upstream", type=Path, required=True)
    commands = parser.add_subparsers(dest="command", required=True)
    runner = commands.add_parser("run")
    runner.add_argument("--request-file", type=Path, required=True)
    validator = commands.add_parser("validate")
    validator.add_argument("--run-dir", type=Path, required=True)
    for command in (runner, validator):
        command.add_argument("--json", action="store_true")
    arguments = parser.parse_args()
    root = Path.cwd().resolve()
    require(os.environ.get("PROJECT_RSI_ROOT") == str(root), "Bridge project environment does not match cwd")
    config = read(contained(root, CONFIG))
    config_data = json.loads(config)
    require(config_data.get("schema") == 1 and config_data.get("harness") == "codex"
            and config_data.get("transport") == "local", "requires an initialized Codex project with local review")
    runs = contained(root, config_data.get("runsDir") or ".agent/rsi/runs")
    if arguments.command == "run":
        result = run_project(root, config, runs, arguments.upstream, arguments.request_file)
    else:
        result = validate_project(root, config, runs, arguments.upstream, arguments.run_dir)
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except (AttributeError, KeyError, OSError, TypeError, ValueError, subprocess.SubprocessError) as error:
        sys.exit(str(error))
