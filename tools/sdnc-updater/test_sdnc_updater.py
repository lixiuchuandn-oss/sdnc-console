import hashlib
import importlib.util
import io
import json
import shutil
import sys
import tarfile
import tempfile
import time
import unittest
import zipfile
from pathlib import Path

MODULE_PATH = Path(__file__).resolve().parent / "sdnc-updater.py"
SPEC = importlib.util.spec_from_file_location("sdnc_updater", MODULE_PATH)
assert SPEC and SPEC.loader
sdnc_updater = importlib.util.module_from_spec(SPEC)
sys.modules["sdnc_updater"] = sdnc_updater
SPEC.loader.exec_module(sdnc_updater)


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def build_tar_gz_bytes(files: dict) -> bytes:
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tf:
        for rel, content in files.items():
            raw = content.encode("utf-8") if isinstance(content, str) else content
            ti = tarfile.TarInfo(name=rel)
            ti.size = len(raw)
            tf.addfile(ti, io.BytesIO(raw))
    return buf.getvalue()


def create_hotfix_zip(
    out_zip: Path,
    *,
    base_version: str = "1.0.3",
    target_version: str = "1.0.3-hf.1",
    console_dep_hash: str = "dep-console-hash",
    csmctl_dep_hash: str = "dep-csmctl-hash",
    components: list = None,
    corrupt_sha: bool = False,
) -> Path:
    if components is None:
        components = ["console", "csmctl"]
    artifacts = []
    entries = {}

    if "console" in components:
        console_tgz = build_tar_gz_bytes(
            {
                "dist/src/index.js": "// patched server",
                "public/index.html": "<html>patched</html>",
                "public/.tower-build-stamp.json": json.dumps({"version": target_version}),
            }
        )
        entries["console/console.tar.gz"] = console_tgz
        artifacts.append(
            {
                "component": "console",
                "kind": "console-bundle-tar",
                "path": "console/console.tar.gz",
                "sizeBytes": len(console_tgz),
                "sha256": "deadbeef" if corrupt_sha else sha256_bytes(console_tgz),
            }
        )

    if "csmctl" in components:
        jar_bytes = b"PK\x03\x04fake-app-jar"
        res_tgz = build_tar_gz_bytes({"Srv6ConfigSchema.json": "{\"patched\":true}"})
        entries["csmctl/app.jar"] = jar_bytes
        entries["csmctl/resources.tar.gz"] = res_tgz
        artifacts.append(
            {
                "component": "csmctl",
                "kind": "csmctl-app-jar",
                "path": "csmctl/app.jar",
                "sizeBytes": len(jar_bytes),
                "sha256": sha256_bytes(jar_bytes),
            }
        )
        artifacts.append(
            {
                "component": "csmctl",
                "kind": "csmctl-resources-tar",
                "path": "csmctl/resources.tar.gz",
                "sizeBytes": len(res_tgz),
                "sha256": sha256_bytes(res_tgz),
            }
        )

    manifest = {
        "schemaVersion": 2,
        "product": "sdnc",
        "bundleType": "hotfix",
        "targetVersion": target_version,
        "baseVersion": base_version,
        "baseImageBuildId": "build-1",
        "minFromVersion": base_version,
        "components": components,
        "rollbackSupported": True,
        "builtAt": "2026-12-10T08:00:00Z",
        "gitCommit": "abc1234",
        "releaseNotes": "test patch",
        "dependencyLockHash": {
            "console": console_dep_hash,
            "csmctl": csmctl_dep_hash,
        },
        "artifacts": artifacts,
        "signature": None,
    }
    with zipfile.ZipFile(out_zip, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("manifest.json", json.dumps(manifest))
        for k, v in entries.items():
            zf.writestr(k, v)
    return out_zip


def create_image_upgrade_bundle(
    out_path: Path,
    *,
    target_version: str = "1.1.0",
    min_from_version: str = "1.0.3",
    components: list = None,
    rollback_supported: bool = True,
    as_targz: bool = True,
) -> Path:
    if components is None:
        components = ["console", "csmctl"]
    artifacts = []
    files = {}
    for comp in components:
        repo_tag = f"sdnc/{comp}:{target_version}"
        kind = "console-image-tar" if comp == "console" else "csmctl-image-tar"
        rel = f"images/sdnc-{comp}-{target_version}.tar"
        raw = json.dumps({"repoTag": repo_tag, "version": target_version}).encode("utf-8")
        files[rel] = raw
        artifacts.append(
            {
                "component": comp,
                "kind": kind,
                "repoTag": repo_tag,
                "path": rel,
                "sizeBytes": len(raw),
                "sha256": sha256_bytes(raw),
            }
        )

    manifest = {
        "schemaVersion": 2,
        "product": "sdnc",
        "bundleType": "image",
        "targetVersion": target_version,
        "baseVersion": min_from_version,
        "minFromVersion": min_from_version,
        "baseImageBuildId": "build-img-1",
        "components": components,
        "rollbackSupported": rollback_supported,
        "builtAt": "2026-12-10T09:00:00Z",
        "gitCommit": "def5678",
        "releaseNotes": f"image upgrade {target_version}",
        "dependencyLockHash": {},
        "artifacts": artifacts,
        "signature": None,
    }

    if as_targz:
        with tarfile.open(out_path, "w:gz") as tf:
            m_bytes = json.dumps(manifest).encode("utf-8")
            ti = tarfile.TarInfo(name="manifest.json")
            ti.size = len(m_bytes)
            tf.addfile(ti, io.BytesIO(m_bytes))
            for k, v in files.items():
                ti2 = tarfile.TarInfo(name=k)
                ti2.size = len(v)
                tf.addfile(ti2, io.BytesIO(v))
    else:
        with zipfile.ZipFile(out_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
            zf.writestr("manifest.json", json.dumps(manifest))
            for k, v in files.items():
                zf.writestr(k, v)
    return out_path


class FakeAdapter(sdnc_updater.RuntimeAdapter):
    def __init__(self, cfg, fail_health: bool = False):
        super().__init__(cfg)
        self.fail_health = fail_health
        self.restarted = []
        self.recreated = []
        self.loaded_tars = []
        self.loaded_before_cold_backup = None
        self.removed_images = []
        self.available_images = {"sdnc/console:1.0.3", "sdnc/csmctl:1.0.3"}
        self.current_console_version = "1.0.3"
        self.current_csmctl_version = "1.0.3"
        self.current_console_image = "sdnc/console:1.0.3"
        self.current_csmctl_image = "sdnc/csmctl:1.0.3"
        self.console_db_bytes = b"SQLite format 3\x00v1.0.3-data"
        self.console_dep = "dep-console-hash"
        self.csmctl_dep = "dep-csmctl-hash"

    def _sync_images_from_env(self):
        if not self.cfg.env_file.exists():
            return
        for ln in self.cfg.env_file.read_text(encoding="utf-8").splitlines():
            if ln.startswith("SDNC_CONSOLE_IMAGE="):
                img = ln.split("=", 1)[1].strip()
                self.current_console_image = img
                if ":" in img:
                    self.current_console_version = img.rsplit(":", 1)[1]
            elif ln.startswith("SDNC_CSMCTL_IMAGE="):
                img = ln.split("=", 1)[1].strip()
                self.current_csmctl_image = img
                if ":" in img:
                    self.current_csmctl_version = img.rsplit(":", 1)[1]

    def get_component_runtime_info(self, component: str):
        active_meta = self.cfg.hotfix_root / component / "active" / "patch-meta.json"
        hf = json.loads(active_meta.read_text(encoding="utf-8")) if active_meta.exists() else None
        img = self.current_console_image if component == "console" else self.current_csmctl_image
        ver = self.current_console_version if component == "console" else self.current_csmctl_version
        return {
            "component": component,
            "service": f"sdnc-{component}",
            "containerId": f"cid-{component}",
            "containerStatus": "running",
            "image": img,
            "imageVersion": ver,
            "imageBuildId": "build-1",
            "depLockSha256": self.console_dep if component == "console" else self.csmctl_dep,
            "activeHotfix": hf,
        }

    def backup_console_sqlite(self, dest_file: Path) -> bool:
        dest_file.parent.mkdir(parents=True, exist_ok=True)
        dest_file.write_bytes(self.console_db_bytes)
        return True

    def backup_console_sqlite_cold(self, dest_file: Path) -> bool:
        self.loaded_before_cold_backup = list(self.loaded_tars)
        dest_file.parent.mkdir(parents=True, exist_ok=True)
        dest_file.write_bytes(self.console_db_bytes)
        return True

    def restore_console_sqlite_cold(self, src_file: Path) -> bool:
        if not src_file.exists():
            return False
        self.console_db_bytes = src_file.read_bytes()
        return True

    def load_image_tar(self, tar_path: Path) -> str:
        self.loaded_tars.append(tar_path.name)
        meta = json.loads(tar_path.read_text(encoding="utf-8"))
        self.available_images.add(meta["repoTag"])
        return f"Loaded image: {meta['repoTag']}"

    def image_exists(self, repo_tag: str) -> bool:
        return repo_tag in self.available_images

    def remove_image(self, repo_tag: str) -> bool:
        self.removed_images.append(repo_tag)
        self.available_images.discard(repo_tag)
        return True

    def restart_service(self, service: str) -> None:
        self.restarted.append(service)

    def recreate_service(self, service: str) -> None:
        self.recreated.append(service)
        self._sync_images_from_env()

    def probe_csmctl_runtime(self):
        if self.fail_health:
            return False, {"error": "csmctl crashed"}
        active_meta = self.cfg.hotfix_root / "csmctl" / "active" / "patch-meta.json"
        ver = json.loads(active_meta.read_text(encoding="utf-8")).get("targetVersion") if active_meta.exists() else None
        return True, {"runtimeMeta": {"imageVersion": self.current_csmctl_version, "activeHotfixVersion": ver}}

    def probe_console_health(self):
        if self.fail_health:
            return False, {"error": "console crashed"}
        active_meta = self.cfg.hotfix_root / "console" / "active" / "patch-meta.json"
        ver = json.loads(active_meta.read_text(encoding="utf-8")).get("targetVersion") if active_meta.exists() else None
        return True, {
            "status": "OK",
            "dependencies": {"csmctl": {"reachable": True}},
            "upgrade": {"imageVersion": self.current_console_version, "activeHotfixVersion": ver},
        }


class TestSdncUpdater(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.cfg = sdnc_updater.UpdaterConfig(
            env_file=root / "compose" / ".env",
            compose_file=root / "compose" / "docker-compose.yml",
            hotfix_root=root / "hotfix",
            backup_root=root / "backups",
            work_root=root / "work",
            sock_path=root / "updater.sock",
            token="test-secret-token",
            min_image_free_bytes=1024,
            image_disk_buffer_bytes=1024,
            image_disk_multiplier=2,
            csmctl_verify_timeout_sec=1.0,
            console_verify_timeout_sec=1.0,
            verify_poll_interval_sec=0.05,
            console_stable_gap_sec=0.05,
            csmctl_stable_sec=0.15,
        )
        self.cfg.env_file.parent.mkdir(parents=True, exist_ok=True)
        self.cfg.env_file.write_text(
            "COMPOSE_PROJECT_NAME=sdnc-console\nSDNC_CONSOLE_IMAGE=sdnc/console:1.0.3\nSDNC_CSMCTL_IMAGE=sdnc/csmctl:1.0.3\n",
            encoding="utf-8",
        )
        self.cfg.compose_file.write_text("services:\n  sdnc-console:\n    image: ${SDNC_CONSOLE_IMAGE}\n", encoding="utf-8")
        self.adapter = FakeAdapter(self.cfg)
        self.engine = sdnc_updater.UpgradeEngine(self.cfg, adapter=self.adapter)

    def tearDown(self):
        self.tmp.cleanup()

    def _wait_job(self, job_id: str, timeout: float = 5.0):
        deadline = time.time() + timeout
        while time.time() < deadline:
            job = self.engine.get_job(job_id)
            if job and job["state"] in sdnc_updater.TERMINAL_JOB_STATES and self.engine._active_job_id is None:
                return job
            time.sleep(0.05)
        self.fail(f"Job {job_id} did not finish in time")

    def test_reject_unsafe_ids_and_zip_slip(self):
        with self.assertRaises(ValueError):
            sdnc_updater.validate_safe_id("../etc/passwd")
        with self.assertRaises(ValueError):
            sdnc_updater.validate_safe_id("a/b.zip")

        bad_zip = self.cfg.work_root / "bundles" / "zipslip.zip"
        with zipfile.ZipFile(bad_zip, "w") as zf:
            zf.writestr("../evil.txt", "boom")
        with self.assertRaises(ValueError):
            self.engine.inspect_bundle("zipslip.zip")

    def test_inspect_checks_sha_and_dependency_lock(self):
        create_hotfix_zip(self.cfg.work_root / "bundles" / "badsha.zip", corrupt_sha=True)
        rep = self.engine.inspect_bundle("badsha.zip")
        self.assertFalse(rep["compatible"])
        self.assertTrue(any("SHA256" in e for e in rep["errors"]))

        create_hotfix_zip(self.cfg.work_root / "bundles" / "baddep.zip", console_dep_hash="changed-lock")
        rep2 = self.engine.inspect_bundle("baddep.zip")
        self.assertFalse(rep2["compatible"])
        self.assertTrue(any("依赖锁指纹" in e for e in rep2["errors"]))

        create_hotfix_zip(self.cfg.work_root / "bundles" / "badver.zip", base_version="1.0.2")
        rep3 = self.engine.inspect_bundle("badver.zip")
        self.assertFalse(rep3["compatible"])
        self.assertTrue(any("基础版本不兼容" in e for e in rep3["errors"]))

    def test_apply_rotates_hotfix_and_manual_rollback_restores_previous(self):
        create_hotfix_zip(self.cfg.work_root / "bundles" / "hf1.zip", target_version="1.0.3-hf.1")
        rep1 = self.engine.inspect_bundle("hf1.zip")
        self.assertTrue(rep1["compatible"])

        job1 = self.engine.start_apply_job("hf1.zip", operator="alice", job_id="job-1")
        res1 = self._wait_job(job1["jobId"])
        self.assertEqual(res1["state"], "SUCCEEDED")
        self.assertEqual(self.adapter.restarted, ["sdnc-csmctl", "sdnc-console"])
        self.assertFalse((self.cfg.work_root / "bundles" / "hf1.zip").exists())

        c_meta = json.loads((self.cfg.hotfix_root / "console" / "active" / "patch-meta.json").read_text("utf-8"))
        self.assertEqual(c_meta["targetVersion"], "1.0.3-hf.1")
        self.assertEqual(c_meta.get("depLockSha256"), "dep-console-hash")
        csm_meta = json.loads((self.cfg.hotfix_root / "csmctl" / "active" / "patch-meta.json").read_text("utf-8"))
        self.assertEqual(csm_meta.get("depLockSha256"), "dep-csmctl-hash")
        self.assertTrue((self.cfg.backup_root / "job-1" / "data.sqlite").exists())

        # 打第二个补丁 → previous 保留 hf.1，active 切为 hf.2
        create_hotfix_zip(self.cfg.work_root / "bundles" / "hf2.zip", target_version="1.0.3-hf.2")
        res2 = self._wait_job(self.engine.start_apply_job("hf2.zip", operator="alice", job_id="job-2")["jobId"])
        self.assertEqual(res2["state"], "SUCCEEDED")
        p_meta = json.loads((self.cfg.hotfix_root / "console" / "previous" / "patch-meta.json").read_text("utf-8"))
        self.assertEqual(p_meta["targetVersion"], "1.0.3-hf.1")

        # 手工回滚 → active 回到 hf.1
        rb = self._wait_job(self.engine.start_rollback_job(operator="alice", job_id="rb-1")["jobId"])
        self.assertEqual(rb["state"], "ROLLED_BACK")
        c_meta_after = json.loads((self.cfg.hotfix_root / "console" / "active" / "patch-meta.json").read_text("utf-8"))
        self.assertEqual(c_meta_after["targetVersion"], "1.0.3-hf.1")

        hist = self.engine.get_history(page=1, page_size=10)
        self.assertEqual(hist["total"], 3)
        self.assertEqual(hist["items"][0]["jobId"], "rb-1")

    def test_auto_rollback_on_verify_failure(self):
        # 先成功打上 hf.1
        create_hotfix_zip(self.cfg.work_root / "bundles" / "hf1.zip", target_version="1.0.3-hf.1")
        self._wait_job(self.engine.start_apply_job("hf1.zip", operator="alice", job_id="job-ok")["jobId"])

        # 下一个包令新代码无法通过健康校验 → 期望自动回滚到 hf.1 并恢复健康
        class FailOnlyTargetAdapter(FakeAdapter):
            def probe_csmctl_runtime(self):
                active_meta = self.cfg.hotfix_root / "csmctl" / "active" / "patch-meta.json"
                ver = json.loads(active_meta.read_text("utf-8")).get("targetVersion") if active_meta.exists() else None
                if ver == "1.0.3-hf.bad":
                    return False, {"error": "bad patch"}
                return True, {"runtimeMeta": {"activeHotfixVersion": ver}}

        self.engine.adapter = FailOnlyTargetAdapter(self.cfg)
        create_hotfix_zip(self.cfg.work_root / "bundles" / "hfbad.zip", target_version="1.0.3-hf.bad")
        bad_job = self._wait_job(self.engine.start_apply_job("hfbad.zip", operator="alice", job_id="job-bad")["jobId"])
        self.assertEqual(bad_job["state"], "ROLLED_BACK")
        self.assertFalse((self.cfg.work_root / "bundles" / "hfbad.zip").exists())
        self.assertTrue(any("已清理本次上传的离线包 hfbad.zip" in line for line in bad_job["logs"]))
        c_meta = json.loads((self.cfg.hotfix_root / "console" / "active" / "patch-meta.json").read_text("utf-8"))
        self.assertEqual(c_meta["targetVersion"], "1.0.3-hf.1")

    def test_image_preflight_validation_checks_downgrade_min_from_and_disk(self):
        create_image_upgrade_bundle(
            self.cfg.work_root / "bundles" / "img-downgrade.tar.gz",
            target_version="1.0.2",
            min_from_version="1.0.0",
        )
        rep_down = self.engine.inspect_bundle("img-downgrade.tar.gz")
        self.assertFalse(rep_down["compatible"])
        self.assertTrue(any("降级" in e for e in rep_down["errors"]))

        create_image_upgrade_bundle(
            self.cfg.work_root / "bundles" / "img-minfrom.tar.gz",
            target_version="1.1.0",
            min_from_version="1.0.5",
        )
        rep_min = self.engine.inspect_bundle("img-minfrom.tar.gz")
        self.assertFalse(rep_min["compatible"])
        self.assertTrue(any("最低可升级基线" in e for e in rep_min["errors"]))

        create_image_upgrade_bundle(
            self.cfg.work_root / "bundles" / "img-ok.tar.gz",
            target_version="1.1.0",
            min_from_version="1.0.3",
        )
        orig_min = self.engine.cfg.min_image_free_bytes
        self.engine.cfg.min_image_free_bytes = 10**15
        try:
            rep_disk = self.engine.inspect_bundle("img-ok.tar.gz")
            self.assertFalse(rep_disk["compatible"])
            self.assertTrue(any("磁盘空间不足" in e for e in rep_disk["errors"]))
        finally:
            self.engine.cfg.min_image_free_bytes = orig_min

    def test_image_upgrade_archives_hotfix_and_supports_manual_rollback_with_sqlite(self):
        # 先给 console 打一个热补丁
        create_hotfix_zip(self.cfg.work_root / "bundles" / "hf1.zip", target_version="1.0.3-hf.1", components=["console"])
        self._wait_job(self.engine.start_apply_job("hf1.zip", operator="alice", job_id="job-hf1")["jobId"])
        self.assertTrue((self.cfg.hotfix_root / "console" / "active" / "patch-meta.json").exists())

        # 执行 1.1.0 整镜像升级（tar.gz），先预检提示将归档旧热补丁
        create_image_upgrade_bundle(
            self.cfg.work_root / "bundles" / "img-110.tar.gz",
            target_version="1.1.0",
            min_from_version="1.0.3",
        )
        rep = self.engine.inspect_bundle("img-110.tar.gz")
        self.assertTrue(rep["compatible"])
        self.assertTrue(any("归档旧热补丁" in w for w in rep["warnings"]))

        job_img = self._wait_job(self.engine.start_apply_job("img-110.tar.gz", operator="alice", job_id="job-img-1")["jobId"])
        self.assertEqual(job_img["state"], "SUCCEEDED")
        self.assertTrue(self.adapter.loaded_before_cold_backup)
        self.assertEqual(self.adapter.loaded_before_cold_backup, self.adapter.loaded_tars)
        self.assertEqual(self.adapter.current_console_version, "1.1.0")
        self.assertEqual(self.adapter.current_csmctl_version, "1.1.0")
        self.assertEqual(self.adapter.recreated, ["sdnc-csmctl", "sdnc-console"])
        self.assertFalse((self.cfg.hotfix_root / "console" / "active" / "patch-meta.json").exists())
        self.assertTrue((self.cfg.hotfix_root / "console" / "archive" / "job-img-1-active" / "patch-meta.json").exists())

        st = self.engine.get_status()
        self.assertTrue(st["canRollback"])
        self.assertEqual(st["rollbackMode"], "image")
        self.assertEqual(st["rollbackTargetJobId"], "job-img-1")

        img_meta = json.loads((self.cfg.backup_root / "job-img-1" / "meta.json").read_text("utf-8"))
        self.assertEqual((img_meta.get("previousVersions") or {}).get("console"), "1.0.3")

        # 模拟新版本运行期间 SQLite 已被新业务污染，手工回滚需恢复到升级前冷备
        self.adapter.console_db_bytes = b"SQLite format 3\x00dirty-v1.1.0"
        rb = self._wait_job(self.engine.start_rollback_job(operator="alice", job_id="rb-img-1")["jobId"])
        self.assertEqual(rb["state"], "ROLLED_BACK")
        self.assertEqual(rb["targetVersion"], "1.0.3")
        self.assertEqual(self.adapter.current_console_version, "1.0.3")
        self.assertEqual(self.adapter.current_csmctl_version, "1.0.3")
        self.assertEqual(self.adapter.console_db_bytes, b"SQLite format 3\x00v1.0.3-data")
        self.assertTrue((self.cfg.hotfix_root / "console" / "active" / "patch-meta.json").exists())

        # 回滚完成后不应再重复指向已回滚的 job-img-1 作为镜像回滚目标
        st_after = self.engine.get_status()
        self.assertEqual(st_after["rollbackMode"], "hotfix")

    def test_image_auto_rollback_and_non_rollbackable_failure_boundary(self):
        # 1) rollbackSupported=True 且新镜像验收失败 → 自动回滚镜像 + env + data.sqlite
        class FailNewImageAdapter(FakeAdapter):
            def probe_console_health(self):
                if self.current_console_version == "1.2.0":
                    return False, {"error": "v1.2.0 crashed"}
                return super().probe_console_health()

        self.engine.adapter = FailNewImageAdapter(self.cfg)
        self.engine.adapter.console_db_bytes = b"SQLite format 3\x00before-1.2.0"
        create_image_upgrade_bundle(
            self.cfg.work_root / "bundles" / "img-120-bad.zip",
            target_version="1.2.0",
            min_from_version="1.0.3",
            rollback_supported=True,
            as_targz=False,
        )
        # 模拟升级过程中 sqlite 被新镜像改坏，但冷备保存在 backup_dir/data.sqlite
        orig_recreate = self.engine.adapter.recreate_service

        def dirty_on_120(service: str):
            orig_recreate(service)
            if service == "sdnc-console" and self.engine.adapter.current_console_version == "1.2.0":
                self.engine.adapter.console_db_bytes = b"SQLite format 3\x00corrupted-by-1.2.0"

        self.engine.adapter.recreate_service = dirty_on_120
        bad_rb = self._wait_job(self.engine.start_apply_job("img-120-bad.zip", operator="alice", job_id="job-img-bad")["jobId"])
        self.assertEqual(bad_rb["state"], "ROLLED_BACK")
        self.assertFalse((self.cfg.work_root / "bundles" / "img-120-bad.zip").exists())
        self.assertEqual(self.engine.adapter.current_console_version, "1.0.3")
        self.assertEqual(self.engine.adapter.console_db_bytes, b"SQLite format 3\x00before-1.2.0")

        # 2) rollbackSupported=False 且验收失败 → 不自动回滚，保留现场并置为 FAILED
        create_image_upgrade_bundle(
            self.cfg.work_root / "bundles" / "img-120-noorb.tar.gz",
            target_version="1.2.0",
            min_from_version="1.0.3",
            rollback_supported=False,
        )
        no_rb = self._wait_job(
            self.engine.start_apply_job("img-120-noorb.tar.gz", operator="alice", job_id="job-img-norb")["jobId"]
        )
        self.assertEqual(no_rb["state"], "FAILED")
        self.assertIn("不可自动回滚", no_rb["error"])
        self.assertFalse((self.cfg.work_root / "bundles" / "img-120-noorb.tar.gz").exists())
        self.assertEqual(self.engine.adapter.current_console_version, "1.2.0")

    def test_backup_retention_prunes_old_backups_and_unreferenced_images(self):
        # 成功连续执行 4 轮升级，backup_retention=3 时应淘汰最旧备份与无引用旧镜像
        for idx, ver in enumerate(["1.1.0", "1.2.0", "1.3.0", "1.4.0"], start=1):
            bname = f"img-{ver}.tar.gz"
            create_image_upgrade_bundle(
                self.cfg.work_root / "bundles" / bname,
                target_version=ver,
                min_from_version="1.0.3",
            )
            res = self._wait_job(self.engine.start_apply_job(bname, operator="alice", job_id=f"job-keep-{idx}")["jobId"])
            self.assertEqual(res["state"], "SUCCEEDED")

        # 最早的第一轮 job-keep-1 备份目录已被回收，且旧基线 sdnc/console:1.0.3 不再被运行容器和保留备份引用，应被清理
        self.assertFalse((self.cfg.backup_root / "job-keep-1").exists())
        self.assertTrue((self.cfg.backup_root / "job-keep-4").exists())
        self.assertIn("sdnc/console:1.0.3", self.adapter.removed_images)
        self.assertNotIn("sdnc/console:1.4.0", self.adapter.removed_images)

    def test_csmctl_crash_loop_triggers_auto_rollback(self):
        create_hotfix_zip(self.cfg.work_root / "bundles" / "hf1.zip", target_version="1.0.3-hf.1")
        self._wait_job(self.engine.start_apply_job("hf1.zip", operator="alice", job_id="job-ok")["jobId"])

        # entrypoint 已写出 runtime meta，但 JVM 反复崩溃：每次探测 RestartCount 都在增长
        class CrashLoopAdapter(FakeAdapter):
            restarts = 0

            def probe_csmctl_runtime(self):
                active_meta = self.cfg.hotfix_root / "csmctl" / "active" / "patch-meta.json"
                ver = json.loads(active_meta.read_text("utf-8")).get("targetVersion") if active_meta.exists() else None
                if ver == "1.0.3-hf.crash":
                    CrashLoopAdapter.restarts += 1
                    return True, {"restartCount": CrashLoopAdapter.restarts, "runtimeMeta": {"activeHotfixVersion": ver}}
                return True, {"restartCount": 0, "runtimeMeta": {"activeHotfixVersion": ver}}

        self.engine.adapter = CrashLoopAdapter(self.cfg)
        self.engine.cfg.csmctl_verify_timeout_sec = 30
        create_hotfix_zip(
            self.cfg.work_root / "bundles" / "crash.zip", target_version="1.0.3-hf.crash", components=["csmctl"]
        )
        started = time.time()
        res = self._wait_job(
            self.engine.start_apply_job("crash.zip", operator="alice", job_id="job-crash")["jobId"], timeout=8
        )
        self.assertLess(time.time() - started, 5)
        self.assertEqual(res["state"], "ROLLED_BACK")
        self.assertTrue(any("崩溃循环" in line for line in res["logs"]))
        csm_meta = json.loads((self.cfg.hotfix_root / "csmctl" / "active" / "patch-meta.json").read_text("utf-8"))
        self.assertEqual(csm_meta["targetVersion"], "1.0.3-hf.1")

    def test_manual_rollback_only_touches_components_of_last_job(self):
        create_hotfix_zip(self.cfg.work_root / "bundles" / "hf1.zip", target_version="1.0.3-hf.1")
        self._wait_job(self.engine.start_apply_job("hf1.zip", operator="alice", job_id="job-1")["jobId"])
        create_hotfix_zip(
            self.cfg.work_root / "bundles" / "hf2.zip", target_version="1.0.3-hf.2", components=["csmctl"]
        )
        self._wait_job(self.engine.start_apply_job("hf2.zip", operator="alice", job_id="job-2")["jobId"])
        self.adapter.restarted.clear()

        rb = self._wait_job(self.engine.start_rollback_job(operator="alice", job_id="rb-1")["jobId"])
        self.assertEqual(rb["state"], "ROLLED_BACK")
        self.assertEqual(rb["components"], ["csmctl"])
        self.assertEqual(rb["targetJobId"], "job-2")
        self.assertEqual(rb["targetVersion"], "1.0.3-hf.1")
        self.assertEqual(rb["baseVersion"], "1.0.3-hf.2")
        self.assertEqual(self.adapter.restarted, ["sdnc-csmctl"])
        c_meta = json.loads((self.cfg.hotfix_root / "console" / "active" / "patch-meta.json").read_text("utf-8"))
        self.assertEqual(c_meta["targetVersion"], "1.0.3-hf.1")
        csm_meta = json.loads((self.cfg.hotfix_root / "csmctl" / "active" / "patch-meta.json").read_text("utf-8"))
        self.assertEqual(csm_meta["targetVersion"], "1.0.3-hf.1")
        hist = self.engine.get_history(page=1, page_size=1)["items"][0]
        self.assertEqual(hist["targetVersion"], "1.0.3-hf.1")

        # 再次回滚命中 job-1（console + csmctl 均无 previous → 回到镜像基线版本号）
        rb2 = self._wait_job(self.engine.start_rollback_job(operator="alice", job_id="rb-2")["jobId"])
        self.assertEqual(rb2["targetJobId"], "job-1")
        self.assertEqual(sorted(rb2["components"]), ["console", "csmctl"])
        self.assertEqual(rb2["targetVersion"], "1.0.3")

    def test_rollback_blocked_until_irreversible_failure_recovered(self):
        create_hotfix_zip(self.cfg.work_root / "bundles" / "hf1.zip", target_version="1.0.3-hf.1", components=["csmctl"])
        self._wait_job(self.engine.start_apply_job("hf1.zip", operator="alice", job_id="job-hf1")["jobId"])
        create_hotfix_zip(self.cfg.work_root / "bundles" / "hf2.zip", target_version="1.0.3-hf.2", components=["csmctl"])
        self._wait_job(self.engine.start_apply_job("hf2.zip", operator="alice", job_id="job-hf2")["jobId"])
        self.assertEqual(self.engine.get_status()["rollbackMode"], "hotfix")

        class FailNewImageAdapter(FakeAdapter):
            def probe_console_health(self):
                if self.current_console_version == "1.2.0":
                    return False, {"error": "v1.2.0 crashed"}
                return super().probe_console_health()

        self.engine.adapter = FailNewImageAdapter(self.cfg)
        self.engine.cfg.backup_retention = 1
        create_image_upgrade_bundle(
            self.cfg.work_root / "bundles" / "img-120-norb.tar.gz",
            target_version="1.2.0",
            components=["console"],
            rollback_supported=False,
        )
        failed = self._wait_job(
            self.engine.start_apply_job("img-120-norb.tar.gz", operator="alice", job_id="job-norb")["jobId"]
        )
        self.assertEqual(failed["state"], "FAILED")
        self.assertTrue((self.cfg.backup_root / "job-norb" / "env.bak").exists())

        st = self.engine.get_status()
        self.assertFalse(st["canRollback"])
        self.assertEqual(st["rollbackMode"], "none")
        self.assertIn("人工应急恢复", st["rollbackHint"])
        with self.assertRaises(ValueError):
            self.engine.start_rollback_job(operator="alice", job_id="rb-blocked")
        csm_meta = json.loads((self.cfg.hotfix_root / "csmctl" / "active" / "patch-meta.json").read_text("utf-8"))
        self.assertEqual(csm_meta["targetVersion"], "1.0.3-hf.2")

        shutil.copy2(self.cfg.backup_root / "job-norb" / "env.bak", self.cfg.env_file)
        st_recovered = self.engine.get_status()
        self.assertTrue(st_recovered["canRollback"])
        self.assertEqual(st_recovered["rollbackMode"], "hotfix")

    def test_retention_counts_only_successful_upgrades_and_logs_cleanup(self):
        self.engine.cfg.backup_retention = 2
        for idx, ver in enumerate(["1.1.0", "1.2.0"], start=1):
            bname = f"img-{ver}.tar.gz"
            create_image_upgrade_bundle(self.cfg.work_root / "bundles" / bname, target_version=ver)
            self._wait_job(self.engine.start_apply_job(bname, operator="alice", job_id=f"job-ok-{idx}")["jobId"])

        class FailNewImageAdapter(FakeAdapter):
            def probe_console_health(self):
                if self.current_console_version == "1.3.0":
                    return False, {"error": "v1.3.0 crashed"}
                return super().probe_console_health()

        adapter = FailNewImageAdapter(self.cfg)
        adapter._sync_images_from_env()
        adapter.available_images |= self.adapter.available_images
        self.engine.adapter = adapter
        create_image_upgrade_bundle(self.cfg.work_root / "bundles" / "img-1.3.0.tar.gz", target_version="1.3.0")
        bad = self._wait_job(self.engine.start_apply_job("img-1.3.0.tar.gz", operator="alice", job_id="job-bad")["jobId"])
        self.assertEqual(bad["state"], "ROLLED_BACK")
        self.assertTrue((self.cfg.backup_root / "job-ok-1").exists())
        self.assertTrue((self.cfg.backup_root / "job-ok-2").exists())
        self.assertIn("备份保留策略", "\n".join(bad["logs"]))

        rb = self._wait_job(self.engine.start_rollback_job(operator="alice", job_id="rb-ok-2")["jobId"])
        self.assertEqual(rb["state"], "ROLLED_BACK")
        self.assertEqual(rb["targetVersion"], "1.1.0")
        self.assertEqual(rb["baseVersion"], "1.2.0")

    def test_delete_bundle_rejected_while_job_uses_it(self):
        create_hotfix_zip(self.cfg.work_root / "bundles" / "hf1.zip", target_version="1.0.3-hf.1")
        self.engine._active_job_id = "job-busy"
        self.engine._write_job({"jobId": "job-busy", "bundleId": "hf1.zip", "state": "VALIDATING"})
        with self.assertRaises(RuntimeError) as ctx:
            self.engine.delete_bundle("hf1.zip")
        self.assertTrue(str(ctx.exception).startswith("BUSY:"))
        self.assertTrue((self.cfg.work_root / "bundles" / "hf1.zip").exists())
        self.engine._active_job_id = None
        self.assertTrue(self.engine.delete_bundle("hf1.zip"))


if __name__ == "__main__":
    unittest.main()
