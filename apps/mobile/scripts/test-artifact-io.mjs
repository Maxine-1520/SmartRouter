// 仅编译无 Android 依赖的代码。无需 SDK、签名或设备，产物留在当前项目并在退出时清理。
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const tmp = mkdtempSync(join(root, '.artifact-io-'));
try {
  const java = join(root, 'android/app/src/main/java/io/github/smartrouter/mobile/ArtifactIo.java');
  const test = join(root, 'test/ArtifactIoTest.java');
  execFileSync('javac', ['-encoding', 'UTF-8', '--release', '17', '-d', tmp, java, test], { stdio: 'inherit' });
  execFileSync('java', ['-cp', tmp, 'io.github.smartrouter.mobile.ArtifactIoTest', tmp], { stdio: 'inherit' });
} finally {
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
