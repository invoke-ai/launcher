import { app, dialog, shell } from 'electron';
import { join } from 'path';
import { assert } from 'tsafe';

import { finishPendingPtyStops } from '@/lib/pty-utils';
import { listAccounts, setAccountPassword } from '@/main/accounts';
import { createConsoleManager } from '@/main/console-manager';
import { detectGpu } from '@/main/gpu-detection';
import { createInstallManager } from '@/main/install-manager';
import { createInvokeManager } from '@/main/invoke-manager';
import { MainProcessManager } from '@/main/main-process-manager';
import { createBeforeQuitHandler } from '@/main/shutdown';
import { store } from '@/main/store';
import { isWindowsArm64Build } from '@/main/updater';
import {
  getHomeDirectory,
  getInstallationDetails,
  getOperatingSystem,
  getSystemArch,
  isDirectory,
  isFile,
  pathExists,
} from '@/main/util';

// Configure Chrome/Electron flags for better memory management

// Windows-specific, disables some fancy desktop window effects that can use a lot of memory
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');

// Prevent memory spikes from throttling when the app is in the background and moves to foreground
app.commandLine.appendSwitch('disable-background-timer-throttling');

// Keep renderer active when minimized to avoid memory spikes when restoring
app.commandLine.appendSwitch('disable-renderer-backgrounding');

// Remove limits on number of backing stores, which are per-window/tab. Theoretically, the launcher should only have two
// windows open at a time so this should have no effect. But just in case, we disable the limit.
app.commandLine.appendSwitch('disable-backing-store-limit');

const main = new MainProcessManager({ store });

// Only allow a single instance. Without this, once the launcher is hidden to the tray (and especially if the tray icon
// failed to render), relaunching from the desktop would start a second instance contending for the same electron-store
// file and install directory while the first runs invisibly. Instead, a second launch focuses/restores the existing
// window.
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    main.focusOrRestore();
  });
}

// Create ConsoleManager for terminal functionality
const [, cleanupConsole] = createConsoleManager({
  ipc: main.ipc,
  sendToWindow: main.sendToWindow,
});

const [install, cleanupInstall] = createInstallManager({
  ipc: main.ipc,
  sendToWindow: main.sendToWindow,
  // Restore the launcher if the user manually minimized it during an install that then finished or failed.
  onStatusChange: main.handleInstallStatusChange,
});
const [invoke, cleanupInvoke] = createInvokeManager({
  store,
  ipc: main.ipc,
  sendToWindow: main.sendToWindow,
  // Let the main process manager drive tray behavior (auto-hide/restore/quit) based on the Invoke status.
  onStatusChange: main.handleInvokeStatusChange,
});

// Give the close-confirmation the real Invoke window state (not a stale serverMode guess), so it tells the truth about
// whether closing the launcher will shut Invoke down.
main.setInvokeWindowChecker(invoke.hasWindow);

main.ipc.handle('main-process:get-status', () => main.getStatus());
main.ipc.handle('install-process:get-status', () => install.getStatus());
main.ipc.handle('invoke-process:get-status', () => invoke.getStatus());

//#region App lifecycle

/**
 * Cleans up any running processes (installation or invoke).
 */
async function cleanup() {
  const results = await Promise.allSettled([
    cleanupInstall(),
    cleanupInvoke(),
    cleanupConsole(),
    // Close the launcher and tray as shutdown starts so they cannot start new work.
    Promise.resolve().then(main.cleanup),
  ]);
  // A manual stop or window close may already have detached a PTY from its manager.
  await finishPendingPtyStops();
  const errors = results
    .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
    .map((result) => result.reason);

  if (errors.length > 0) {
    console.error('Error cleaning up processes:', errors);
  } else {
    console.debug('Successfully cleaned up all processes');
  }
}

/**
 * This method will be called when Electron has finished initialization and is ready to create browser windows.
 * Some APIs can only be used after this event occurs. A non-primary instance is on its way to quitting, so it must not
 * create a window.
 */
app.on('ready', () => {
  if (!gotSingleInstanceLock) {
    return;
  }
  main.createWindow();
});

/**
 * Quit when all windows are closed.
 */
app.on('window-all-closed', () => app.quit());

app.on(
  'before-quit',
  createBeforeQuitHandler(cleanup, () => app.quit())
);

//#endregion

//#region Util API

main.ipc.handle('util:get-dir-details', (_, dir) => getInstallationDetails(dir));
main.ipc.handle('util:get-default-install-dir', () => join(getHomeDirectory(), 'invokeai'));
main.ipc.handle('util:select-directory', async (_, path) => {
  const mainWindow = main.getWindow();
  assert(mainWindow !== null, 'Main window is not initialized');

  const defaultPath = path && (await isDirectory(path)) ? path : app.getPath('home');

  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory', 'createDirectory'],
    defaultPath,
  });

  return result.filePaths[0] ?? null;
});
main.ipc.handle('util:get-home-directory', () => getHomeDirectory());
main.ipc.handle('util:get-is-directory', (_, path) => isDirectory(path));
main.ipc.handle('util:get-is-file', (_, path) => isFile(path));
main.ipc.handle('util:get-path-exists', (_, path) => pathExists(path));
main.ipc.handle('util:get-os', () => getOperatingSystem());
main.ipc.handle('util:get-arch', () => getSystemArch());
main.ipc.handle('util:get-is-windows-arm64-build', () => isWindowsArm64Build());
main.ipc.handle('util:open-directory', (_, path) => shell.openPath(path));
main.ipc.handle('util:get-launcher-version', () => app.getVersion());
main.ipc.handle('util:detect-gpu', () => detectGpu());
//#endregion

//#region Accounts API

main.ipc.handle('accounts:list', (_, installDir) => listAccounts(installDir));
main.ipc.handle('accounts:set-password', (_, installDir, email, password) =>
  setAccountPassword(installDir, email, password)
);
//#endregion
