const { execFileSync, spawnSync } = require('node:child_process');
const { copyFileSync } = require('node:fs');
const path = require('node:path');
const { Arch } = require('builder-util');

module.exports = ({ appOutDir, arch, electronPlatformName, packager }) => {
  const native = path.join(__dirname, '..', 'native');
  const target = Arch[arch];
  if (electronPlatformName === 'darwin') {
    const executable = path.join(packager.getResourcesDir(appOutDir), '..', 'MacOS', 'display-mirroring');
    execFileSync('xcrun', ['clang', '-O2', '-arch', target === 'x64' ? 'x86_64' : target,
      '-mmacosx-version-min=11.0', path.join(native, 'display-mirroring.c'), '-framework', 'CoreGraphics',
      '-o', executable], { stdio: 'inherit' });
    // Intel linkers can leave a new executable unsigned until the enclosing app is sealed.
    execFileSync('codesign', ['--force', '--sign', '-', '--timestamp=none', executable], { stdio: 'inherit' });
  } else if (electronPlatformName === 'win32') {
    const output = path.join(appOutDir, 'display-mirroring.exe');
    const gcc = spawnSync('gcc', ['-dumpmachine'], { encoding: 'utf8', windowsHide: true });
    if (target === 'x64' && gcc.stdout?.trim() === 'x86_64-w64-mingw32') {
      execFileSync('gcc', ['-std=c11', '-O2', '-static', path.join(native, 'display-mirroring.c'),
        '-o', output, '-luser32'], { stdio: 'inherit' });
      return;
    }
    const build = path.join(appOutDir, '..', 'display-helper-build-' + target);
    const platform = { x64: 'x64', ia32: 'Win32', arm64: 'ARM64' }[target];
    execFileSync('cmake', ['-S', native, '-B', build, '-A', platform], { stdio: 'inherit' });
    execFileSync('cmake', ['--build', build, '--config', 'Release'], { stdio: 'inherit' });
    copyFileSync(path.join(build, 'Release', 'display-mirroring.exe'), output);
  }
};
