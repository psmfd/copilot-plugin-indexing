#!/usr/bin/env python3
"""Install the pinned CocoIndex CLI and prepare selected Git checkouts."""

import argparse
from contextlib import contextmanager
import fcntl
import hashlib
import importlib.metadata
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import uuid
import venv

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent / "extensions" / "indexing"))
import engine


MODEL_FILES = (
    "config.json", "config_sentence_transformers.json", "model.safetensors",
    "modules.json", "sentence_bert_config.json", "special_tokens_map.json",
    "tokenizer.json", "tokenizer_config.json", "vocab.txt", "1_Pooling/config.json",
)


@contextmanager
def setup_lock(directory, workspace):
    lock_path = directory / ".setup.lock"
    descriptor = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o600)
    try:
        try:
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as error:
            try:
                existing = json.loads(os.read(descriptor, 4096).decode())
            except (OSError, UnicodeDecodeError, json.JSONDecodeError):
                existing = {}
            raise ValueError(
                f"Index setup is already running for "
                f"{existing.get('workspace', 'another checkout')}."
            ) from error
        if recover_journal(directory) == "interrupted":
            raise ValueError(recovery_message(directory))
        journal = {"version": 1, "run_id": uuid.uuid4().hex, "phase": "created",
                   "workspace": str(workspace) if workspace else None}
        write_journal(directory, journal)
        os.ftruncate(descriptor, 0)
        os.write(descriptor, json.dumps({
            "pid": os.getpid(),
            "workspace": str(workspace),
        }).encode())
        os.fsync(descriptor)
        try:
            yield descriptor, journal
            journal["phase"] = "completed"
            write_journal(directory, journal)
            remove_journal(directory)
        finally:
            os.ftruncate(descriptor, 0)
            os.fsync(descriptor)
    finally:
        os.close(descriptor)


def recovery_message(directory):
    return (
        "A previous indexing setup may still have active workers or daemon work. "
        f"Recovery requires verifying all writers have stopped: {directory / '.setup.pending'}"
    )


def write_journal(directory, journal):
    with tempfile.NamedTemporaryFile(mode="w", dir=directory, delete=False) as stream:
        temporary = Path(stream.name)
        try:
            json.dump(journal, stream)
            stream.flush()
            os.fsync(stream.fileno())
            temporary.replace(directory / ".setup.pending")
            sync_directory(directory)
        finally:
            temporary.unlink(missing_ok=True)


def sync_directory(directory):
    descriptor = os.open(directory, os.O_RDONLY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def remove_journal(directory):
    (directory / ".setup.pending").unlink()
    sync_directory(directory)


def recover_journal(directory):
    journal_path = directory / ".setup.pending"
    try:
        journal = json.loads(journal_path.read_text())
    except FileNotFoundError:
        return "idle"
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        return "interrupted"
    if (
        not isinstance(journal, dict)
        or journal.get("version") != 1
        or journal.get("phase") not in ("created", "active", "completed")
        or not (journal.get("workspace") is None or isinstance(journal.get("workspace"), str))
    ):
        return "interrupted"
    if journal["phase"] == "active":
        return "interrupted"
    remove_journal(directory)
    return "recovered"


def lock_status(directory):
    lock_path = directory / ".setup.lock"
    try:
        descriptor = os.open(lock_path, os.O_RDONLY)
    except FileNotFoundError:
        return "interrupted" if (directory / ".setup.pending").exists() else "idle"
    try:
        try:
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return "busy"
        return recover_journal(directory)
    finally:
        os.close(descriptor)


def manual_recovery(directory, expected=None):
    descriptor = os.open(directory / ".setup.lock", os.O_CREAT | os.O_RDWR, 0o600)
    try:
        try:
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as error:
            raise ValueError("Index setup or recovery is running; recovery is not available.") from error
        journal_path = directory / ".setup.pending"
        try:
            content = journal_path.read_bytes()
        except FileNotFoundError as error:
            raise ValueError("There is no interrupted setup journal to recover.") from error
        token = hashlib.sha256(content).hexdigest()
        if expected is None:
            try:
                journal = json.loads(content)
            except (UnicodeDecodeError, json.JSONDecodeError):
                journal = None
            return {"path": str(journal_path), "token": token, "journal": journal}
        if expected != token:
            raise ValueError("The setup journal has changed. Inspect it again before recovery.")
        remove_journal(directory)
        return None
    finally:
        os.close(descriptor)


def write_json(path, value):
    content = json.dumps(value) + "\n"
    if path.is_file() and path.read_text() == content:
        return
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as stream:
        temporary = Path(stream.name)
        try:
            stream.write(content)
            stream.flush()
            temporary.replace(path)
        finally:
            temporary.unlink(missing_ok=True)


def installed_python(directory, existing_ccc, lock_fd):
    if existing_ccc:
        ccc = existing_ccc.expanduser().resolve(strict=True)
        if ccc.name != "ccc" or not (ccc.parent.parent / "pyvenv.cfg").is_file():
            raise ValueError("--ccc must point to ccc in an isolated Python environment.")
        return ccc.with_name("python")

    python = directory / "venv" / "bin" / "python"
    if not python.is_file():
        venv.EnvBuilder(with_pip=True).create(python.parent.parent)
    try:
        subprocess.run(
            [python, "-I", Path(__file__).resolve(), "--check-toolchain"],
            check=True, capture_output=True, pass_fds=(lock_fd,),
        )
    except subprocess.CalledProcessError:
        subprocess.run(
            [python, "-I", "-m", "pip", "install", "--upgrade",
             f"cocoindex-code[full]=={engine.VERSION}", "transformers>=5.3.0"],
            check=True, pass_fds=(lock_fd,),
        )
    return python


def prepare_model(directory):
    from huggingface_hub import snapshot_download
    from huggingface_hub.errors import LocalEntryNotFoundError

    model = directory / "models" / engine.REVISION
    if model.is_dir():
        engine.check_weights(model)
        return model

    model_args = {
        "repo_id": engine.MODEL,
        "revision": engine.REVISION,
        "allow_patterns": MODEL_FILES,
        "token": False,
    }
    try:
        snapshot = Path(snapshot_download(**model_args, local_files_only=True))
    except LocalEntryNotFoundError:
        snapshot = Path(snapshot_download(**model_args))
    if not all((snapshot / name).is_file() for name in MODEL_FILES):
        snapshot = Path(snapshot_download(**model_args))
    if snapshot.name != engine.REVISION:
        raise ValueError("The embedding model snapshot does not match the pinned revision.")
    model.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    with tempfile.TemporaryDirectory(dir=model.parent) as work:
        staged = Path(work) / "model"
        for name in MODEL_FILES:
            destination = staged / name
            destination.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(snapshot / name, destination)
        engine.check_weights(staged)
        try:
            staged.rename(model)
        except OSError:
            if not model.is_dir():
                raise
            engine.check_weights(model)
    return model


def configure(directory, workspace, lock_fd):
    engine.check_toolchain()
    model = prepare_model(directory)
    write_json(directory / "engine" / "global_settings.yml", engine.model_settings(model))
    write_json(directory / "config.json", {"python": sys.executable})
    if workspace is None:
        print("CocoIndex is configured. Run setup with --workspace to build an index.")
        return

    root = engine.workspace_root(workspace)
    if root != workspace.resolve():
        raise ValueError(f"Pass the checkout root to --workspace: {root}")
    project_dir = root / ".cocoindex_code"
    settings = project_dir / "settings.yml"
    if project_dir.is_symlink() or settings.is_symlink() or settings.exists():
        engine.check_project_settings(root)
    else:
        subprocess.run(engine.ccc_command(["init", "--force"]), cwd=root,
                       env=engine.runtime_env(directory), check=True, pass_fds=(lock_fd,))
    engine.check_project_settings(root)
    subprocess.run(engine.ccc_command(["index"]), cwd=root,
                   env=engine.runtime_env(directory), check=True, pass_fds=(lock_fd,))
    write_json(engine.workspace_marker(directory, root), {"root": str(root)})
    print(f"Index ready for {root}")


def preflight_project(directory, workspace, existing_ccc):
    project_dir = workspace / ".cocoindex_code"
    settings = project_dir / "settings.yml"
    if not (project_dir.is_symlink() or settings.is_symlink() or settings.exists()):
        return
    python = Path(sys.executable)
    config = directory / "config.json"
    if existing_ccc:
        ccc = existing_ccc.expanduser().resolve(strict=True)
        if ccc.name != "ccc" or not (ccc.parent.parent / "pyvenv.cfg").is_file():
            raise ValueError("--ccc must point to ccc in an isolated Python environment.")
        python = ccc.with_name("python")
    elif config.is_file():
        existing_config = json.loads(config.read_text())
        if not isinstance(existing_config, dict):
            raise ValueError("Invalid indexing configuration.")
        recorded = existing_config.get("python")
        if isinstance(recorded, str):
            candidate = Path(recorded)
            if candidate.is_absolute() and candidate.name == "python" and candidate.is_file():
                python = candidate
    keys = ("HOME", "PATH", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE")
    env = {key: os.environ[key] for key in keys if key in os.environ}
    safe_path = os.pathsep.join(
        entry for entry in env.get("PATH", "/usr/bin:/bin").split(os.pathsep)
        if entry and os.path.isabs(entry)
    )
    env["PATH"] = safe_path or "/dev/null"
    subprocess.run(
        [python, "-I", Path(__file__).resolve(), "--check-project", workspace],
        env=env, check=True,
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--workspace", type=Path, help="Git checkout root to initialize or refresh")
    parser.add_argument("--ccc", type=Path, help="reuse ccc from an existing pinned virtual environment")
    parser.add_argument("--check-toolchain", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--configure", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--lock-fd", type=int, help=argparse.SUPPRESS)
    parser.add_argument("--lock-status", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--check-ready", type=Path, help=argparse.SUPPRESS)
    parser.add_argument("--check-project", type=Path, help=argparse.SUPPRESS)
    parser.add_argument("--recovery-status", action="store_true",
                        help="inspect the interrupted setup journal")
    parser.add_argument("--recover", metavar="TOKEN",
                        help="clear the inspected journal after verifying all writers stopped")
    args = parser.parse_args()
    if args.check_toolchain:
        engine.check_toolchain()
        return
    if args.check_project:
        try:
            import yaml  # noqa: F401
        except ModuleNotFoundError as error:
            if error.name != "yaml":
                raise
            raise ValueError(
                "Project settings need a Python interpreter with PyYAML. "
                "Run configuration-only setup without --workspace, then retry."
            ) from error
        engine.check_project_settings(args.check_project)
        return

    directory = engine.state_dir()
    if args.recovery_status or args.recover is not None:
        if args.recovery_status and args.recover is not None:
            raise ValueError("Choose either --recovery-status or --recover.")
        if args.workspace or args.ccc:
            raise ValueError("Recovery cannot be combined with setup options.")
        if not directory.is_dir():
            raise ValueError("There is no indexing state directory to recover.")
        result = manual_recovery(directory, args.recover)
        if result is not None:
            print(json.dumps(result))
        else:
            print("Interrupted setup journal cleared. Check and repair any partial state.")
        return
    if args.lock_status:
        print(lock_status(directory))
        return
    if args.check_ready:
        engine.runtime_env(directory)
        engine.check_toolchain()
        settings = json.loads((directory / "engine" / "global_settings.yml").read_text())
        if settings != engine.model_settings(directory / "models" / engine.REVISION):
            raise ValueError("The local model configuration has changed. Run setup.")
        engine.check_project_settings(args.check_ready)
        return
    if args.configure:
        if args.lock_fd is None:
            raise ValueError("Internal configuration requires the setup lock.")
        descriptor_stat = os.fstat(args.lock_fd)
        lock_stat = (directory / ".setup.lock").stat()
        if (descriptor_stat.st_dev, descriptor_stat.st_ino) != (lock_stat.st_dev, lock_stat.st_ino):
            raise ValueError("Invalid setup lock descriptor.")
        fcntl.flock(args.lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        configure(directory, args.workspace, args.lock_fd)
        return

    if sys.version_info < (3, 11) or os.name != "posix":
        raise ValueError("This proof of concept requires Python 3.11+ on macOS or Linux.")
    workspace = None
    if args.workspace:
        workspace = args.workspace.resolve(strict=True)
        root = engine.workspace_root(workspace)
        if root != workspace:
            raise ValueError(f"Pass the checkout root to --workspace: {root}")
        engine.runtime_env(directory)
        preflight_project(directory, workspace, args.ccc)
    directory.mkdir(parents=True, exist_ok=True, mode=0o700)

    def run_setup(lock_fd):
        config = directory / "config.json"
        if args.ccc is None and config.is_file():
            python = Path(json.loads(config.read_text())["python"])
        else:
            python = installed_python(directory, args.ccc, lock_fd)
        command = [python, "-I", Path(__file__).resolve(), "--configure",
                   "--lock-fd", str(lock_fd)]
        if workspace:
            command.extend(("--workspace", workspace))
        keys = (
            "HOME", "PATH", "TMPDIR", "LANG", "LC_ALL", "COPILOT_INDEXING_HOME", "HF_HOME",
            "HF_HUB_CACHE", "HUGGINGFACE_HUB_CACHE", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY",
            "https_proxy", "http_proxy", "no_proxy", "SSL_CERT_FILE", "REQUESTS_CA_BUNDLE",
        )
        env = {key: os.environ[key] for key in keys if key in os.environ}
        env["HF_HUB_DISABLE_TELEMETRY"] = "1"
        subprocess.run(command, env=env, check=True, pass_fds=(lock_fd,))

    with setup_lock(directory, workspace) as (lock_fd, journal):
        journal["phase"] = "active"
        write_journal(directory, journal)
        run_setup(lock_fd)


if __name__ == "__main__":
    try:
        main()
    except subprocess.CalledProcessError as error:
        sys.exit(error.returncode)
    except (OSError, ValueError, importlib.metadata.PackageNotFoundError) as error:
        sys.exit(str(error))
