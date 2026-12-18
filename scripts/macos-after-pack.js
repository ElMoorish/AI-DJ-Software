/**
 * electron-builder afterPack hook (electron-builder.yml). macOS only.
 *
 * The release has no Developer ID certificate (mac.identity: null), so electron-builder signs
 * nothing. Apple Silicon refuses to run code without a signature, and packing changes the bundle
 * Electron's own ad hoc signature covered, so the finished .app is signed again here, ad hoc.
 * The sidecar (PyInstaller) and FFmpeg (scripts/build-ffmpeg-macos.sh) in Contents/Resources are
 * already signed ad hoc by their own builds; they are sealed into this signature as resources.
 *
 * An ad hoc signature is not notarization: a downloaded copy is still held by Gatekeeper until
 * the user allows it (README, "macOS").
 */
const { execFileSync } = require('node:child_process');
const path = require('node:path');

exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin') return;
  const app = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', app], { stdio: 'inherit' });
  execFileSync('codesign', ['--verify', '--deep', '--strict', app], { stdio: 'inherit' });
  console.log(`  • signed ad hoc  ${app}`);
};
