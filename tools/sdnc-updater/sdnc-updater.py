#!/usr/bin/env python3
"""SDNC 宿主机轻量升级守护进程（支持持久化热补丁与整镜像大版本升级）。

仅依赖 Python 3.8+ 标准库，不向 Web 容器暴露 /var/run/docker.sock。
"""
from __future__ import annotations

import hmac
import hashlib
import http.server
import json
import os
import posixpath
import re
import shutil
import socket
import socketserver
import stat
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
import zipfile
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Set, Tuple

UPDATER_VERSION = "1.1.0-phase2"
SAFE_ID_RE = re.compile(r"^[a-zA-Z0-9._-]+$")
DEFAULT_MIN_HOTFIX_FREE_BYTES = 1 * 1024 * 1024 * 1024  # 1 GiB
DEFAULT_MIN_IMAGE_FREE_BYTES = 4 * 1024 * 1024 * 1024  # 4 GiB
DEFAULT_IMAGE_DISK_BUFFER_BYTES = 2 * 1024 * 1024 * 1024  # 2 GiB
DEFAULT_IMAGE_DISK_MULTIPLIER = 3
DEFAULT_GC_TTL_SECONDS = 24 * 3600
DEFAULT_BACKUP_RETENTION = 3

TERMINAL_JOB_STATES = {"SUCCEEDED", "FAILED", "ROLLED_BACK", "ROLLBACK_FAILED"}


def _parse_semver(ver: str) -> Tuple[Tuple[int, ...], str]:
    raw = str(ver or "").strip()
    if raw.startswith(("v", "V")):
        raw = raw[1:]
    core, _, pre = raw.partition("-")
    nums: List[int] = []
    for part in core.split("."):
        m = re.match(r"^(\d+)", part.strip())
        nums.append(int(m.group(1)) if m else 0)
    while len(nums) < 3:
        nums.append(0)
    return tuple(nums), pre


def compare_semver(a: str, b: str) -> int:
    """比较版本号大小：a < b 返回 -1，a == b 返回 0，a > b 返回 1。"""
    ca, pa = _parse_semver(a)
    cb, pb = _parse_semver(b)
    if ca != cb:
        return -1 if ca < cb else 1
    if pa == pb:
        return 0
    # 无预发布后缀版本高于带预发布后缀（如 1.1.0 > 1.1.0-rc.1）
    if not pa:
        return 1
    if not pb:
        return -1
    sa = [int(x) if x.isdigit() else x for x in pa.split(".")]
    sb = [int(x) if x.isdigit() else x for x in pb.split(".")]
    for xa, xb in zip(sa, sb):
        if xa == xb:
            continue
        if isinstance(xa, int) and isinstance(xb, int):
            return -1 if xa < xb else 1
        return -1 if str(xa) < str(xb) else 1
    return -1 if len(sa) < len(sb) else (1 if len(sa) > len(sb) else 0)


COMPONENT_IMAGE_ENV_KEYS: Dict[str, str] = {
    "console": "SDNC_CONSOLE_IMAGE",
    "csmctl": "SDNC_CSMCTL_IMAGE",
}


def read_env_file(env_file: Path) -> Dict[str, str]:
    values: Dict[str, str] = {}
    if not env_file.exists():
        return values
    for line in env_file.read_text(encoding="utf-8").splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("#") or "=" not in stripped:
            continue
        key, val = stripped.split("=", 1)
        values[key.strip()] = val.strip()
    return values


def update_env_file_atomic(env_file: Path, updates: Dict[str, str]) -> None:
    """原子更新 .env 中的指定键值，保留其余注释与配置项。"""
    env_file.parent.mkdir(parents=True, exist_ok=True)
    lines: List[str] = []
    if env_file.exists():
        lines = env_file.read_text(encoding="utf-8").splitlines()

    remaining = dict(updates)
    new_lines: List[str] = []
    for line in lines:
        stripped = line.strip()
        if not stripped or stripped.startswith("#") or "=" not in stripped:
            new_lines.append(line)
            continue
        key = stripped.split("=", 1)[0].strip()
        if key in remaining:
            new_lines.append(f"{key}={remaining.pop(key)}")
        else:
            new_lines.append(line)

    for key, val in remaining.items():
        new_lines.append(f"{key}={val}")

    content = "\n".join(new_lines) + "\n"
    tmp_path = env_file.with_name(f".{env_file.name}.tmp-{uuid.uuid4().hex[:6]}")
    tmp_path.write_text(content, encoding="utf-8")
    tmp_path.replace(env_file)


def utc_now_iso() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        while True:
            chunk = f.read(1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def validate_safe_id(value: str, field_name: str = "id") -> str:
    if not isinstance(value, str) or not value or not SAFE_ID_RE.match(value):
        raise ValueError(f"非法 {field_name}: {value!r}")
    if value in (".", "..") or ".." in value.split(".") and value.replace(".", "") == "":
        raise ValueError(f"非法 {field_name}: {value!r}")
    return value


def ensure_within(base: Path, target: Path) -> Path:
    base_res = base.resolve()
    target_res = target.resolve()
    if target_res != base_res and base_res not in target_res.parents:
        raise ValueError(f"路径越界被拒绝: {target_res}")
    return target_res


def _validate_archive_relpath(raw_name: str) -> List[str]:
    norm = raw_name.replace("\\", "/").lstrip("\ufeff")
    if not norm or norm.startswith("/"):
        raise ValueError(f"压缩包内存在绝对或空路径: {raw_name}")
    parts = [p for p in norm.split("/") if p and p != "."]
    if not parts:
        return []
    for seg in parts:
        if seg == "..":
            raise ValueError(f"压缩包内存在路径穿越: {raw_name}")
    return parts


def safe_extract_zip(zip_path: Path, dest_dir: Path) -> None:
    dest_dir.mkdir(parents=True, exist_ok=True)
    base_res = dest_dir.resolve()
    with zipfile.ZipFile(zip_path, "r") as zf:
        for info in zf.infolist():
            if info.is_dir():
                continue
            mode = (info.external_attr >> 16) & 0o170000
            if mode == stat.S_IFLNK:
                raise ValueError(f"压缩包禁止包含符号链接: {info.filename}")
            parts = _validate_archive_relpath(info.filename)
            if not parts:
                continue
            target = dest_dir.joinpath(*parts)
            ensure_within(base_res, target)
            target.parent.mkdir(parents=True, exist_ok=True)
            with zf.open(info, "r") as src, target.open("wb") as dst:
                shutil.copyfileobj(src, dst)


def safe_extract_tar(tar_path: Path, dest_dir: Path) -> None:
    dest_dir.mkdir(parents=True, exist_ok=True)
    base_res = dest_dir.resolve()
    with tarfile.open(tar_path, "r:*") as tf:
        for member in tf.getmembers():
            if member.issym() or member.islnk() or member.ischr() or member.isblk() or member.isfifo():
                raise ValueError(f"tar 包禁止包含链接或特殊设备文件: {member.name}")
            if member.isdir():
                continue
            parts = _validate_archive_relpath(member.name)
            if not parts:
                continue
            target = dest_dir.joinpath(*parts)
            ensure_within(base_res, target)
            target.parent.mkdir(parents=True, exist_ok=True)
            extracted = tf.extractfile(member)
            if extracted is None:
                continue
            with extracted as src, target.open("wb") as dst:
                shutil.copyfileobj(src, dst)


@dataclass
class UpdaterConfig:
    compose_project_name: str = "sdnc-console"
    compose_file: Path = Path("/opt/sdnc-stack/compose/docker-compose.yml")
    env_file: Path = Path("/opt/sdnc-stack/compose/.env")
    hotfix_root: Path = Path("/opt/sdnc-stack/hotfix")
    backup_root: Path = Path("/opt/sdnc-stack/backups")
    work_root: Path = Path("/opt/sdnc-stack/updater-work")
    sock_path: Path = Path("/run/sdnc-updater/updater.sock")
    sock_mode: int = 0o660
    token: str = ""
    console_service: str = "sdnc-console"
    csmctl_service: str = "sdnc-csmctl"
    console_health_url: str = "http://127.0.0.1:5001/health"
    console_checkpoint_url: str = "http://127.0.0.1:5001/api/system/upgrade/internal/checkpoint"
    min_hotfix_free_bytes: int = DEFAULT_MIN_HOTFIX_FREE_BYTES
    min_image_free_bytes: int = DEFAULT_MIN_IMAGE_FREE_BYTES
    image_disk_buffer_bytes: int = DEFAULT_IMAGE_DISK_BUFFER_BYTES
    image_disk_multiplier: int = DEFAULT_IMAGE_DISK_MULTIPLIER
    backup_retention: int = DEFAULT_BACKUP_RETENTION
    gc_ttl_seconds: int = DEFAULT_GC_TTL_SECONDS
    csmctl_verify_timeout_sec: float = 180.0
    console_verify_timeout_sec: float = 60.0
    verify_poll_interval_sec: float = 2.0
    console_stable_gap_sec: float = 3.0
    csmctl_ready_port: int = 8016
    csmctl_stable_sec: float = 15.0

    @classmethod
    def from_env(cls) -> "UpdaterConfig":
        return cls(
            compose_project_name=os.environ.get("COMPOSE_PROJECT_NAME", "sdnc-console").strip() or "sdnc-console",
            compose_file=Path(os.environ.get("COMPOSE_FILE", "/opt/sdnc-stack/compose/docker-compose.yml")),
            env_file=Path(os.environ.get("ENV_FILE", "/opt/sdnc-stack/compose/.env")),
            hotfix_root=Path(os.environ.get("HOTFIX_ROOT", "/opt/sdnc-stack/hotfix")),
            backup_root=Path(os.environ.get("BACKUP_ROOT", "/opt/sdnc-stack/backups")),
            work_root=Path(os.environ.get("WORK_ROOT", "/opt/sdnc-stack/updater-work")),
            sock_path=Path(os.environ.get("SOCK_PATH", "/run/sdnc-updater/updater.sock")),
            sock_mode=int(os.environ.get("SOCK_MODE", "0660"), 8),
            token=os.environ.get("SDNC_UPDATER_TOKEN", "").strip(),
            console_service=os.environ.get("CONSOLE_SERVICE", "sdnc-console").strip() or "sdnc-console",
            csmctl_service=os.environ.get("CSMCTL_SERVICE", "sdnc-csmctl").strip() or "sdnc-csmctl",
            console_health_url=os.environ.get("CONSOLE_HEALTH_URL", "http://127.0.0.1:5001/health"),
            console_checkpoint_url=os.environ.get(
                "CONSOLE_CHECKPOINT_URL",
                "http://127.0.0.1:5001/api/system/upgrade/internal/checkpoint",
            ),
            min_hotfix_free_bytes=int(os.environ.get("MIN_HOTFIX_FREE_BYTES", str(DEFAULT_MIN_HOTFIX_FREE_BYTES))),
            min_image_free_bytes=int(os.environ.get("MIN_IMAGE_FREE_BYTES", str(DEFAULT_MIN_IMAGE_FREE_BYTES))),
            image_disk_buffer_bytes=int(os.environ.get("IMAGE_DISK_BUFFER_BYTES", str(DEFAULT_IMAGE_DISK_BUFFER_BYTES))),
            image_disk_multiplier=max(1, int(os.environ.get("IMAGE_DISK_MULTIPLIER", str(DEFAULT_IMAGE_DISK_MULTIPLIER)))),
            backup_retention=max(1, int(os.environ.get("BACKUP_RETENTION", str(DEFAULT_BACKUP_RETENTION)))),
            gc_ttl_seconds=max(60, int(os.environ.get("GC_TTL_SECONDS", str(DEFAULT_GC_TTL_SECONDS)))),
            csmctl_verify_timeout_sec=float(os.environ.get("CSMCTL_VERIFY_TIMEOUT_SEC", "180")),
            console_verify_timeout_sec=float(os.environ.get("CONSOLE_VERIFY_TIMEOUT_SEC", "60")),
            csmctl_ready_port=int(os.environ.get("CSMCTL_READY_PORT", "8016")),
            csmctl_stable_sec=max(0.0, float(os.environ.get("CSMCTL_STABLE_SEC", "15"))),
        )


class RuntimeAdapter:
    """宿主机 Docker / HTTP 操作抽象，便于测试环境注入 Mock。"""

    def __init__(self, cfg: UpdaterConfig) -> None:
        self.cfg = cfg

    def _compose_cmd(self, *args: str) -> List[str]:
        return [
            "docker",
            "compose",
            "-p",
            self.cfg.compose_project_name,
            "-f",
            str(self.cfg.compose_file),
            "--env-file",
            str(self.cfg.env_file),
            *args,
        ]

    def _run(self, cmd: List[str], timeout: int = 120) -> str:
        proc = subprocess.run(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=timeout,
            check=False,
        )
        if proc.returncode != 0:
            raise RuntimeError(
                f"命令失败 ({proc.returncode}): {' '.join(cmd)}\n{proc.stderr.strip() or proc.stdout.strip()}"
            )
        return proc.stdout

    def get_service_container_id(self, service: str) -> Optional[str]:
        try:
            out = self._run(self._compose_cmd("ps", "-a", "-q", service), timeout=20).strip()
            return out.splitlines()[0].strip() if out else None
        except Exception:
            return None

    def inspect_container(self, container_id: str) -> Dict[str, Any]:
        out = self._run(["docker", "inspect", container_id], timeout=20)
        arr = json.loads(out)
        return arr[0] if isinstance(arr, list) and arr else {}

    def exec_cat_json(self, container_id: str, file_path: str) -> Optional[Dict[str, Any]]:
        proc = subprocess.run(
            ["docker", "exec", container_id, "cat", file_path],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=15,
            check=False,
        )
        if proc.returncode != 0 or not proc.stdout.strip():
            return None
        try:
            data = json.loads(proc.stdout)
            return data if isinstance(data, dict) else None
        except json.JSONDecodeError:
            return None

    def get_component_runtime_info(self, component: str) -> Dict[str, Any]:
        service = self.cfg.console_service if component == "console" else self.cfg.csmctl_service
        cid = self.get_service_container_id(service)
        info: Dict[str, Any] = {
            "component": component,
            "service": service,
            "containerId": cid,
            "containerStatus": "missing",
            "image": None,
            "imageVersion": None,
            "imageBuildId": None,
            "depLockSha256": None,
            "activeHotfix": None,
        }
        if not cid:
            return info

        insp = self.inspect_container(cid)
        state = insp.get("State") or {}
        config = insp.get("Config") or {}
        info["containerStatus"] = state.get("Status") or "unknown"
        info["restartCount"] = int(insp.get("RestartCount") or 0)
        info["image"] = config.get("Image")

        meta_path = "/opt/sdnc/.image-meta.json" if component == "console" else "/opt/csm-controller/.image-meta.json"
        meta = self.exec_cat_json(cid, meta_path)
        if meta:
            info["imageVersion"] = meta.get("imageVersion")
            info["imageBuildId"] = meta.get("imageBuildId")
            info["depLockSha256"] = meta.get("depLockSha256")
        elif component == "console":
            pkg = self.exec_cat_json(cid, "/opt/sdnc/package.json")
            if pkg:
                info["imageVersion"] = pkg.get("version")

        patch_path = (
            "/opt/sdnc/hotfix/active/patch-meta.json"
            if component == "console"
            else "/opt/csm-controller/hotfix/active/patch-meta.json"
        )
        patch_meta = self.exec_cat_json(cid, patch_path)
        if patch_meta:
            info["activeHotfix"] = patch_meta
        if component == "csmctl":
            rt_meta = self.exec_cat_json(cid, "/tmp/csmctl-runtime-meta.json")
            if rt_meta:
                info["runtimeMeta"] = rt_meta
        return info

    def checkpoint_console_sqlite(self) -> None:
        req = urllib.request.Request(
            self.cfg.console_checkpoint_url,
            data=b"{}",
            method="POST",
            headers={
                "Content-Type": "application/json",
                "X-Updater-Token": self.cfg.token,
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=10) as resp:
                resp.read()
        except Exception:
            # 不可达或尚未启动 checkpoint 接口时允许由后续 stop/cp 兜底
            pass

    def stop_service(self, service: str) -> None:
        self._run(self._compose_cmd("stop", service), timeout=60)

    def start_service(self, service: str) -> None:
        self._run(self._compose_cmd("up", "-d", "--no-deps", service), timeout=120)

    def restart_service(self, service: str) -> None:
        self._run(self._compose_cmd("restart", service), timeout=120)

    def recreate_service(self, service: str) -> None:
        self._run(self._compose_cmd("up", "-d", "--no-deps", "--pull", "never", service), timeout=180)

    def load_image_tar(self, tar_path: Path) -> str:
        return self._run(["docker", "load", "-i", str(tar_path)], timeout=600)

    def image_exists(self, repo_tag: str) -> bool:
        proc = subprocess.run(
            ["docker", "image", "inspect", repo_tag],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=20,
            check=False,
        )
        return proc.returncode == 0

    def remove_image(self, repo_tag: str) -> bool:
        proc = subprocess.run(
            ["docker", "image", "rm", repo_tag],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=30,
            check=False,
        )
        return proc.returncode == 0

    def backup_console_sqlite(self, dest_file: Path) -> bool:
        cid = self.get_service_container_id(self.cfg.console_service)
        if not cid:
            return False
        self.checkpoint_console_sqlite()
        dest_file.parent.mkdir(parents=True, exist_ok=True)
        proc = subprocess.run(
            ["docker", "cp", f"{cid}:/opt/sdnc/data/data.sqlite", str(dest_file)],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=60,
            check=False,
        )
        return proc.returncode == 0 and dest_file.exists()

    def backup_console_sqlite_cold(self, dest_file: Path) -> bool:
        """先刷新 WAL 并停机，再从数据卷冷备一致性的 data.sqlite 快照。"""
        cid = self.get_service_container_id(self.cfg.console_service)
        if not cid:
            return False
        self.checkpoint_console_sqlite()
        self.stop_service(self.cfg.console_service)
        dest_file.parent.mkdir(parents=True, exist_ok=True)
        proc = subprocess.run(
            ["docker", "cp", f"{cid}:/opt/sdnc/data/data.sqlite", str(dest_file)],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=60,
            check=False,
        )
        return proc.returncode == 0 and dest_file.exists()

    def restore_console_sqlite_cold(self, src_file: Path) -> bool:
        """停机并清理 WAL/SHM 残余后，把备份 data.sqlite 写回 sdnc-console 数据卷。"""
        if not src_file.exists():
            return False
        cid = self.get_service_container_id(self.cfg.console_service)
        if not cid:
            return False
        self.stop_service(self.cfg.console_service)
        subprocess.run(
            self._compose_cmd(
                "run",
                "--rm",
                "--no-deps",
                "--entrypoint",
                "sh",
                self.cfg.console_service,
                "-c",
                "rm -f /opt/sdnc/data/data.sqlite-wal /opt/sdnc/data/data.sqlite-shm",
            ),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=60,
            check=False,
        )
        proc = subprocess.run(
            ["docker", "cp", str(src_file), f"{cid}:/opt/sdnc/data/data.sqlite"],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=60,
            check=False,
        )
        return proc.returncode == 0

    def probe_console_health(self) -> Tuple[bool, Dict[str, Any]]:
        req = urllib.request.Request(self.cfg.console_health_url, method="GET")
        try:
            with urllib.request.urlopen(req, timeout=5) as resp:
                if resp.status != 200:
                    return False, {"httpStatus": resp.status}
                body = json.loads(resp.read().decode("utf-8"))
                return isinstance(body, dict) and body.get("status") == "OK", body if isinstance(body, dict) else {}
        except Exception as exc:
            return False, {"error": str(exc)}

    def probe_csmctl_runtime(self) -> Tuple[bool, Dict[str, Any]]:
        cid = self.get_service_container_id(self.cfg.csmctl_service)
        if not cid:
            return False, {"error": "container missing"}
        insp = self.inspect_container(cid)
        state = insp.get("State") or {}
        if state.get("Status") != "running":
            return False, {
                "status": state.get("Status"),
                "restartCount": int(insp.get("RestartCount") or 0),
                "startedAt": state.get("StartedAt"),
            }
        restart_count = int(insp.get("RestartCount") or 0)
        started_at = state.get("StartedAt")
        rt_meta = self.exec_cat_json(cid, "/tmp/csmctl-runtime-meta.json")
        if not rt_meta:
            return False, {"error": "runtime meta missing", "restartCount": restart_count}
        # runtime meta 由 entrypoint 在 JVM 启动前写出，只有监听端口可连才说明 Java 进程已就绪
        port = self.cfg.csmctl_ready_port
        hosts: List[str] = []
        networks = ((insp.get("NetworkSettings") or {}).get("Networks") or {})
        for net in networks.values():
            ip = (net or {}).get("IPAddress")
            if ip:
                hosts.append(str(ip))
        hosts.append("127.0.0.1")
        port_ready = False
        for host in hosts:
            try:
                with socket.create_connection((host, port), timeout=2):
                    port_ready = True
                    break
            except OSError:
                continue
        detail = {
            "restartCount": restart_count,
            "startedAt": started_at,
            "portReady": port_ready,
            "runtimeMeta": rt_meta,
        }
        if not port_ready:
            detail["error"] = f"csmctl 端口 {port} 未就绪"
            return False, detail
        return True, detail

    def free_disk_bytes(self, path: Path) -> int:
        check_path = path
        while not check_path.exists() and check_path != check_path.parent:
            check_path = check_path.parent
        usage = shutil.disk_usage(check_path)
        return int(usage.free)


class UpgradeEngine:
    """升级状态机、预检、热补丁轮转与回滚核心实现。"""

    def __init__(self, cfg: UpdaterConfig, adapter: Optional[RuntimeAdapter] = None) -> None:
        self.cfg = cfg
        self.adapter = adapter or RuntimeAdapter(cfg)
        self._lock = threading.Lock()
        self._job_io_lock = threading.Lock()
        self._active_job_id: Optional[str] = None
        self._ensure_dirs()

    def _ensure_dirs(self) -> None:
        for p in (
            self.cfg.hotfix_root / "console" / "archive",
            self.cfg.hotfix_root / "csmctl" / "archive",
            self.cfg.backup_root / "jobs",
            self.cfg.work_root / "uploads",
            self.cfg.work_root / "bundles",
        ):
            p.mkdir(parents=True, exist_ok=True)

    @property
    def history_file(self) -> Path:
        return self.cfg.backup_root / "history.jsonl"

    def _job_file(self, job_id: str) -> Path:
        validate_safe_id(job_id, "jobId")
        return self.cfg.backup_root / "jobs" / f"{job_id}.json"

    def _bundle_path(self, bundle_id: str) -> Path:
        validate_safe_id(bundle_id, "bundleId")
        bundles_dir = self.cfg.work_root / "bundles"
        return ensure_within(bundles_dir, bundles_dir / bundle_id)

    def cleanup_expired_work(self) -> int:
        cutoff = time.time() - self.cfg.gc_ttl_seconds
        removed = 0
        for sub in ("uploads", "bundles"):
            root = self.cfg.work_root / sub
            if not root.exists():
                continue
            for entry in root.iterdir():
                try:
                    if entry.stat().st_mtime < cutoff:
                        if entry.is_dir():
                            shutil.rmtree(entry, ignore_errors=True)
                        else:
                            entry.unlink(missing_ok=True)
                        removed += 1
                except OSError:
                    continue
        return removed

    def _prune_old_backups(self) -> Tuple[List[str], List[str]]:
        """按“最近 N 次成功升级”保留备份；未人工恢复的不可回滚失败现场始终保留。返回 (已删备份, 已删镜像)。"""
        history = self.get_history(page=1, page_size=500)["items"]
        rolled_back_targets = {
            str(item.get("targetJobId"))
            for item in history
            if item.get("action") == "rollback" and item.get("state") == "ROLLED_BACK" and item.get("targetJobId")
        }
        keep_ids: List[str] = []
        for item in history:
            if len(keep_ids) >= self.cfg.backup_retention:
                break
            jid = item.get("jobId")
            if (
                isinstance(jid, str)
                and item.get("action") == "apply"
                and item.get("state") == "SUCCEEDED"
                and jid not in rolled_back_targets
                and jid not in keep_ids
            ):
                keep_ids.append(jid)
        scene = self._unrecovered_irreversible_failure(history)
        if scene:
            keep_ids.append(str(scene["jobId"]))
        keep_set = set(keep_ids)

        # 收集仍需保留的镜像 tag（当前运行中容器镜像 + 保留备份引用的镜像）
        retained_images: Set[str] = set()
        for comp in ("console", "csmctl"):
            try:
                rt = self.adapter.get_component_runtime_info(comp)
                if rt.get("image"):
                    retained_images.add(str(rt["image"]))
            except Exception:
                pass
        for kid in keep_set:
            meta_p = self.cfg.backup_root / kid / "meta.json"
            if meta_p.exists():
                try:
                    m = json.loads(meta_p.read_text(encoding="utf-8"))
                    for k in ("previousImages", "targetImages"):
                        imgs = m.get(k)
                        if isinstance(imgs, dict):
                            for tag in imgs.values():
                                if tag:
                                    retained_images.add(str(tag))
                except Exception:
                    pass

        candidate_remove_tags: Set[str] = set()
        removed_backups: List[str] = []
        removed_images: List[str] = []
        for entry in self.cfg.backup_root.iterdir():
            if entry.name in ("history.jsonl", "jobs"):
                continue
            if entry.is_dir() and entry.name not in keep_set:
                meta_p = entry / "meta.json"
                if meta_p.exists():
                    try:
                        m = json.loads(meta_p.read_text(encoding="utf-8"))
                        for k in ("previousImages", "targetImages"):
                            imgs = m.get(k)
                            if isinstance(imgs, dict):
                                for tag in imgs.values():
                                    if tag:
                                        candidate_remove_tags.add(str(tag))
                    except Exception:
                        pass
                shutil.rmtree(entry, ignore_errors=True)
                removed_backups.append(entry.name)

        for tag in sorted(candidate_remove_tags - retained_images):
            try:
                if self.adapter.remove_image(tag):
                    removed_images.append(tag)
            except Exception:
                pass
        return sorted(removed_backups), removed_images

    def _unrecovered_irreversible_failure(self, history: List[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
        """最近一次整镜像升级若为不可回滚且失败，且 .env 仍指向失败目标镜像（现场未人工恢复），返回该历史条目。"""
        env_values = read_env_file(self.cfg.env_file)
        for item in history:
            if item.get("action") != "apply":
                continue
            if item.get("state") == "SUCCEEDED":
                return None
            if item.get("bundleType") != "image" or item.get("state") != "FAILED" or item.get("rollbackSupported", True):
                continue
            jid = str(item.get("jobId") or "")
            target_images: Dict[str, str] = {}
            meta_p = self.cfg.backup_root / jid / "meta.json"
            if jid and meta_p.exists():
                try:
                    imgs = json.loads(meta_p.read_text(encoding="utf-8")).get("targetImages")
                    if isinstance(imgs, dict):
                        target_images = {str(k): str(v) for k, v in imgs.items() if v}
                except Exception:
                    target_images = {}
            ver = str(item.get("targetVersion") or "")
            for comp in item.get("components") or []:
                cur = env_values.get(COMPONENT_IMAGE_ENV_KEYS.get(str(comp), ""), "")
                if not cur:
                    continue
                expected = target_images.get(str(comp))
                if (expected and cur == expected) or (not expected and ver and cur.endswith(f":{ver}")):
                    return item
        return None

    def _write_job(self, job: Dict[str, Any]) -> None:
        path = self._job_file(job["jobId"])
        payload = json.dumps(job, ensure_ascii=False, indent=2)
        with self._job_io_lock:
            tmp = path.with_suffix(".tmp")
            tmp.write_text(payload, encoding="utf-8")
            tmp.replace(path)

    def _append_log(self, job: Dict[str, Any], text: str) -> None:
        job.setdefault("logs", []).append(f"[{utc_now_iso()}] {text}")
        job["updatedAt"] = utc_now_iso()
        self._write_job(job)

    def _set_stage(self, job: Dict[str, Any], state: str, progress: int, log_line: Optional[str] = None) -> None:
        job["state"] = state
        job["progress"] = progress
        job["updatedAt"] = utc_now_iso()
        if log_line:
            job.setdefault("logs", []).append(f"[{utc_now_iso()}] {log_line}")
        self._write_job(job)

    def _record_history(self, job: Dict[str, Any]) -> None:
        entry = {
            "jobId": job.get("jobId"),
            "action": job.get("action", "apply"),
            "bundleId": job.get("bundleId"),
            "bundleType": job.get("bundleType"),
            "targetJobId": job.get("targetJobId"),
            "targetVersion": job.get("targetVersion"),
            "baseVersion": job.get("baseVersion"),
            "components": job.get("components", []),
            "rollbackSupported": job.get("rollbackSupported", True),
            "operator": job.get("operator") or "unknown",
            "state": job.get("state"),
            "error": job.get("error"),
            "startedAt": job.get("createdAt"),
            "finishedAt": job.get("finishedAt") or utc_now_iso(),
        }
        with self._lock:
            with self.history_file.open("a", encoding="utf-8") as f:
                f.write(json.dumps(entry, ensure_ascii=False) + "\n")

    def get_job(self, job_id: str) -> Optional[Dict[str, Any]]:
        path = self._job_file(job_id)
        with self._job_io_lock:
            if not path.exists():
                return None
            return json.loads(path.read_text(encoding="utf-8"))

    def get_history(self, page: int = 1, page_size: int = 20) -> Dict[str, Any]:
        if not self.history_file.exists():
            return {"items": [], "total": 0, "page": page, "pageSize": page_size}
        lines = [ln.strip() for ln in self.history_file.read_text(encoding="utf-8").splitlines() if ln.strip()]
        items: List[Dict[str, Any]] = []
        for ln in reversed(lines):
            try:
                items.append(json.loads(ln))
            except json.JSONDecodeError:
                continue
        total = len(items)
        start = max(0, (page - 1) * page_size)
        return {
            "items": items[start : start + page_size],
            "total": total,
            "page": page,
            "pageSize": page_size,
        }

    def _has_rollback_snapshot(self) -> Tuple[bool, Optional[str]]:
        for comp in ("console", "csmctl"):
            prev_meta = self.cfg.hotfix_root / comp / "previous" / "patch-meta.json"
            active_meta = self.cfg.hotfix_root / comp / "active" / "patch-meta.json"
            if prev_meta.exists() or active_meta.exists():
                return True, None
        return False, "当前两组件均运行在镜像基线且无历史热补丁快照"

    def _find_hotfix_rollback_target(self) -> Tuple[Optional[str], List[str]]:
        """定位最近一次未被回滚的成功热补丁任务，返回 (jobId, 该任务涉及且仍有快照的组件)。"""
        history = self.get_history(page=1, page_size=200)["items"]
        rolled_back_targets: Set[str] = set()
        for item in history:
            if item.get("action") == "rollback" and item.get("state") == "ROLLED_BACK":
                tj = item.get("targetJobId")
                if isinstance(tj, str) and tj:
                    rolled_back_targets.add(tj)
                continue
            if item.get("action") != "apply" or item.get("state") != "SUCCEEDED":
                continue
            if item.get("bundleType") == "image":
                break
            jid = str(item.get("jobId") or "")
            if not jid or jid in rolled_back_targets:
                continue
            comps = [
                c
                for c in (item.get("components") or [])
                if c in ("console", "csmctl")
                and (
                    (self.cfg.hotfix_root / c / "active" / "patch-meta.json").exists()
                    or (self.cfg.hotfix_root / c / "previous" / "patch-meta.json").exists()
                )
            ]
            if comps:
                return jid, comps
        return None, []

    def _hotfix_slot_version(self, comp: str, slot: str) -> Optional[str]:
        meta_p = self.cfg.hotfix_root / comp / slot / "patch-meta.json"
        if not meta_p.exists():
            return None
        try:
            meta = json.loads(meta_p.read_text(encoding="utf-8"))
            return str(meta.get("targetVersion")) if meta.get("targetVersion") else None
        except Exception:
            return None

    @staticmethod
    def _summarize_versions(versions: Dict[str, Optional[str]]) -> Optional[str]:
        vals = {v for v in versions.values() if v}
        if not vals:
            return None
        if len(vals) == 1 and all(versions.values()):
            return next(iter(vals))
        return ", ".join(f"{k}={v or 'unknown'}" for k, v in versions.items())

    def _detect_rollback_target(self) -> Tuple[bool, str, Optional[str], Optional[str]]:
        """判定当前可执行的回滚通道：hotfix / image / none。"""
        has_active_hotfix = any(
            (self.cfg.hotfix_root / comp / "active" / "patch-meta.json").exists()
            or (self.cfg.hotfix_root / comp / "previous" / "patch-meta.json").exists()
            for comp in ("console", "csmctl")
        )
        history = self.get_history(page=1, page_size=100)["items"]
        scene = self._unrecovered_irreversible_failure(history)
        if scene:
            jid = str(scene.get("jobId") or "")
            return (
                False,
                "none",
                None,
                f"最近一次整镜像升级 {scene.get('targetVersion') or ''}（任务 {jid}）失败且声明不可回滚，现场已保留；"
                f"请按备份目录 {self.cfg.backup_root / jid} 人工应急恢复后再操作",
            )
        rolled_back_targets: Set[str] = set()
        for item in history:
            if item.get("action") == "rollback" and item.get("state") == "ROLLED_BACK":
                tj = item.get("targetJobId")
                if isinstance(tj, str) and tj:
                    rolled_back_targets.add(tj)
                continue
            if item.get("action") == "apply" and item.get("state") == "SUCCEEDED":
                if item.get("bundleType") == "image" and not has_active_hotfix:
                    jid = str(item.get("jobId") or "")
                    if jid in rolled_back_targets:
                        break
                    if not item.get("rollbackSupported", True):
                        return (
                            False,
                            "none",
                            None,
                            "最近一次整镜像升级含不可逆变更（rollbackSupported=false），不支持自动或手工回滚",
                        )
                    bdir = self.cfg.backup_root / jid
                    if jid and (bdir / "meta.json").exists() and (bdir / "env.bak").exists():
                        return (
                            True,
                            "image",
                            jid,
                            f"可回滚至整镜像升级前快照（任务 {jid}，将同步恢复升级前 SQLite 数据库与镜像）",
                        )
                break

        can_hf, hf_reason = self._has_rollback_snapshot()
        return can_hf, ("hotfix" if can_hf else "none"), None, hf_reason

    def get_status(self) -> Dict[str, Any]:
        self.cleanup_expired_work()
        console_info = self.adapter.get_component_runtime_info("console")
        csmctl_info = self.adapter.get_component_runtime_info("csmctl")
        active_job = None
        with self._lock:
            if self._active_job_id:
                active_job = self.get_job(self._active_job_id)
        can_rollback, rb_mode, rb_target_job, rollback_reason = self._detect_rollback_target()
        history = self.get_history(page=1, page_size=1)["items"]
        scene = self._unrecovered_irreversible_failure(self.get_history(page=1, page_size=100)["items"])
        manual_recovery = (
            {
                "jobId": scene.get("jobId"),
                "targetVersion": scene.get("targetVersion"),
                "components": scene.get("components") or [],
                "backupDir": str(self.cfg.backup_root / str(scene.get("jobId") or "")),
                "error": scene.get("error"),
            }
            if scene
            else None
        )
        return {
            "updaterAvailable": True,
            "updaterVersion": UPDATER_VERSION,
            "composeProjectName": self.cfg.compose_project_name,
            "freeDiskBytes": self.adapter.free_disk_bytes(self.cfg.hotfix_root),
            "minHotfixFreeBytes": self.cfg.min_hotfix_free_bytes,
            "components": {
                "console": console_info,
                "csmctl": csmctl_info,
            },
            "activeJob": active_job,
            "lastHistory": history[0] if history else None,
            "canRollback": can_rollback and active_job is None,
            "rollbackMode": rb_mode,
            "rollbackTargetJobId": rb_target_job,
            "rollbackHint": rollback_reason,
            "manualRecovery": manual_recovery,
        }

    def delete_bundle(self, bundle_id: str, force: bool = False) -> bool:
        path = self._bundle_path(bundle_id)
        if not force:
            with self._lock:
                active_id = self._active_job_id
            if active_id:
                active_job = self.get_job(active_id)
                if active_job and active_job.get("bundleId") == bundle_id:
                    raise RuntimeError(f"BUSY: 离线包 {bundle_id} 正被任务 {active_id} 使用，禁止删除")
        if not path.exists():
            return False
        path.unlink(missing_ok=True)
        return True

    def _extract_bundle_to_temp(self, bundle_path: Path, staging: Path) -> Dict[str, Any]:
        lower = bundle_path.name.lower()
        if lower.endswith(".zip"):
            safe_extract_zip(bundle_path, staging)
        elif lower.endswith(".tar.gz") or lower.endswith(".tgz"):
            safe_extract_tar(bundle_path, staging)
        else:
            raise ValueError(f"不支持的离线包扩展名: {bundle_path.name}")

        manifest_file = staging / "manifest.json"
        if not manifest_file.exists():
            raise ValueError("离线包缺少 manifest.json")
        manifest = json.loads(manifest_file.read_text(encoding="utf-8-sig"))
        if not isinstance(manifest, dict):
            raise ValueError("manifest.json 格式无效")
        return manifest

    def inspect_bundle(self, bundle_id: str) -> Dict[str, Any]:
        bundle_path = self._bundle_path(bundle_id)
        if not bundle_path.exists() or not bundle_path.is_file():
            raise FileNotFoundError(f"找不到上传包: {bundle_id}")

        with tempfile.TemporaryDirectory(dir=str(self.cfg.work_root / "uploads")) as tmp:
            staging = Path(tmp)
            manifest = self._extract_bundle_to_temp(bundle_path, staging)
            errors: List[str] = []
            warnings: List[str] = []

            if manifest.get("schemaVersion") != 2:
                errors.append(f"不支持的 manifest schemaVersion: {manifest.get('schemaVersion')}")
            if manifest.get("product") != "sdnc":
                errors.append(f"产品标识不匹配（期望 sdnc，实际 {manifest.get('product')}）")

            bundle_type = manifest.get("bundleType")
            if bundle_type not in ("hotfix", "image"):
                errors.append(f"不支持的 bundleType: {bundle_type}")

            target_version = str(manifest.get("targetVersion") or "").strip()
            base_version = str(manifest.get("baseVersion") or "").strip()
            min_from_version = str(manifest.get("minFromVersion") or "").strip()
            if not target_version:
                errors.append("manifest.json 缺少 targetVersion")
            if bundle_type == "hotfix" and not base_version:
                errors.append("hotfix 包必须指定 baseVersion")

            components = manifest.get("components")
            if not isinstance(components, list) or not components:
                errors.append("manifest.json 缺少 components 列表")
                components = []
            for comp in components:
                if comp not in ("console", "csmctl"):
                    errors.append(f"未知组件名: {comp}")

            artifacts = manifest.get("artifacts")
            if not isinstance(artifacts, list) or not artifacts:
                errors.append("manifest.json 缺少 artifacts 列表")
                artifacts = []

            # 验证每个 artifact 存在性、防路径穿越与 SHA256
            staging_res = staging.resolve()
            verified_artifacts: List[Dict[str, Any]] = []
            for art in artifacts:
                if not isinstance(art, dict):
                    errors.append("artifacts 条目格式无效")
                    continue
                rel_path = str(art.get("path") or "").strip()
                expected_sha = str(art.get("sha256") or "").strip().lower()
                comp = art.get("component")
                kind = art.get("kind")
                repo_tag = str(art.get("repoTag") or "").strip() or None
                try:
                    parts = _validate_archive_relpath(rel_path)
                    art_file = ensure_within(staging_res, staging_res.joinpath(*parts))
                except Exception as exc:
                    errors.append(f"artifact 路径非法 ({rel_path}): {exc}")
                    continue
                if not art_file.exists() or not art_file.is_file():
                    errors.append(f"缺失 artifact 文件: {rel_path}")
                    continue
                actual_sha = sha256_file(art_file)
                if expected_sha and actual_sha.lower() != expected_sha:
                    errors.append(f"artifact SHA256 校验失败: {rel_path}")
                    continue
                if bundle_type == "image" and kind in ("console-image-tar", "csmctl-image-tar") and not repo_tag:
                    errors.append(f"整镜像 artifact 缺少 repoTag: {rel_path}")
                    continue
                verified_artifacts.append(
                    {
                        "component": comp,
                        "kind": kind,
                        "path": rel_path,
                        "repoTag": repo_tag,
                        "sizeBytes": art_file.stat().st_size,
                        "sha256": actual_sha,
                    }
                )

            # 按组件比对当前运行镜像版本 / 依赖指纹或整镜像升迁规则
            runtime_comp: Dict[str, Dict[str, Any]] = {}
            dep_hashes = manifest.get("dependencyLockHash") if isinstance(manifest.get("dependencyLockHash"), dict) else {}
            for comp in components:
                if comp not in ("console", "csmctl"):
                    continue
                rt = self.adapter.get_component_runtime_info(comp)
                runtime_comp[comp] = rt
                cur_ver = str(rt.get("imageVersion") or "").strip()
                if rt.get("containerStatus") != "running":
                    errors.append(f"组件 {comp} 当前未处于运行状态（{rt.get('containerStatus')}）")
                elif bundle_type == "hotfix":
                    if base_version and cur_ver and cur_ver != base_version:
                        errors.append(f"组件 {comp} 基础版本不兼容：运行中 {cur_ver}，补丁要求 {base_version}")
                elif bundle_type == "image":
                    if cur_ver and target_version and compare_semver(target_version, cur_ver) < 0:
                        errors.append(
                            f"组件 {comp} 禁止通过普通通道跨版本降级（当前 {cur_ver} > 目标 {target_version}），如需回退请使用回滚功能"
                        )
                    if cur_ver and min_from_version and compare_semver(cur_ver, min_from_version) < 0:
                        errors.append(
                            f"组件 {comp} 当前版本 {cur_ver} 低于最低可升级基线 {min_from_version}"
                        )
                    if rt.get("activeHotfix"):
                        warnings.append(f"组件 {comp} 当前已激活热补丁，整镜像升级将自动归档旧热补丁")

                if bundle_type == "hotfix":
                    expected_dep = str(dep_hashes.get(comp) or "").strip()
                    live_dep = str(rt.get("depLockSha256") or "").strip()
                    if expected_dep and live_dep and expected_dep != live_dep:
                        errors.append(f"组件 {comp} 依赖锁指纹发生变化，禁止打热补丁，请改用整镜像升级")
                    elif expected_dep and not live_dep:
                        warnings.append(f"运行中 {comp} 容器未包含 .image-meta.json 依赖指纹，跳过依赖哈希比对")
                    if not any(a["component"] == comp for a in verified_artifacts):
                        errors.append(f"组件 {comp} 未提供任何有效交付文件")
                elif bundle_type == "image":
                    expected_kind = "console-image-tar" if comp == "console" else "csmctl-image-tar"
                    if not any(a["component"] == comp and a["kind"] == expected_kind for a in verified_artifacts):
                        errors.append(f"组件 {comp} 缺少有效整镜像 tar 文件（期望 kind={expected_kind}）")

            bundle_size = bundle_path.stat().st_size
            required_free = (
                max(
                    self.cfg.min_image_free_bytes,
                    bundle_size * self.cfg.image_disk_multiplier + self.cfg.image_disk_buffer_bytes,
                )
                if bundle_type == "image"
                else self.cfg.min_hotfix_free_bytes
            )
            free_bytes = self.adapter.free_disk_bytes(self.cfg.hotfix_root)
            if free_bytes < required_free:
                errors.append(
                    f"宿主机可用磁盘空间不足（当前 {free_bytes // (1024 * 1024)} MiB，要求 >= {required_free // (1024 * 1024)} MiB）"
                )

            return {
                "compatible": len(errors) == 0,
                "errors": errors,
                "warnings": warnings,
                "bundleId": bundle_id,
                "bundleSizeBytes": bundle_size,
                "freeDiskBytes": free_bytes,
                "requiredFreeDiskBytes": required_free,
                "manifest": {
                    "schemaVersion": manifest.get("schemaVersion"),
                    "product": manifest.get("product"),
                    "bundleType": bundle_type,
                    "targetVersion": target_version,
                    "baseVersion": base_version,
                    "minFromVersion": min_from_version or None,
                    "baseImageBuildId": manifest.get("baseImageBuildId"),
                    "components": components,
                    "rollbackSupported": bool(manifest.get("rollbackSupported", True)),
                    "builtAt": manifest.get("builtAt"),
                    "gitCommit": manifest.get("gitCommit"),
                    "releaseNotes": manifest.get("releaseNotes") or "",
                    "dependencyLockHash": dep_hashes,
                },
                "artifacts": verified_artifacts,
                "runtimeComponents": runtime_comp,
            }

    def start_apply_job(self, bundle_id: str, operator: str, job_id: Optional[str] = None) -> Dict[str, Any]:
        validate_safe_id(bundle_id, "bundleId")
        jid = validate_safe_id(job_id or f"job-{time.strftime('%Y%m%d-%H%M%S')}-{uuid.uuid4().hex[:8]}", "jobId")
        with self._lock:
            if self._active_job_id is not None:
                raise RuntimeError("BUSY: 已有升级或回滚任务正在执行中")
            self._active_job_id = jid

        job: Dict[str, Any] = {
            "jobId": jid,
            "action": "apply",
            "bundleId": bundle_id,
            "bundleType": "hotfix",
            "operator": operator,
            "state": "PENDING",
            "progress": 5,
            "components": [],
            "targetVersion": None,
            "baseVersion": None,
            "rollbackSupported": True,
            "createdAt": utc_now_iso(),
            "updatedAt": utc_now_iso(),
            "finishedAt": None,
            "error": None,
            "logs": [f"[{utc_now_iso()}] 已接收升级任务，发起人：{operator}"],
        }
        self._write_job(job)

        t = threading.Thread(target=self._run_apply_job, args=(job,), daemon=True)
        t.start()
        return job

    def start_rollback_job(self, operator: str, job_id: Optional[str] = None) -> Dict[str, Any]:
        can_rb, rb_mode, rb_target_job, reason = self._detect_rollback_target()
        if not can_rb:
            raise ValueError(reason or "当前无可回滚的历史快照")
        rb_components: List[str] = []
        if rb_mode == "hotfix":
            rb_target_job, rb_components = self._find_hotfix_rollback_target()
        jid = validate_safe_id(job_id or f"rb-{time.strftime('%Y%m%d-%H%M%S')}-{uuid.uuid4().hex[:8]}", "jobId")
        with self._lock:
            if self._active_job_id is not None:
                raise RuntimeError("BUSY: 已有升级或回滚任务正在执行中")
            self._active_job_id = jid

        job: Dict[str, Any] = {
            "jobId": jid,
            "action": "rollback",
            "bundleId": None,
            "bundleType": rb_mode,
            "targetJobId": rb_target_job,
            "operator": operator,
            "state": "ROLLING_BACK",
            "progress": 10,
            "components": rb_components,
            "targetVersion": None,
            "baseVersion": None,
            "rollbackSupported": True,
            "createdAt": utc_now_iso(),
            "updatedAt": utc_now_iso(),
            "finishedAt": None,
            "error": None,
            "logs": [f"[{utc_now_iso()}] 已接收{('整镜像' if rb_mode == 'image' else '热补丁')}回滚任务，发起人：{operator}"],
        }
        self._write_job(job)

        t = threading.Thread(target=self._run_manual_rollback_job, args=(job, rb_mode, rb_target_job), daemon=True)
        t.start()
        return job

    def _prepare_component_hotfix_staging(
        self,
        comp: str,
        staging: Path,
        staging_comp_dir: Path,
        manifest: Dict[str, Any],
        artifacts: List[Dict[str, Any]],
    ) -> None:
        if staging_comp_dir.exists():
            shutil.rmtree(staging_comp_dir)
        staging_comp_dir.mkdir(parents=True, exist_ok=True)
        comp_arts = [a for a in artifacts if a["component"] == comp]

        if comp == "console":
            tar_art = next((a for a in comp_arts if a["kind"] == "console-bundle-tar"), None)
            if not tar_art:
                raise ValueError("console 缺少 console-bundle-tar artifact")
            tar_file = ensure_within(staging, staging.joinpath(*_validate_archive_relpath(tar_art["path"])))
            safe_extract_tar(tar_file, staging_comp_dir)
            if not (staging_comp_dir / "dist" / "src" / "index.js").exists():
                raise ValueError("console.tar.gz 缺少 dist/src/index.js")
            # 防止误带 package.json 进入只读目录干扰 resolveBackendRoot
            pkg_file = staging_comp_dir / "package.json"
            if pkg_file.exists():
                pkg_file.unlink()
        elif comp == "csmctl":
            jar_art = next((a for a in comp_arts if a["kind"] == "csmctl-app-jar"), None)
            res_art = next((a for a in comp_arts if a["kind"] == "csmctl-resources-tar"), None)
            if not jar_art and not res_art:
                raise ValueError("csmctl 至少须包含 app.jar 或 resources.tar.gz")
            if jar_art:
                src_jar = ensure_within(staging, staging.joinpath(*_validate_archive_relpath(jar_art["path"])))
                shutil.copy2(src_jar, staging_comp_dir / "app.jar")
            if res_art:
                src_res = ensure_within(staging, staging.joinpath(*_validate_archive_relpath(res_art["path"])))
                safe_extract_tar(src_res, staging_comp_dir / "resources")

        dep_hashes = manifest.get("dependencyLockHash") if isinstance(manifest.get("dependencyLockHash"), dict) else {}
        patch_meta = {
            "component": comp,
            "targetVersion": manifest.get("targetVersion"),
            "baseVersion": manifest.get("baseVersion"),
            "baseImageBuildId": manifest.get("baseImageBuildId"),
            "depLockSha256": dep_hashes.get(comp),
            "gitCommit": manifest.get("gitCommit"),
            "builtAt": manifest.get("builtAt"),
            "appliedAt": utc_now_iso(),
            "releaseNotes": manifest.get("releaseNotes") or "",
        }
        (staging_comp_dir / "patch-meta.json").write_text(
            json.dumps(patch_meta, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )

    def _rotate_hotfix_to_active(self, comp: str, staging_comp_dir: Path) -> None:
        comp_root = self.cfg.hotfix_root / comp
        active_dir = comp_root / "active"
        prev_dir = comp_root / "previous"
        if prev_dir.exists():
            shutil.rmtree(prev_dir)
        if active_dir.exists():
            active_dir.replace(prev_dir)
        staging_comp_dir.replace(active_dir)

    def _restore_hotfix_previous(self, comp: str) -> str:
        comp_root = self.cfg.hotfix_root / comp
        active_dir = comp_root / "active"
        prev_dir = comp_root / "previous"
        if active_dir.exists():
            shutil.rmtree(active_dir)
        if prev_dir.exists():
            prev_dir.replace(active_dir)
            return "已恢复上一版热补丁"
        return "无上一版热补丁，已清回镜像内置基线"

    def _wait_csmctl_stable(
        self,
        accept: Callable[[Dict[str, Any]], bool],
    ) -> Tuple[bool, Dict[str, Any]]:
        """等待 csmctl 端口就绪且在稳定窗口内未发生容器重启（防崩溃循环误判为成功）。"""
        deadline = time.time() + self.cfg.csmctl_verify_timeout_sec + self.cfg.csmctl_stable_sec
        last_detail: Dict[str, Any] = {}
        stable_since: Optional[float] = None
        stable_key: Optional[Tuple[Any, Any]] = None
        last_restart: Optional[int] = None
        restart_bumps = 0
        restarting_streak = 0
        while time.time() < deadline:
            ok, detail = self.adapter.probe_csmctl_runtime()
            last_detail = detail
            # 正常拉起最多一次重启；验收期间重启计数再涨两次，或一直停在 restarting，视为崩溃循环，不再等满超时
            rc = detail.get("restartCount")
            if isinstance(rc, int):
                if last_restart is not None and rc > last_restart:
                    restart_bumps += 1
                    if restart_bumps >= 2:
                        return False, {**detail, "error": "验收期间容器重启次数连续增加，判定为崩溃循环"}
                last_restart = rc
            if detail.get("status") == "restarting":
                restarting_streak += 1
                if restarting_streak >= 3:
                    return False, {**detail, "error": "容器持续处于 restarting，判定为崩溃循环"}
            else:
                restarting_streak = 0
            if ok and accept(detail):
                key = (detail.get("restartCount"), detail.get("startedAt"))
                if stable_since is None or key != stable_key:
                    stable_since = time.time()
                    stable_key = key
                if time.time() - stable_since >= self.cfg.csmctl_stable_sec:
                    return True, detail
            else:
                stable_since = None
                stable_key = None
            time.sleep(self.cfg.verify_poll_interval_sec)
        return False, last_detail

    def _verify_csmctl(self, target_version: str) -> Tuple[bool, str]:
        ok, detail = self._wait_csmctl_stable(
            lambda d: (d.get("runtimeMeta") or {}).get("activeHotfixVersion") == target_version
        )
        if ok:
            return True, (
                f"sdnc-csmctl 验收通过（生效版本 {target_version}，端口就绪且稳定 "
                f"{int(self.cfg.csmctl_stable_sec)}s 内无重启）"
            )
        return False, f"sdnc-csmctl 健康验收超时、版本不匹配或进程反复重启: {detail}"

    def _verify_console(self, target_version: str, expect_csmctl_reachable: bool) -> Tuple[bool, str]:
        deadline = time.time() + self.cfg.console_verify_timeout_sec
        last_detail: Dict[str, Any] = {}
        consecutive_ok = 0
        while time.time() < deadline:
            ok, body = self.adapter.probe_console_health()
            last_detail = body
            if ok:
                upgrade_info = body.get("upgrade") if isinstance(body.get("upgrade"), dict) else {}
                active_hf = upgrade_info.get("activeHotfixVersion")
                csm_dep = ((body.get("dependencies") or {}).get("csmctl") or {}) if isinstance(body.get("dependencies"), dict) else {}
                csm_ok = (not expect_csmctl_reachable) or bool(csm_dep.get("reachable", True))
                if active_hf == target_version and csm_ok:
                    consecutive_ok += 1
                    if consecutive_ok >= 2:
                        return True, f"sdnc-console 连续两次健康验收通过（生效版本 {target_version}）"
                    time.sleep(self.cfg.console_stable_gap_sec)
                    continue
            consecutive_ok = 0
            time.sleep(self.cfg.verify_poll_interval_sec)
        return False, f"sdnc-console 健康验收超时或版本未生效: {last_detail}"

    def _archive_component_hotfix(self, comp: str, job_id: str) -> bool:
        comp_root = self.cfg.hotfix_root / comp
        archive_dir = comp_root / "archive"
        archive_dir.mkdir(parents=True, exist_ok=True)
        archived = False
        for slot in ("active", "previous"):
            src = comp_root / slot
            if src.exists():
                dst = archive_dir / f"{job_id}-{slot}"
                if dst.exists():
                    shutil.rmtree(dst, ignore_errors=True)
                src.replace(dst)
                archived = True
        return archived

    def _restore_hotfix_snapshot_from_backup(self, backup_dir: Path, components: List[str]) -> None:
        hf_snap = backup_dir / "hotfix-snapshot"
        for comp in components:
            comp_root = self.cfg.hotfix_root / comp
            for slot in ("active", "previous"):
                cur = comp_root / slot
                if cur.exists():
                    shutil.rmtree(cur, ignore_errors=True)
                snap_slot = hf_snap / comp / slot
                if snap_slot.exists():
                    shutil.copytree(snap_slot, cur, dirs_exist_ok=True)

    def _verify_csmctl_image(self, target_version: str, expected_image: Optional[str]) -> Tuple[bool, str]:
        seen: Dict[str, Any] = {}

        def accept(detail: Dict[str, Any]) -> bool:
            rt_info = self.adapter.get_component_runtime_info("csmctl")
            seen["runtimeInfo"] = {"image": rt_info.get("image"), "status": rt_info.get("containerStatus")}
            if rt_info.get("containerStatus") != "running":
                return False
            rt = detail.get("runtimeMeta") or {}
            img_match = (not expected_image) or (rt_info.get("image") == expected_image)
            return bool(img_match and rt.get("imageVersion") == target_version and rt.get("activeHotfixVersion") is None)

        ok, detail = self._wait_csmctl_stable(accept)
        if ok:
            return True, f"sdnc-csmctl 整镜像验收通过（版本 {target_version}，镜像 {(seen.get('runtimeInfo') or {}).get('image')}）"
        merged = {**seen, **detail}
        return False, f"sdnc-csmctl 整镜像健康验收超时、版本/镜像未匹配或进程反复重启: {merged}"

    def _verify_console_image(
        self,
        target_version: str,
        expected_image: Optional[str],
        expect_csmctl_reachable: bool,
    ) -> Tuple[bool, str]:
        deadline = time.time() + self.cfg.console_verify_timeout_sec
        last_detail: Dict[str, Any] = {}
        consecutive_ok = 0
        while time.time() < deadline:
            rt_info = self.adapter.get_component_runtime_info("console")
            ok, body = self.adapter.probe_console_health()
            last_detail = {"image": rt_info.get("image"), **body}
            if ok and rt_info.get("containerStatus") == "running":
                upgrade_info = body.get("upgrade") if isinstance(body.get("upgrade"), dict) else {}
                csm_dep = ((body.get("dependencies") or {}).get("csmctl") or {}) if isinstance(body.get("dependencies"), dict) else {}
                csm_ok = (not expect_csmctl_reachable) or bool(csm_dep.get("reachable", True))
                img_match = (not expected_image) or (rt_info.get("image") == expected_image)
                if (
                    img_match
                    and upgrade_info.get("imageVersion") == target_version
                    and upgrade_info.get("activeHotfixVersion") is None
                    and csm_ok
                ):
                    consecutive_ok += 1
                    if consecutive_ok >= 2:
                        return True, f"sdnc-console 连续两次整镜像健康验收通过（版本 {target_version}，镜像 {rt_info.get('image')}）"
                    time.sleep(self.cfg.console_stable_gap_sec)
                    continue
            consecutive_ok = 0
            time.sleep(self.cfg.verify_poll_interval_sec)
        return False, f"sdnc-console 整镜像健康验收超时或版本/镜像未匹配: {last_detail}"

    def _run_apply_job(self, job: Dict[str, Any]) -> None:
        affected_components: List[str] = []
        backup_dir = self.cfg.backup_root / job["jobId"]
        try:
            self._set_stage(job, "VALIDATING", 15, "开始二次校验离线包与环境兼容性...")
            report = self.inspect_bundle(job["bundleId"])
            manifest = report["manifest"]
            job["bundleType"] = manifest.get("bundleType")
            job["targetVersion"] = manifest.get("targetVersion")
            job["baseVersion"] = manifest.get("baseVersion")
            job["components"] = manifest.get("components") or []
            job["rollbackSupported"] = bool(manifest.get("rollbackSupported", True))

            if not report["compatible"]:
                raise ValueError("；".join(report["errors"]))

            affected_components = list(job["components"])
            if job["bundleType"] == "image":
                self._run_image_apply_job(job, report, backup_dir)
                return

            self._set_stage(job, "BACKING_UP", 30, f"创建快照目录并备份当前运行状态 → {backup_dir}")
            backup_dir.mkdir(parents=True, exist_ok=True)
            hf_snap = backup_dir / "hotfix-snapshot"
            hf_snap.mkdir(parents=True, exist_ok=True)
            for comp in affected_components:
                src_active = self.cfg.hotfix_root / comp / "active"
                if src_active.exists():
                    shutil.copytree(src_active, hf_snap / comp / "active", dirs_exist_ok=True)
            if "console" in affected_components:
                if self.adapter.backup_console_sqlite(backup_dir / "data.sqlite"):
                    self._append_log(job, "已生成 SQLite 数据库快照 data.sqlite")
                else:
                    self._append_log(job, "未导出 data.sqlite（可能首次未创建或无可拷贝文件）")
            (backup_dir / "meta.json").write_text(
                json.dumps(
                    {
                        "jobId": job["jobId"],
                        "action": "apply",
                        "targetVersion": job["targetVersion"],
                        "baseVersion": job["baseVersion"],
                        "components": affected_components,
                        "rollbackSupported": job["rollbackSupported"],
                        "createdAt": utc_now_iso(),
                    },
                    ensure_ascii=False,
                    indent=2,
                ),
                encoding="utf-8",
            )

            self._set_stage(job, "APPLYING", 50, "解压并原子切换持久化热补丁...")
            bundle_path = self._bundle_path(job["bundleId"])
            with tempfile.TemporaryDirectory(dir=str(self.cfg.work_root / "uploads")) as tmp:
                staging = Path(tmp)
                raw_manifest = self._extract_bundle_to_temp(bundle_path, staging)
                staging_dirs: Dict[str, Path] = {}
                for comp in affected_components:
                    staging_comp_dir = self.cfg.hotfix_root / comp / f"staging-{job['jobId']}"
                    self._prepare_component_hotfix_staging(
                        comp,
                        staging,
                        staging_comp_dir,
                        raw_manifest,
                        report["artifacts"],
                    )
                    staging_dirs[comp] = staging_comp_dir

                rotated_components: List[str] = []
                try:
                    for comp in affected_components:
                        self._rotate_hotfix_to_active(comp, staging_dirs[comp])
                        rotated_components.append(comp)
                        self._append_log(job, f"组件 {comp} 热补丁已切换至 active/")
                except Exception as rot_exc:
                    if rotated_components:
                        affected_components = rotated_components
                        raise _NeedRollbackError(f"切换热补丁目录失败: {rot_exc}") from rot_exc
                    raise

            self._set_stage(job, "RESTARTING", 70, f"按顺序重启目标容器: {', '.join(affected_components)}")
            try:
                if "csmctl" in affected_components:
                    self.adapter.restart_service(self.cfg.csmctl_service)
                    self._append_log(job, f"已执行重启 {self.cfg.csmctl_service}")
                if "console" in affected_components:
                    self.adapter.restart_service(self.cfg.console_service)
                    self._append_log(job, f"已执行重启 {self.cfg.console_service}")
            except Exception as restart_exc:
                raise _NeedRollbackError(f"重启容器失败: {restart_exc}") from restart_exc

            self._set_stage(job, "VERIFYING", 85, "等待服务恢复并校验新版本与依赖可达...")
            if "csmctl" in affected_components:
                ok_csm, msg_csm = self._verify_csmctl(str(job["targetVersion"]))
                self._append_log(job, msg_csm)
                if not ok_csm:
                    raise _NeedRollbackError(msg_csm)
            if "console" in affected_components:
                ok_con, msg_con = self._verify_console(
                    str(job["targetVersion"]),
                    expect_csmctl_reachable=("csmctl" in affected_components),
                )
                self._append_log(job, msg_con)
                if not ok_con:
                    raise _NeedRollbackError(msg_con)

            job["finishedAt"] = utc_now_iso()
            self._set_stage(job, "SUCCEEDED", 100, f"升级成功！当前生效版本: {job['targetVersion']}")
        except _NeedRollbackError as rb_err:
            self._append_log(job, f"验收/重启异常，触发自动回滚：{rb_err}")
            self._perform_rollback_steps(job, affected_components, str(rb_err))
        except Exception as exc:
            job["error"] = str(exc)
            job["finishedAt"] = utc_now_iso()
            self._set_stage(job, "FAILED", 100, f"升级失败：{exc}")
        finally:
            self._record_history(job)
            # 失败/回滚任务的上传包无复用价值（重试须重新上传预检），不清理会持续占用数百 MB 磁盘
            try:
                if self.delete_bundle(job["bundleId"], force=True):
                    self._append_log(job, f"已清理本次上传的离线包 {job['bundleId']}")
            except Exception as del_exc:
                self._append_log(job, f"清理上传离线包异常（不影响本次结果）：{del_exc}")
            try:
                removed_backups, removed_images = self._prune_old_backups()
                if removed_backups or removed_images:
                    self._append_log(
                        job,
                        f"备份保留策略（最近 {self.cfg.backup_retention} 次成功升级）："
                        f"清理旧备份 {removed_backups or '无'}，移除无引用镜像 {removed_images or '无'}",
                    )
            except Exception as prune_exc:
                self._append_log(job, f"备份保留清理异常（不影响本次结果）：{prune_exc}")
            with self._lock:
                self._active_job_id = None

    def _run_image_apply_job(self, job: Dict[str, Any], report: Dict[str, Any], backup_dir: Path) -> None:
        affected_components: List[str] = list(job["components"])
        target_images: Dict[str, str] = {
            str(art["component"]): str(art["repoTag"])
            for art in (report.get("artifacts") or [])
            if art.get("component") and art.get("repoTag")
        }
        runtime_comp = report.get("runtimeComponents") or {}
        previous_images: Dict[str, str] = {
            comp: str((runtime_comp.get(comp) or {}).get("image"))
            for comp in affected_components
            if (runtime_comp.get(comp) or {}).get("image")
        }
        previous_versions: Dict[str, str] = {
            comp: str((runtime_comp.get(comp) or {}).get("imageVersion") or "")
            for comp in affected_components
            if (runtime_comp.get(comp) or {}).get("imageVersion")
        }

        console_stopped_for_backup = False
        switched_env = False
        try:
            self._set_stage(job, "BACKING_UP", 30, f"创建整镜像升级备份快照（.env、编排与热补丁；SQLite 在镜像导入后冷备）→ {backup_dir}")
            backup_dir.mkdir(parents=True, exist_ok=True)
            hf_snap = backup_dir / "hotfix-snapshot"
            hf_snap.mkdir(parents=True, exist_ok=True)
            for comp in affected_components:
                for slot in ("active", "previous"):
                    src_slot = self.cfg.hotfix_root / comp / slot
                    if src_slot.exists():
                        shutil.copytree(src_slot, hf_snap / comp / slot, dirs_exist_ok=True)

            if self.cfg.env_file.exists():
                shutil.copy2(self.cfg.env_file, backup_dir / "env.bak")
            else:
                synth_lines: List[str] = [f"COMPOSE_PROJECT_NAME={self.cfg.compose_project_name}"]
                if previous_images.get("console"):
                    synth_lines.append(f"SDNC_CONSOLE_IMAGE={previous_images['console']}")
                if previous_images.get("csmctl"):
                    synth_lines.append(f"SDNC_CSMCTL_IMAGE={previous_images['csmctl']}")
                (backup_dir / "env.bak").write_text("\n".join(synth_lines) + "\n", encoding="utf-8")
            if self.cfg.compose_file.exists():
                shutil.copy2(self.cfg.compose_file, backup_dir / "docker-compose.yml.bak")

            # 先导入镜像：docker load 期间控制台保持服务。停机只覆盖随后的冷备和容器切换。
            self._set_stage(job, "APPLYING", 50, "控制台保持运行，先导入整镜像...")
            bundle_path = self._bundle_path(job["bundleId"])
            with tempfile.TemporaryDirectory(dir=str(self.cfg.work_root / "uploads")) as tmp:
                staging = Path(tmp)
                self._extract_bundle_to_temp(bundle_path, staging)
                for art in report["artifacts"]:
                    comp = art.get("component")
                    if comp not in affected_components:
                        continue
                    tar_file = ensure_within(staging, staging.joinpath(*_validate_archive_relpath(art["path"])))
                    self._append_log(job, f"开始导入镜像 {art['path']} (tag={art['repoTag']})...")
                    self.adapter.load_image_tar(tar_file)
                    if not self.adapter.image_exists(art["repoTag"]):
                        raise RuntimeError(f"镜像导入完成但未检测到目标 Tag: {art['repoTag']}")
                    self._append_log(job, f"镜像 {art['repoTag']} 导入并校验就绪")

            if "console" in affected_components:
                console_stopped_for_backup = True
                self._append_log(job, "镜像已导入，开始停止 sdnc-console 做 SQLite 冷备")
                if self.adapter.backup_console_sqlite_cold(backup_dir / "data.sqlite"):
                    self._append_log(job, "已停止 sdnc-console 并完成 SQLite 一致性冷备 data.sqlite")
                else:
                    self._append_log(job, "未导出 data.sqlite（可能首次未初始化数据卷）")

            (backup_dir / "meta.json").write_text(
                json.dumps(
                    {
                        "jobId": job["jobId"],
                        "action": "apply",
                        "bundleType": "image",
                        "targetVersion": job["targetVersion"],
                        "baseVersion": job["baseVersion"],
                        "components": affected_components,
                        "rollbackSupported": job["rollbackSupported"],
                        "previousImages": previous_images,
                        "previousVersions": previous_versions,
                        "targetImages": target_images,
                        "createdAt": utc_now_iso(),
                    },
                    ensure_ascii=False,
                    indent=2,
                ),
                encoding="utf-8",
            )

            self._set_stage(job, "APPLYING", 60, "镜像已就位，切换编排版本...")
            env_updates: Dict[str, str] = {}
            if "console" in target_images:
                env_updates["SDNC_CONSOLE_IMAGE"] = target_images["console"]
            if "csmctl" in target_images:
                env_updates["SDNC_CSMCTL_IMAGE"] = target_images["csmctl"]
            update_env_file_atomic(self.cfg.env_file, env_updates)
            switched_env = True
            self._append_log(job, f"已原子更新 {self.cfg.env_file.name}: {env_updates}")

            for comp in affected_components:
                if self._archive_component_hotfix(comp, job["jobId"]):
                    self._append_log(job, f"已将 {comp} 旧基线热补丁归档至 archive/{job['jobId']}-*")

            restart_order = [c for c in ("csmctl", "console") if c in affected_components]
            self._set_stage(job, "RESTARTING", 70, f"按顺序重建业务容器: {', '.join(restart_order)}")
            try:
                if "csmctl" in affected_components:
                    self.adapter.recreate_service(self.cfg.csmctl_service)
                    self._append_log(job, f"已重建 {self.cfg.csmctl_service}")
                if "console" in affected_components:
                    self.adapter.recreate_service(self.cfg.console_service)
                    self._append_log(job, f"已重建 {self.cfg.console_service}")
            except Exception as rec_exc:
                raise RuntimeError(f"容器重建失败: {rec_exc}") from rec_exc

            self._set_stage(job, "VERIFYING", 85, "等待新镜像容器恢复并校验版本号与依赖连通...")
            if "csmctl" in affected_components:
                ok_csm, msg_csm = self._verify_csmctl_image(str(job["targetVersion"]), target_images.get("csmctl"))
                self._append_log(job, msg_csm)
                if not ok_csm:
                    raise RuntimeError(msg_csm)
            if "console" in affected_components:
                ok_con, msg_con = self._verify_console_image(
                    str(job["targetVersion"]),
                    target_images.get("console"),
                    expect_csmctl_reachable=("csmctl" in affected_components),
                )
                self._append_log(job, msg_con)
                if not ok_con:
                    raise RuntimeError(msg_con)

            job["finishedAt"] = utc_now_iso()
            self._set_stage(job, "SUCCEEDED", 100, f"整镜像升级成功！当前版本: {job['targetVersion']}")
        except Exception as exc:
            if not switched_env:
                if console_stopped_for_backup and "console" in affected_components:
                    try:
                        self.adapter.recreate_service(self.cfg.console_service)
                    except Exception:
                        pass
                raise
            if job.get("rollbackSupported", True):
                self._append_log(job, f"整镜像升级异常，触发自动回滚：{exc}")
                self._perform_image_rollback_steps(job, backup_dir, affected_components, str(exc), manual=False)
            else:
                manual_msg = (
                    f"{exc}；本次升级标记为不可自动回滚（rollbackSupported=false），已保留现场。"
                    f"请登录宿主机查看备份目录 {backup_dir}（含 data.sqlite 与 env.bak）执行人工应急恢复。"
                )
                job["error"] = manual_msg
                job["finishedAt"] = utc_now_iso()
                self._set_stage(job, "FAILED", 100, manual_msg)

    def _run_manual_rollback_job(
        self,
        job: Dict[str, Any],
        rb_mode: str = "hotfix",
        rb_target_job: Optional[str] = None,
    ) -> None:
        try:
            if rb_mode == "image" and rb_target_job:
                bdir = self.cfg.backup_root / rb_target_job
                meta_p = bdir / "meta.json"
                if not meta_p.exists():
                    raise FileNotFoundError(f"找不到整镜像备份元数据: {meta_p}")
                meta = json.loads(meta_p.read_text(encoding="utf-8"))
                components = list(meta.get("components") or [])
                job["components"] = components
                prev_versions = meta.get("previousVersions") if isinstance(meta.get("previousVersions"), dict) else {}
                prev_ver = next((str(v) for v in prev_versions.values() if v), None)
                job["targetVersion"] = prev_ver or meta.get("baseVersion") or "previous-image"
                job["baseVersion"] = meta.get("targetVersion")
                self._perform_image_rollback_steps(job, bdir, components, reason=None, manual=True)
                return

            affected: List[str] = [c for c in ("csmctl", "console") if c in (job.get("components") or [])]
            if not affected:
                for comp in ("csmctl", "console"):
                    comp_root = self.cfg.hotfix_root / comp
                    if (comp_root / "previous" / "patch-meta.json").exists() or (comp_root / "active" / "patch-meta.json").exists():
                        affected.append(comp)
            job["components"] = affected

            from_versions: Dict[str, Optional[str]] = {}
            to_versions: Dict[str, Optional[str]] = {}
            for comp in affected:
                image_ver: Optional[str] = None
                if not (
                    self._hotfix_slot_version(comp, "active") and self._hotfix_slot_version(comp, "previous")
                ):
                    try:
                        image_ver = self.adapter.get_component_runtime_info(comp).get("imageVersion")
                    except Exception:
                        image_ver = None
                from_versions[comp] = self._hotfix_slot_version(comp, "active") or image_ver
                to_versions[comp] = self._hotfix_slot_version(comp, "previous") or image_ver
            job["baseVersion"] = self._summarize_versions(from_versions)
            job["targetVersion"] = self._summarize_versions(to_versions)
            job["restoredVersions"] = to_versions
            scope = f"（目标任务 {job['targetJobId']}）" if job.get("targetJobId") else ""
            self._append_log(
                job,
                f"回滚范围{scope}: {', '.join(affected) or '无'}；"
                f"恢复目标: {job['targetVersion'] or 'unknown'}",
            )
            self._perform_rollback_steps(job, affected, reason=None, manual=True)
        except Exception as exc:
            job["error"] = f"回滚失败: {exc}"
            job["finishedAt"] = utc_now_iso()
            self._set_stage(job, "ROLLBACK_FAILED", 100, f"回滚失败：{exc}")
        finally:
            self._record_history(job)
            with self._lock:
                self._active_job_id = None

    def _perform_image_rollback_steps(
        self,
        job: Dict[str, Any],
        backup_dir: Path,
        components: List[str],
        reason: Optional[str],
        manual: bool = False,
    ) -> None:
        self._set_stage(job, "ROLLING_BACK", 90, f"开始回滚整镜像、热补丁快照与 SQLite 数据库（备份源：{backup_dir.name}）...")
        try:
            env_bak = backup_dir / "env.bak"
            if env_bak.exists():
                self.cfg.env_file.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(env_bak, self.cfg.env_file)
                self._append_log(job, f"已恢复 {self.cfg.env_file.name}")

            self._restore_hotfix_snapshot_from_backup(backup_dir, components)
            self._append_log(job, "已恢复升级前 hotfix 快照")

            sqlite_bak = backup_dir / "data.sqlite"
            if "console" in components and sqlite_bak.exists():
                if self.adapter.restore_console_sqlite_cold(sqlite_bak):
                    self._append_log(job, "已停机恢复升级前 SQLite 数据库快照 data.sqlite")
                else:
                    raise RuntimeError("恢复升级前 data.sqlite 失败")

            if "csmctl" in components:
                self.adapter.recreate_service(self.cfg.csmctl_service)
            if "console" in components:
                self.adapter.recreate_service(self.cfg.console_service)

            if "console" in components:
                deadline = time.time() + self.cfg.console_verify_timeout_sec
                recovered = False
                while time.time() < deadline:
                    ok, _ = self.adapter.probe_console_health()
                    if ok:
                        recovered = True
                        break
                    time.sleep(self.cfg.verify_poll_interval_sec)
                if not recovered:
                    raise RuntimeError("回滚重建后 sdnc-console 健康探测仍未通过")
            if "csmctl" in components:
                recovered_csm, _ = self._wait_csmctl_stable(lambda d: True)
                if not recovered_csm:
                    raise RuntimeError("回滚重建后 sdnc-csmctl 运行态仍异常")

            job["error"] = reason
            job["finishedAt"] = utc_now_iso()
            final_msg = "手工整镜像回滚完成且服务与数据库已恢复" if manual else f"已自动回滚至原镜像并恢复数据库（原失败原因：{reason}）"
            self._set_stage(job, "ROLLED_BACK", 100, final_msg)
        except Exception as rb_exc:
            job["error"] = f"{reason + '；' if reason else ''}整镜像回滚失败: {rb_exc}"
            job["finishedAt"] = utc_now_iso()
            self._set_stage(job, "ROLLBACK_FAILED", 100, f"整镜像回滚失败，请管理员介入检查 {backup_dir}：{rb_exc}")

    def _perform_rollback_steps(
        self,
        job: Dict[str, Any],
        components: List[str],
        reason: Optional[str],
        manual: bool = False,
    ) -> None:
        self._set_stage(job, "ROLLING_BACK", 90, "开始回滚到上一可运行热补丁或镜像基线...")
        try:
            for comp in components:
                msg = self._restore_hotfix_previous(comp)
                self._append_log(job, f"{comp}: {msg}")

            if "csmctl" in components:
                self.adapter.restart_service(self.cfg.csmctl_service)
            if "console" in components:
                self.adapter.restart_service(self.cfg.console_service)

            # 校验回滚后基础服务恢复健康
            if "console" in components:
                deadline = time.time() + self.cfg.console_verify_timeout_sec
                recovered = False
                while time.time() < deadline:
                    ok, _ = self.adapter.probe_console_health()
                    if ok:
                        recovered = True
                        break
                    time.sleep(self.cfg.verify_poll_interval_sec)
                if not recovered:
                    raise RuntimeError("自动回滚重启后 sdnc-console 健康探测仍未通过")
            if "csmctl" in components:
                recovered_csm, _ = self._wait_csmctl_stable(lambda d: True)
                if not recovered_csm:
                    raise RuntimeError("回滚重启后 sdnc-csmctl 运行态仍异常")

            job["error"] = reason
            job["finishedAt"] = utc_now_iso()
            final_msg = "手工回滚完成且服务健康" if manual else f"已自动回滚并恢复服务可用（原失败原因：{reason}）"
            self._set_stage(job, "ROLLED_BACK", 100, final_msg)
        except Exception as rb_exc:
            job["error"] = f"{reason + '；' if reason else ''}回滚失败: {rb_exc}"
            job["finishedAt"] = utc_now_iso()
            self._set_stage(job, "ROLLBACK_FAILED", 100, f"回滚失败，请管理员介入检查：{rb_exc}")


class _NeedRollbackError(RuntimeError):
    pass


_UnixStreamBase = getattr(socketserver, "UnixStreamServer", socketserver.TCPServer)


class UnixHttpServer(socketserver.ThreadingMixIn, _UnixStreamBase):
    daemon_threads = True


def make_request_handler(engine: UpgradeEngine) -> type:
    class Handler(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format: str, *args: Any) -> None:
            return

        def _send_json(self, status: int, payload: Any) -> None:
            raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def _check_auth(self) -> bool:
            expected = engine.cfg.token
            if not expected:
                return True
            got = self.headers.get("X-Updater-Token", "")
            return hmac.compare_digest(got, expected)

        def _read_json_body(self) -> Dict[str, Any]:
            length = int(self.headers.get("Content-Length") or "0")
            if length <= 0:
                return {}
            if length > 1024 * 1024:
                raise ValueError("请求体过大")
            raw = self.rfile.read(length).decode("utf-8")
            data = json.loads(raw)
            return data if isinstance(data, dict) else {}

        def _handle(self, method: str) -> None:
            if not self._check_auth():
                self._send_json(401, {"message": "未授权：Updater Token 无效"})
                return
            parsed = urllib.parse.urlparse(self.path)
            path = posixpath.normpath(parsed.path)
            qs = urllib.parse.parse_qs(parsed.query)

            try:
                if method == "GET" and path == "/v1/status":
                    self._send_json(200, engine.get_status())
                    return

                if method == "POST" and path == "/v1/inspect":
                    body = self._read_json_body()
                    bundle_id = str(body.get("bundleId") or "").strip()
                    try:
                        report = engine.inspect_bundle(bundle_id)
                    except FileNotFoundError:
                        raise
                    except Exception:
                        # 结构性损坏（路径穿越、缺 manifest 等）不会返回 bundleId 给前端，须就地清理避免孤儿包
                        try:
                            engine.delete_bundle(bundle_id)
                        except Exception:
                            pass
                        raise
                    self._send_json(200, report)
                    return

                if method == "DELETE" and path.startswith("/v1/bundles/"):
                    bundle_id = path[len("/v1/bundles/") :]
                    deleted = engine.delete_bundle(bundle_id)
                    self._send_json(200, {"deleted": deleted})
                    return

                if method == "POST" and path == "/v1/jobs":
                    body = self._read_json_body()
                    bundle_id = str(body.get("bundleId") or "").strip()
                    operator = str(body.get("operator") or "admin").strip()
                    job_id = body.get("jobId")
                    job = engine.start_apply_job(bundle_id, operator=operator, job_id=str(job_id) if job_id else None)
                    self._send_json(202, job)
                    return

                if method == "GET" and path.startswith("/v1/jobs/"):
                    job_id = path[len("/v1/jobs/") :]
                    job = engine.get_job(job_id)
                    if not job:
                        self._send_json(404, {"message": f"任务不存在: {job_id}"})
                        return
                    self._send_json(200, job)
                    return

                if method == "POST" and path == "/v1/rollback":
                    body = self._read_json_body()
                    operator = str(body.get("operator") or "admin").strip()
                    job_id = body.get("jobId")
                    job = engine.start_rollback_job(operator=operator, job_id=str(job_id) if job_id else None)
                    self._send_json(202, job)
                    return

                if method == "GET" and path == "/v1/history":
                    page = max(1, int((qs.get("page") or ["1"])[0]))
                    page_size = min(100, max(1, int((qs.get("pageSize") or ["20"])[0])))
                    self._send_json(200, engine.get_history(page=page, page_size=page_size))
                    return

                self._send_json(404, {"message": f"未知接口: {method} {path}"})
            except FileNotFoundError as exc:
                self._send_json(404, {"message": str(exc)})
            except ValueError as exc:
                self._send_json(400, {"message": str(exc)})
            except RuntimeError as exc:
                msg = str(exc)
                status = 409 if msg.startswith("BUSY:") else 500
                self._send_json(status, {"message": msg})
            except Exception as exc:
                self._send_json(500, {"message": str(exc)})

        def do_GET(self) -> None:
            self._handle("GET")

        def do_POST(self) -> None:
            self._handle("POST")

        def do_DELETE(self) -> None:
            self._handle("DELETE")

    return Handler


def serve_forever(cfg: UpdaterConfig) -> int:
    if sys.version_info < (3, 8):
        print("sdnc-updater requires Python >= 3.8", file=sys.stderr)
        return 1
    engine = UpgradeEngine(cfg)
    sock_path = cfg.sock_path
    sock_path.parent.mkdir(parents=True, exist_ok=True)
    if sock_path.exists():
        sock_path.unlink()

    server = UnixHttpServer(str(sock_path), make_request_handler(engine))
    os.chmod(sock_path, cfg.sock_mode)
    print(f"[sdnc-updater] listening on {sock_path} (project={cfg.compose_project_name})", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(serve_forever(UpdaterConfig.from_env()))
