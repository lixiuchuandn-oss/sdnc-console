#!/usr/bin/env node
/**
 * 标准化构建 SDNC 双组件持久化热补丁包（console + csmctl）。
 *
 * 用法示例：
 *   node tools/build-sdnc-hotfix-bundle.mjs --components=console,csmctl --base-ref=09fc3ad2 --target-version=1.0.3-hf.20261210
 *   node tools/build-sdnc-hotfix-bundle.mjs --components=console --skip-build --target-version=1.0.3-hf.local
 */
import crypto from 'node:crypto';
import { execFileSync, execSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const BACKEND_ROOT = path.join(REPO_ROOT, 'backend');
const FRONTEND_ROOT = path.join(REPO_ROOT, 'frontend');
const CSMCTL_ROOT = path.join(REPO_ROOT, 'ibr-controller');

const requireFromBackend = createRequire(path.join(BACKEND_ROOT, 'package.json'));
const AdmZip = requireFromBackend('adm-zip');

function parseArgs(argv) {
  const opts = {
    components: ['console', 'csmctl'],
    baseVersion: '',
    targetVersion: '',
    baseImageBuildId: '',
    baseRef: '',
    notes: 'SDNC 热补丁升级包',
    outDir: path.join(REPO_ROOT, 'release'),
    skipBuild: false,
    forceLockMismatch: false,
  };
  for (const raw of argv) {
    if (!raw.startsWith('--')) continue;
    const eq = raw.indexOf('=');
    const key = eq >= 0 ? raw.slice(2, eq) : raw.slice(2);
    const val = eq >= 0 ? raw.slice(eq + 1) : 'true';
    if (key === 'components') {
      opts.components = val
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (key === 'base-version') opts.baseVersion = val.trim();
    else if (key === 'target-version') opts.targetVersion = val.trim();
    else if (key === 'base-build-id') opts.baseImageBuildId = val.trim();
    else if (key === 'base-ref') opts.baseRef = val.trim();
    else if (key === 'notes') opts.notes = val;
    else if (key === 'out-dir') opts.outDir = path.resolve(val);
    else if (key === 'skip-build') opts.skipBuild = val !== 'false';
    else if (key === 'force-lock-mismatch') opts.forceLockMismatch = val !== 'false';
  }
  return opts;
}

function sha256File(filePath) {
  const h = crypto.createHash('sha256');
  h.update(fs.readFileSync(filePath));
  return h.digest('hex');
}

function readLfBytes(filePath) {
  return Buffer.from(fs.readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n'), 'utf8');
}

function computeConsoleDepHash() {
  const h = crypto.createHash('sha256');
  h.update(readLfBytes(path.join(BACKEND_ROOT, 'package-lock.json')));
  h.update(readLfBytes(path.join(FRONTEND_ROOT, 'package-lock.json')));
  return h.digest('hex');
}

function computeCsmctlDepHash() {
  const pomPath = path.join(CSMCTL_ROOT, 'pom.xml');
  if (!fs.existsSync(pomPath)) return '';
  return sha256File(pomPath);
}

function checkDependencyDrift(baseRef, components, force) {
  if (!baseRef || force) return;
  const gitLines = (args) =>
    execFileSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8' })
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
  // 实际打包读取的是工作区文件，未提交/暂存的改动同样构成漂移
  const changed = [
    ...gitLines(['diff', '--name-only', `${baseRef}..HEAD`]),
    ...gitLines(['diff', '--name-only', 'HEAD']),
    ...gitLines(['ls-files', '--others', '--exclude-standard']),
  ];
  const blocked = [];
  if (components.includes('console')) {
    for (const f of ['backend/package-lock.json', 'frontend/package-lock.json', 'Dockerfile']) {
      if (changed.includes(f)) blocked.push(f);
    }
  }
  if (components.includes('csmctl')) {
    for (const f of ['ibr-controller/pom.xml', 'ibr-controller/Dockerfile']) {
      if (changed.includes(f)) blocked.push(f);
    }
  }
  if (blocked.length) {
    throw new Error(
      `检测到依赖或构建环境文件相对 ${baseRef} 已变更：${blocked.join(', ')}。禁止打热补丁包，请改用整镜像升级！`,
    );
  }
}

function runShell(cmd, cwd, extraEnv = {}) {
  execSync(cmd, {
    cwd,
    stdio: 'inherit',
    env: { ...process.env, ...extraEnv },
  });
}

function tarDirectory(sourceDir, outTarGz, entries = ['.'], excludes = []) {
  const excludeArgs = excludes.map((p) => `--exclude=${p}`);
  execFileSync('tar', ['-czf', outTarGz, ...excludeArgs, '-C', sourceDir, ...entries], { stdio: 'inherit' });
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.components.length || opts.components.some((c) => c !== 'console' && c !== 'csmctl')) {
    throw new Error(`无效 --components=${opts.components.join(',')}，仅支持 console,csmctl`);
  }

  checkDependencyDrift(opts.baseRef, opts.components, opts.forceLockMismatch);

  const backendPkg = JSON.parse(fs.readFileSync(path.join(BACKEND_ROOT, 'package.json'), 'utf8'));
  const baseVersion = opts.baseVersion || String(backendPkg.version || '1.0.3');
  const stamp = new Date()
    .toISOString()
    .replace(/[-:T]/g, '')
    .slice(0, 14);
  const targetVersion = opts.targetVersion || `${baseVersion}-hf.${stamp}`;

  let gitCommit = '';
  try {
    gitCommit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    }).trim();
  } catch {
    gitCommit = 'unknown';
  }

  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'sdnc-hf-stage-'));
  try {
    const artifacts = [];
    const depHashes = {};
    const builtAt = new Date().toISOString();

    if (opts.components.includes('console')) {
      depHashes.console = computeConsoleDepHash();
      if (!opts.skipBuild) {
        console.log('==> [console] 编译后端 (tsc)...');
        runShell('npm run build', BACKEND_ROOT);
        console.log('==> [console] 编译前端 (REACT_APP_PRODUCT_FLAVOR=sdnc)...');
        runShell('npm run build', FRONTEND_ROOT, {
          REACT_APP_PRODUCT_FLAVOR: 'sdnc',
          GENERATE_SOURCEMAP: 'false',
          NODE_OPTIONS: '--max-old-space-size=4096',
        });
      }

      const distDir = path.join(BACKEND_ROOT, 'dist');
      const buildDir = path.join(FRONTEND_ROOT, 'build');
      if (!fs.existsSync(path.join(distDir, 'src', 'index.js'))) {
        throw new Error('缺少 backend/dist/src/index.js，请先编译或去掉 --skip-build');
      }
      if (!fs.existsSync(path.join(buildDir, 'index.html'))) {
        throw new Error('缺少 frontend/build/index.html，请先编译或去掉 --skip-build');
      }

      const conTree = path.join(stage, '_console_tree');
      fs.mkdirSync(path.join(conTree, 'dist'), { recursive: true });
      fs.mkdirSync(path.join(conTree, 'public'), { recursive: true });
      fs.cpSync(distDir, path.join(conTree, 'dist'), { recursive: true });
      fs.cpSync(buildDir, path.join(conTree, 'public'), { recursive: true });
      fs.writeFileSync(
        path.join(conTree, 'public', '.tower-build-stamp.json'),
        JSON.stringify({ builtAt, version: targetVersion, gitCommit, product: 'sdnc' }),
      );

      fs.mkdirSync(path.join(stage, 'console'), { recursive: true });
      const consoleTar = path.join(stage, 'console', 'console.tar.gz');
      tarDirectory(conTree, consoleTar, ['dist', 'public']);
      artifacts.push({
        component: 'console',
        kind: 'console-bundle-tar',
        path: 'console/console.tar.gz',
        sizeBytes: fs.statSync(consoleTar).size,
        sha256: sha256File(consoleTar),
      });
    }

    if (opts.components.includes('csmctl')) {
      depHashes.csmctl = computeCsmctlDepHash();
      if (!opts.skipBuild) {
        console.log('==> [csmctl] 编译 Maven thin jar...');
        runShell('mvn -B -DskipTests package', CSMCTL_ROOT);
      }

      const targetDir = path.join(CSMCTL_ROOT, 'target');
      const jarPath = path.join(targetDir, 'csm-controller-0.0.1-SNAPSHOT.jar');
      const classesRes = path.join(targetDir, 'classes');
      const srcRes = path.join(CSMCTL_ROOT, 'src', 'main', 'resources');
      if (!fs.existsSync(jarPath)) {
        throw new Error(`缺少 ${jarPath}，请先运行 mvn package 或去掉 --skip-build`);
      }

      fs.mkdirSync(path.join(stage, 'csmctl'), { recursive: true });
      const outJar = path.join(stage, 'csmctl', 'app.jar');
      fs.copyFileSync(jarPath, outJar);
      artifacts.push({
        component: 'csmctl',
        kind: 'csmctl-app-jar',
        path: 'csmctl/app.jar',
        sizeBytes: fs.statSync(outJar).size,
        sha256: sha256File(outJar),
      });

      const resDir = fs.existsSync(classesRes) ? classesRes : srcRes;
      if (fs.existsSync(resDir)) {
        const resTar = path.join(stage, 'csmctl', 'resources.tar.gz');
        // class 只随 app.jar 交付：resources 目录在 classpath 中优先于 jar，混入 class 会使 jar 失效
        tarDirectory(resDir, resTar, ['.'], ['*.class']);
        artifacts.push({
          component: 'csmctl',
          kind: 'csmctl-resources-tar',
          path: 'csmctl/resources.tar.gz',
          sizeBytes: fs.statSync(resTar).size,
          sha256: sha256File(resTar),
        });
      }
    }

    const manifest = {
      schemaVersion: 2,
      product: 'sdnc',
      bundleType: 'hotfix',
      targetVersion,
      baseVersion,
      ...(opts.baseImageBuildId ? { baseImageBuildId: opts.baseImageBuildId } : {}),
      minFromVersion: baseVersion,
      components: opts.components,
      rollbackSupported: true,
      builtAt,
      gitCommit,
      releaseNotes: opts.notes,
      dependencyLockHash: depHashes,
      artifacts,
      signature: null,
    };

    const zip = new AdmZip();
    zip.addFile('manifest.json', Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'));
    for (const art of artifacts) {
      const full = path.join(stage, ...art.path.split('/'));
      zip.addLocalFile(full, path.posix.dirname(art.path));
    }

    fs.mkdirSync(opts.outDir, { recursive: true });
    const outZip = path.join(opts.outDir, `sdnc-hotfix-${targetVersion}-base${baseVersion}.zip`);
    zip.writeZip(outZip);

    console.log('');
    console.log('SDNC 持久化热补丁包已生成：');
    console.log(`  文件: ${outZip}`);
    console.log(`  组件: ${opts.components.join(', ')}`);
    console.log(`  目标版本: ${targetVersion} (base=${baseVersion}, commit=${gitCommit})`);
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

main();
