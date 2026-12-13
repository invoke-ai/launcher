import type { IpcListener } from '@electron-toolkit/typed-ipc/main';
import c from 'ansi-colors';
import { BrowserWindow, ipcMain, Menu, shell } from 'electron';
import type Store from 'electron-store';
import fs from 'fs/promises';
import ip from 'ip';
import { join } from 'path';

import { CommandRunner } from '@/lib/command-runner';
import { SimpleLogger } from '@/lib/simple-logger';
import { StringMatcher } from '@/lib/string-matcher';
import { isAccountWorkPending, setServerActive, waitForAccountWork } from '@/main/account-queue';
import { FIRST_RUN_MARKER_FILENAME } from '@/main/constants';
import { getInvokeEnv } from '@/main/invoke-env';
import { getInstallationDetails, manageWindowSize, pathExists } from '@/main/util';
import { getIsInvokeProcessActive } from '@/shared/process-status';
import type {
  InvokeProcessStatus,
  IpcEvents,
  IpcRendererEvents,
  LogEntry,
  StoreData,
  WithTimestamp,
} from '@/shared/types';

import type { InstallManager } from './install-manager';

export class InvokeManager {
  private status: WithTimestamp<InvokeProcessStatus>;
  private ipcLogger: (entry: WithTimestamp<LogEntry>) => void;
  private ipcRawOutput: (data: string) => void;
  private onStatusChange: (status: WithTimestamp<InvokeProcessStatus>) => void;
  private sendClearLogs?: () => void;
  private log: SimpleLogger;
  private window: BrowserWindow | null;
  private store: Store<StoreData>;
  private lastRunningData: { url: string; loopbackUrl: string; lanUrl?: string } | null;
  private commandRunner: CommandRunner;
  private cols: number | undefined;
  private rows: number | undefined;
  private windowsClosingWithoutExiting: WeakSet<BrowserWindow>;
  private isRestartingWindow: boolean;
  /** Bumped by every launch and by Shutdown, so a launch that is still preparing can tell it was cancelled. */
  private launchGeneration = 0;
  private exitPromise: Promise<void> | null = null;
  /**
   * From spawning the server until its exit or a failed spawn. Unlike `CommandRunner.isRunning()` it stays true after a
   * kill that gave up, which is when the old process is still alive but the runner has dropped it.
   */
  private processAlive = false;

  constructor(arg: {
    store: Store<StoreData>;
    ipcLogger: InvokeManager['ipcLogger'];
    onStatusChange: InvokeManager['onStatusChange'];
    sendClearLogs?: InvokeManager['sendClearLogs'];
    ipcRawOutput: InstallManager['ipcRawOutput'];
  }) {
    this.window = null;
    this.store = arg.store;
    this.ipcLogger = arg.ipcLogger;
    this.onStatusChange = arg.onStatusChange;
    this.sendClearLogs = arg.sendClearLogs;
    this.status = { type: 'uninitialized', timestamp: Date.now() };
    this.lastRunningData = null;
    this.ipcRawOutput = arg.ipcRawOutput;
    this.log = new SimpleLogger((entry) => {
      this.ipcRawOutput(entry.message);
      console[entry.level](entry.message);
    });
    this.commandRunner = new CommandRunner();
    this.cols = undefined;
    this.rows = undefined;
    this.windowsClosingWithoutExiting = new WeakSet();
    this.isRestartingWindow = false;
  }

  getStatus = (): WithTimestamp<InvokeProcessStatus> => {
    return this.status;
  };

  updateStatus = (status: InvokeProcessStatus): void => {
    this.status = { ...status, timestamp: Date.now() };
    // Every status change passes here, so no terminal status can leave the flag set.
    setServerActive(getIsInvokeProcessActive(status));
    this.onStatusChange(this.status);
  };

  /**
   * Resize the current PTY if one is active
   */
  resizePty = (cols: number, rows: number): void => {
    this.cols = cols;
    this.rows = rows;
    this.commandRunner.resize(cols, rows);
  };

  startInvoke = async (location: string) => {
    // A second process started now would be left untracked, and the old one's exit would overwrite the new launch's
    // status and close its window.
    if (this.exitPromise || this.processAlive) {
      this.log.info(
        c.yellow(
          this.exitPromise || this.status.type === 'exiting'
            ? 'Invoke is still shutting down. Launch again once it has stopped.\r\n'
            : 'Invoke is already running.\r\n'
        )
      );
      return;
    }
    const generation = ++this.launchGeneration;
    const isCancelled = () => generation !== this.launchGeneration;
    this.lastRunningData = null;
    this.updateStatus({ type: 'starting' });

    // Account tools and the server both migrate an old config; they must not run at the same time.
    if (isAccountWorkPending()) {
      this.log.info(c.yellow('Waiting for the account tools to finish...\r\n'));
      await waitForAccountWork();
      if (isCancelled()) {
        return;
      }
    }

    // Clear logs from previous session
    this.sendClearLogs?.();

    const dirDetails = await getInstallationDetails(location);
    const firstRunMarkerPath = join(location, FIRST_RUN_MARKER_FILENAME);
    const isFirstRun = await pathExists(firstRunMarkerPath);

    // Shutdown during the awaits above: `exitInvoke` already ended at `exited`, so just do not spawn.
    if (isCancelled()) {
      return;
    }

    if (!dirDetails.isInstalled) {
      this.updateStatus({ type: 'error', error: { message: 'Invalid installation!' } });
      this.log.error(c.red('Invalid installation!\r\n'));
      return;
    }

    if (isFirstRun) {
      // We'll remove the first run marker after the process has started
      this.log.info(c.magenta.bold('Preparing first run of this install - may take a minute or two...\r\n'));
    }

    const env = getInvokeEnv(location);

    // If server mode is enabled, set the host to 0.0.0.0 to enable LAN access
    if (this.store.get('serverMode')) {
      env.INVOKEAI_HOST = '0.0.0.0';
    }

    // Some torch operations are not yet supported on MPS. This tells torch to use CPU for those operations.
    // See: https://pytorch.org/docs/stable/mps_environment_variables.html
    if (process.platform === 'darwin') {
      env.PYTORCH_ENABLE_MPS_FALLBACK = '1';
    }

    /**
     * Watch the process output for the indication that the server is running, then:
     * - Open the window
     * - Update the invoke status
     * - Remove the first run marker if it's the first run since an install or update
     */
    const urlWatcher = new StringMatcher({
      // Match HTTP and HTTPS URLs
      re: /https?:\/\/[^:\s]+:\d+/,
      // We only care about messages that indicate the server is running
      filter: (data) => data.includes('Uvicorn running') || data.includes('Invoke running'),
      onMatch: (url) => {
        // URL watcher is called directly from onData callback, no need to unsubscribe

        const data: Extract<InvokeProcessStatus, { type: 'running' }>['data'] = {
          url,
          loopbackUrl: url.replace('0.0.0.0', '127.0.0.1'),
        };

        // If uvicorn prints the URL with 0.0.0.0 for the host, that means it's accessible on the LAN
        if (url.includes('0.0.0.0')) {
          data.lanUrl = url.replace('0.0.0.0', ip.address());
        }

        // Store the running data for potential window reopening
        this.lastRunningData = data;

        // Only open the window if server mode is not enabled
        if (!this.store.get('serverMode') && (!this.window || this.window.isDestroyed())) {
          this.createWindow(data.loopbackUrl);
        }

        this.updateStatus({ type: 'running', data });

        if (isFirstRun) {
          // This is the first run after an install or update - remove the first run marker
          fs.rm(firstRunMarkerPath).catch((error) => {
            this.log.error(c.red(`Error removing first run marker: ${error.message}\r\n`));
          });
        }
      },
    });

    // Start the invoke process - we don't await this since it's a long-running process
    this.processAlive = true;
    this.commandRunner
      .runCommand(
        dirDetails.invokeExecPath,
        [],
        {
          cwd: location,
          env,
          rows: this.rows,
          cols: this.cols,
        },
        {
          onData: (data) => {
            // Send raw PTY output for proper terminal handling
            this.ipcRawOutput(data);
            process.stdout.write(data);

            // Also check for URL in the output
            urlWatcher.checkForMatch(data);
          },
          onExit: (exitCode, signal) => {
            this.processAlive = false;
            if (this.status.type === 'exiting') {
              // If we are exiting, don't log the exit code/signal
              this.updateStatus({ type: 'exited' });
              this.log.info(c.green.bold('Invoke shut down normally\r\n'));
              return;
            }
            // NOTE ON node-pty EXIT SEMANTICS: node-pty reports a signal-terminated child as `{ exitCode: 0, signal: N }`
            // and a clean exit as `{ exitCode: N, signal: 0 }` (on Windows `signal` is `undefined`). So we must test
            // `signal` truthily *and first* - otherwise `exitCode === 0` swallows every signal kill, and the sentinel
            // `signal: 0` on a normal non-zero exit gets misreported as "terminated with signal 0".
            if (signal) {
              // The process was killed by a signal we didn't ask for (the intentional-shutdown case is caught by the
              // `exiting` branch above). This is an abnormal termination - e.g. the OOM killer or a segfault during
              // model load - so surface it as an error, not a clean exit, so the launcher is restored instead of
              // quitting and the logs stay available.
              this.updateStatus({
                type: 'error',
                error: { message: `Process was terminated with signal ${signal}` },
              });
              this.log.info(c.red(`Invoke process was terminated with signal ${signal}, exit code ${exitCode}\r\n`));
            } else if (exitCode === 0) {
              // Process exited on its own with no error
              this.updateStatus({ type: 'exited' });
              this.log.info(c.green.bold('Invoke process exited normally\r\n'));
            } else if (exitCode !== null) {
              // Process exited on its own, with a non-zero code, indicating an error
              this.updateStatus({ type: 'error', error: { message: `Process exited with code ${exitCode}` } });
              this.log.info(c.red(`Invoke process exited with code ${exitCode}\r\n`));
            } else {
              // Process was killed without a specific exit code or signal - think this is impossible?
              this.updateStatus({ type: 'error', error: { message: 'Process was killed unexpectedly' } });
              this.log.info(c.red('Invoke process was killed unexpectedly\r\n'));
            }

            this.lastRunningData = null;
            this.closeWindow();
          },
        }
      )
      .catch((error) => {
        this.processAlive = false;
        this.updateStatus({ type: 'error', error: { message: error.message } });
        this.log.error(c.red(`Failed to start Invoke process: ${error.message}\r\n`));
      });

    const pid = this.commandRunner.getPid();
    if (pid) {
      this.log.info(c.cyan(`Started Invoke process with PID ${pid}\r\n`));
    }
  };

  createWindow = (url: string): void => {
    const window = new BrowserWindow({
      minWidth: 800,
      minHeight: 600,
      webPreferences: {
        devTools: true,
        backgroundThrottling: false, // Prevent memory spikes from throttling when window loses focus
        additionalArguments: [
          '--enable-gpu-rasterization', // Offload canvas to GPU
          '--enable-zero-copy', // Reduce memory copies
          '--enable-accelerated-2d-canvas', // GPU acceleration for 2D canvas
        ],
      },
      autoHideMenuBar: true,
      frame: true,
      backgroundColor: 'hsl(220, 12%, 10%)',
      show: false,
    });

    this.window = window;

    const winProps = this.store.get('appWindowProps');
    manageWindowSize(
      window,
      winProps,
      (windowProps) => {
        this.store.set('appWindowProps', windowProps);
      },
      { isMaximized: true }
    );

    window.on('ready-to-show', () => {
      window.webContents.insertCSS(`* { outline: none; }`);
      window.show();
    });

    window.on('close', () => {
      this.exitInvoke();
    });

    // Add crash/OOM detection
    let unresponsiveTimestamp: number | null = null;

    window.webContents.on('render-process-gone', (event, details) => {
      const reasonMessage =
        details.reason === 'oom'
          ? 'Out of Memory (OOM)'
          : details.reason === 'crashed'
            ? 'Crashed'
            : details.reason === 'killed'
              ? 'Killed'
              : `Unknown (${details.reason})`;

      if (this.windowsClosingWithoutExiting.has(window)) {
        return;
      }

      this.log.error(c.red(`UI Window unexpectedly exited with exit code ${details.exitCode}: ${reasonMessage}\r\n`));

      // Update status to window-crashed if we still have the running data
      if (this.lastRunningData && this.commandRunner.isRunning()) {
        this.updateStatus({
          type: 'window-crashed',
          data: {
            ...this.lastRunningData,
            crashReason: reasonMessage,
          },
        });
        this.log.info(c.cyan(`UI Window can be reopened - server is still running\r\n`));
      }

      // Close the crashed window (it may still be visible but unresponsive)
      if (!window.isDestroyed()) {
        window.destroy();
      }

      // Clean up the window reference
      if (this.window === window) {
        this.window = null;
      }
    });

    window.webContents.on('unresponsive', () => {
      unresponsiveTimestamp = Date.now();
      this.log.warn(c.yellow(`UI Window is unresponsive\r\n`));
    });

    window.webContents.on('responsive', () => {
      if (unresponsiveTimestamp) {
        const duration = Date.now() - unresponsiveTimestamp;
        this.log.info(c.yellow(`UI Window is responsive again (was unresponsive for ${duration}ms)\r\n`));
        unresponsiveTimestamp = null;
      }
    });

    window.webContents.setWindowOpenHandler((handlerDetails) => {
      // If the URL is the same as the main URL, allow it to open in an electron window. This is for things like
      // opening images in a new tab
      if (handlerDetails.url.includes(url)) {
        return {
          action: 'allow',
          overrideBrowserWindowOptions: {
            // Prevent a flash when opening an image in a new tab - not sure how to make the background color match the
            // app after the flash, it changes to black after the image loads
            backgroundColor: 'black',
          },
        };
      }

      // Else, open the URL in the default browser. This includes things like support video links, github, etc.
      shell.openExternal(handlerDetails.url);
      return { action: 'deny' };
    });

    if (process.platform === 'win32' || process.platform === 'linux') {
      window.webContents.on('did-create-window', (viewerWindow) => {
        // Electron's default File menu quits the app on these platforms.
        viewerWindow.setMenu(
          Menu.buildFromTemplate([
            { role: 'fileMenu', submenu: [{ role: 'close' }] },
            { role: 'editMenu' },
            { role: 'viewMenu' },
            { role: 'windowMenu' },
          ])
        );
      });
    }

    const localUrl = url.replace('0.0.0.0', '127.0.0.1');
    window.webContents.loadURL(localUrl);
  };

  reopenWindow = (): void => {
    // Check if we can reopen the window
    if (this.window && !this.window.isDestroyed()) {
      this.log.warn('Window is already open\r\n');
      return;
    }

    if (!this.lastRunningData) {
      this.log.error(c.red('Cannot reopen window - no running data available\r\n'));
      return;
    }

    if (!this.commandRunner.isRunning()) {
      this.log.error(c.red('Cannot reopen window - process is not running\r\n'));
      return;
    }

    this.log.info('Reopening Invoke UI window...\r\n');
    this.createWindow(this.lastRunningData.loopbackUrl);

    // Update status back to running
    this.updateStatus({ type: 'running', data: this.lastRunningData });
  };

  restartWindow = async (): Promise<void> => {
    if (this.isRestartingWindow) {
      this.log.warn('Window restart is already in progress\r\n');
      return;
    }

    if (!this.window || this.window.isDestroyed()) {
      this.log.warn('Cannot restart window - window is not open\r\n');
      return;
    }

    if (!this.lastRunningData) {
      this.log.error(c.red('Cannot restart window - no running data available\r\n'));
      return;
    }
    const runningData = this.lastRunningData;

    if (!this.commandRunner.isRunning()) {
      this.log.error(c.red('Cannot restart window - process is not running\r\n'));
      return;
    }

    this.log.info('Restarting Invoke UI window...\r\n');
    this.isRestartingWindow = true;

    try {
      const closed = await this.closeWindowWithoutExiting();
      if (!closed) {
        return;
      }

      if (!this.commandRunner.isRunning() || this.lastRunningData !== runningData) {
        this.log.warn('Cannot complete window restart - Invoke process state changed\r\n');
        return;
      }

      this.createWindow(runningData.loopbackUrl);
      this.updateStatus({ type: 'running', data: runningData });
    } finally {
      this.isRestartingWindow = false;
    }
  };

  /**
   * Exit Invoke and wait for process to properly terminate
   */
  exitInvoke = (): Promise<void> => {
    // A second Shutdown while the first is still killing changes no status, kills nothing again and waits for the same
    // kill.
    this.exitPromise ??= this.runExit().finally(() => {
      this.exitPromise = null;
    });
    return this.exitPromise;
  };

  private runExit = async (): Promise<void> => {
    this.log.info(c.cyan('Shutting down...\r\n'));
    // Cancels a launch that is still preparing (waiting for account tools, reading the installation).
    this.launchGeneration++;
    this.updateStatus({ type: 'exiting' });
    const hadProcess = this.processAlive;
    await this.killProcess();
    // With a process, its exit handler ends at `exited`. Without one nothing would, and `exiting` would stick.
    if (!hadProcess) {
      this.updateStatus({ type: 'exited' });
    }
    this.lastRunningData = null;
    this.closeWindow();
  };

  closeWindow = (): void => {
    if (!this.window) {
      return;
    }
    if (!this.window.isDestroyed()) {
      this.window.destroy();
    }
    this.window = null;
  };

  saveAppWindowProps = (window: BrowserWindow): void => {
    this.store.set('appWindowProps', {
      bounds: window.getBounds(),
      isMaximized: window.isMaximized(),
      isFullScreen: window.isFullScreen(),
    });
  };

  closeWindowWithoutExiting = async (): Promise<boolean> => {
    if (!this.window) {
      return true;
    }

    const window = this.window;
    if (window.isDestroyed()) {
      if (this.window === window) {
        this.window = null;
      }
      return true;
    }

    this.saveAppWindowProps(window);
    this.windowsClosingWithoutExiting.add(window);

    const closed = await new Promise<boolean>((resolve) => {
      const timeout = setTimeout(() => {
        window.off('closed', handleClosed);

        if (window.isDestroyed()) {
          this.log.warn('Closed event timed out, but the Invoke UI window was destroyed\r\n');
          resolve(true);
          return;
        }

        this.log.error(c.red('Timed out while restarting Invoke UI window\r\n'));
        resolve(false);
      }, 5000);

      const handleClosed = () => {
        clearTimeout(timeout);
        resolve(true);
      };

      window.once('closed', handleClosed);

      try {
        window.destroy();
      } catch (error) {
        clearTimeout(timeout);
        window.off('closed', handleClosed);
        this.log.error(
          c.red(`Failed to close Invoke UI window: ${error instanceof Error ? error.message : error}\r\n`)
        );
        resolve(false);
      }
    });

    this.windowsClosingWithoutExiting.delete(window);

    if (!closed) {
      return false;
    }

    if (this.window === window) {
      this.window = null;
    }

    return true;
  };

  /**
   * Whether the command runner holds a running Invoke process. This is independent of the UI window - e.g. after a
   * window crash the process is still alive. It is false from the moment a kill starts, also when the kill gave up and
   * the process lives on; quit leaves that process to `finishPendingPtyStops`.
   */
  isProcessRunning = (): boolean => {
    return this.commandRunner.isRunning();
  };

  /**
   * Whether Invoke currently has its own live UI window. This is the source of truth for "does closing the launcher
   * take Invoke down with it" - it is false during startup, in server mode (no window is ever created), and after the
   * window has crashed, and only true once a real desktop-mode window exists.
   */
  hasWindow = (): boolean => {
    return this.window !== null && !this.window.isDestroyed();
  };

  /**
   * Kill the Invoke process and wait for it to exit
   */
  killProcess = async (): Promise<void> => {
    if (!this.commandRunner.isRunning()) {
      this.lastRunningData = null;
      return;
    }
    await this.commandRunner.kill(10_000);
    this.lastRunningData = null;
  };
}

/**
 * Helper function to create an `InvokeManager` instance and set up IPC handlers for it. Returns the instance
 * and a cleanup function that should be called when the application is shutting down.
 */
export const createInvokeManager = (arg: {
  store: Store<StoreData>;
  ipc: IpcListener<IpcEvents>;
  sendToWindow: <T extends keyof IpcRendererEvents>(channel: T, ...args: IpcRendererEvents[T]) => void;
  onStatusChange?: (status: WithTimestamp<InvokeProcessStatus>) => void;
}) => {
  const { store, ipc, sendToWindow } = arg;
  const invokeManager = new InvokeManager({
    store,
    ipcLogger: (entry) => {
      sendToWindow('invoke-process:log', entry);
    },
    onStatusChange: (status) => {
      sendToWindow('invoke-process:status', status);
      arg.onStatusChange?.(status);
    },
    sendClearLogs: () => {
      sendToWindow('invoke-process:clear-logs');
    },
    ipcRawOutput: (data) => {
      sendToWindow('invoke-process:raw-output', data);
    },
  });

  ipc.handle('invoke-process:start-invoke', (_, installLocation) => {
    invokeManager.startInvoke(installLocation);
  });
  ipc.handle('invoke-process:exit-invoke', async () => {
    await invokeManager.exitInvoke();
  });
  ipc.handle('invoke-process:reopen-window', () => {
    invokeManager.reopenWindow();
  });
  ipc.handle('invoke-process:restart-window', async () => {
    await invokeManager.restartWindow();
  });
  ipc.handle('invoke-process:resize', (_, cols, rows) => {
    invokeManager.resizePty(cols, rows);
  });

  const cleanupInvokeManager = async () => {
    // Shut down Invoke whenever the process is still alive, regardless of status. Gating on specific statuses missed
    // the `window-crashed` case (process alive, UI window gone), which would orphan the Python process, leave uvicorn
    // bound to its port, and strand VRAM after the launcher quit.
    // A launch still waiting for account tools has no process yet, but must be cancelled too.
    if (invokeManager.isProcessRunning() || invokeManager.getStatus().type === 'starting') {
      await invokeManager.exitInvoke();
    }
    ipcMain.removeHandler('invoke-process:start-invoke');
    ipcMain.removeHandler('invoke-process:exit-invoke');
    ipcMain.removeHandler('invoke-process:reopen-window');
    ipcMain.removeHandler('invoke-process:restart-window');
    ipcMain.removeHandler('invoke-process:resize');
  };

  return [invokeManager, cleanupInvokeManager] as const;
};
