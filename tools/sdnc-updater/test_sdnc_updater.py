import hashlib
import importlib.util
import io
import json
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


class FakeAdapter(sdnc_updater.RuntimeAdapter):
    def __init__(self, cfg, fail_health: bool = False):
        super().__init__(cfg)
        self.fail_health = fail_health
        self.restarted = []
        self.current_console_version = "1.0.3"
        self.current_csmctl_version = "1.0.3"
        self.console_dep = "dep-console-hash"
        self.csmctl_dep = "dep-csmctl-hash"

    def get_component_runtime_info(self, component: str):
        active_meta = self.cfg.hotfix_root / component / "active" / "patch-meta.json"
        hf = json.loads(active_meta.read_text(encoding="utf-8")) if active_meta.exists() else None
        return {
            "component": component,
            "service": f"sdnc-{component}",
            "containerId": f"cid-{component}",
            "containerStatus": "running",
            "image": f"sdnc/{component}:1.0.3",
            "imageVersion": self.current_console_version if component == "console" else self.current_csmctl_version,
            "imageBuildId": "build-1",
            "depLockSha256": self.console_dep if component == "console" else self.csmctl_dep,
            "activeHotfix": hf,
        }

    def backup_console_sqlite(self, dest_file: Path) -> bool:
        dest_file.parent.mkdir(parents=True, exist_ok=True)
        dest_file.write_bytes(b"SQLite format 3\x00mock")
        return True

    def restart_service(self, service: str) -> None:
        self.restarted.append(service)

    def probe_csmctl_runtime(self):
        if self.fail_health:
            return False, {"error": "csmctl crashed"}
        active_meta = self.cfg.hotfix_root / "csmctl" / "active" / "patch-meta.json"
        ver = json.loads(active_meta.read_text(encoding="utf-8")).get("targetVersion") if active_meta.exists() else None
        return True, {"runtimeMeta": {"activeHotfixVersion": ver}}

    def probe_console_health(self):
        if self.fail_health:
            return False, {"error": "console crashed"}
        active_meta = self.cfg.hotfix_root / "console" / "active" / "patch-meta.json"
        ver = json.loads(active_meta.read_text(encoding="utf-8")).get("targetVersion") if active_meta.exists() else None
        return True, {
            "status": "OK",
            "dependencies": {"csmctl": {"reachable": True}},
            "upgrade": {"activeHotfixVersion": ver},
        }


class TestSdncUpdater(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.cfg = sdnc_updater.UpdaterConfig(
            hotfix_root=root / "hotfix",
            backup_root=root / "backups",
            work_root=root / "work",
            sock_path=root / "updater.sock",
            token="test-secret-token",
            csmctl_verify_timeout_sec=1.0,
            console_verify_timeout_sec=1.0,
            verify_poll_interval_sec=0.05,
            console_stable_gap_sec=0.05,
        )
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
        c_meta = json.loads((self.cfg.hotfix_root / "console" / "active" / "patch-meta.json").read_text("utf-8"))
        self.assertEqual(c_meta["targetVersion"], "1.0.3-hf.1")


if __name__ == "__main__":
    unittest.main()
