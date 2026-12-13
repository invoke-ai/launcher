import type { Rectangle } from 'electron/main';
import type { Schema } from 'electron-store';

// Normally we'd use SWR or some query library, but I had some issues with react render cycles and the easiest fix
// was to just move all the fetching outside react. Also SWR doesn't narrow its data field when the request is
// successful, which is suuuuper annoying. This type provides a similar API, but better types. Just have to implement
// the fetching logic yourself.
export type AsyncRequest<T, E> =
  | {
      isUninitialized: true;
      isLoading: false;
      isError: false;
      isSuccess: false;
    }
  | {
      isUninitialized: false;
      isLoading: true;
      isError: false;
      isSuccess: false;
    }
  | {
      isUninitialized: false;
      isLoading: false;
      isError: true;
      isSuccess: false;
      error: E;
    }
  | {
      isUninitialized: false;
      isLoading: false;
      isError: false;
      isSuccess: true;
      data: T;
    };

/**
 * Window size and position properties, used to save and restore window state.
 */
export type WindowProps = {
  bounds: Rectangle;
  isMaximized: boolean;
  isFullScreen: boolean;
};

/**
 * Data stored in the electron store.
 */
export type StoreData = {
  installDir?: string;
  serverMode: boolean;
  notifyForPrereleaseUpdates: boolean;
  launcherWindowProps?: WindowProps;
  appWindowProps?: WindowProps;
  optInToLauncherPrereleases: boolean;
  /**
   * When enabled, the launcher window is hidden to the system tray once Invoke has started successfully. It is restored
   * again if Invoke errors or its window crashes, and the launcher quits entirely when Invoke shuts down normally.
   *
   * These automatic behaviors require a working system tray. On hosts where no tray is available, the launcher is
   * minimized instead and the auto-restore/auto-quit behaviors are skipped.
   */
  hideLauncherAfterStartup: boolean;
};

// The electron store uses JSON schema to validate its data.

/**
 * JSON schema for the window properties.
 */
const winSizePropsSchema = {
  type: 'object',
  properties: {
    bounds: {
      type: 'object',
      properties: {
        x: { type: 'number' },
        y: { type: 'number' },
        width: { type: 'number' },
        height: { type: 'number' },
      },
    },
    isMaximized: { type: 'boolean' },
    isFullScreen: { type: 'boolean' },
  },
};

/**
 * JSON schema for the store data.
 */
export const schema: Schema<StoreData> = {
  installDir: {
    type: 'string',
  },
  serverMode: {
    type: 'boolean',
    default: false,
  },
  notifyForPrereleaseUpdates: {
    type: 'boolean',
    default: false,
  },
  launcherWindowProps: winSizePropsSchema,
  appWindowProps: winSizePropsSchema,
  optInToLauncherPrereleases: {
    type: 'boolean',
    default: false,
  },
  hideLauncherAfterStartup: {
    type: 'boolean',
    default: false,
  },
};

/**
 * The type of GPU in the system. This and the operating system are used to determine:
 * - Whether to install xformers - torch's own SDP is faster for 30xx + series GPUs, otherwise xformers is faster.
 * - Which pypi indices to use for torch.
 */
export type GpuType = 'nvidia<30xx' | 'nvidia>=30xx' | 'amd' | 'intel' | 'nogpu';

/**
 * A map of GPU types to human-readable names.
 */
export const GPU_TYPE_MAP: Record<GpuType, string> = {
  'nvidia<30xx': 'Nvidia (20xx and below)',
  'nvidia>=30xx': 'Nvidia (30xx and above)',
  amd: 'AMD',
  intel: 'Intel Arc',
  nogpu: 'No dedicated GPU',
};

/**
 * The compute backend detected on the system. Advisory only - the user confirms or overrides it in the install flow.
 */
export type GpuBackend = 'cuda' | 'rocm' | 'xpu' | 'metal' | 'cpu';

/**
 * The hardware vendor behind the detected backend. `cpu` means no dedicated GPU vendor was identified. Note that a
 * vendor can be identified even when the usable backend is `cpu` - e.g. a discrete AMD GPU on Windows, where ROCm is
 * not supported, or Intel graphics too old for PyTorch's XPU build.
 */
export type GpuVendor = 'nvidia' | 'amd' | 'intel' | 'apple' | 'cpu';

/**
 * How much the detection result should be trusted. `weak-signal` means hardware was seen but the usable backend could
 * not be confirmed (e.g. integrated Radeon graphics with no ROCm build) - the backend falls back to `cpu`, but the UI
 * can still explain what was found instead of claiming there is no GPU.
 */
export type GpuConfidence = 'high' | 'medium' | 'weak-signal' | 'none';

/**
 * Result of the best-effort hardware probe for the compute backend. Note that `cuda` does not distinguish the Nvidia
 * generation (20xx vs 30xx+) - that still requires a user choice because it cannot be reliably auto-detected.
 */
export type GpuDetectionResult = {
  backend: GpuBackend;
  vendor: GpuVendor;
  confidence: GpuConfidence;
  /** Human-readable explanation of why this backend was chosen (for logging/debugging). */
  decision: string;
};

/**
 * Supported operating systems.
 */
export type OperatingSystem = 'Windows' | 'macOS' | 'Linux';

/**
 * The machine's CPU architecture. On Windows this is the machine's, not the launcher binary's: an x64 launcher
 * running under Windows-on-ARM emulation reports `arm64` here.
 */
export type SystemArch = 'x64' | 'arm64' | 'other';

/**
 * A utility type that prefixes all keys in an object with a string using the specified separator.
 */
type Namespaced<Prefix extends string, T, Sep extends string = ':'> = {
  [K in keyof T as `${Prefix}${Sep}${string & K}`]: T[K];
};

/**
 * Details about a candidate directory for installation.
 */
export type DirDetails =
  // Directory is installed and can be launched
  | {
      path: string;
      isInstalled: true;
      canInstall: true;
      isDirectory: true;
      isFirstRun: boolean;
      version: string;
      pythonVersion: string;
      /** `sysconfig.get_platform()` of the venv's interpreter, e.g. `win-amd64` or `win-arm64`. */
      pythonPlatform: string;
      pythonPath: string;
      invokeExecPath: string;
      activateVenvPath: string;
    }
  // Directory is not installed but can be installed
  | {
      path: string;
      isDirectory: true;
      isInstalled: false;
      canInstall: true;
    }
  // Directory is not installed and can not be installed
  | {
      path: string;
      isDirectory: false;
      isInstalled: false;
      canInstall: false;
    };

/**
 * The type of installation to perform along with some context.
 */
export type InstallType =
  | {
      type: 'fresh';
      newVersion: string;
    }
  | {
      type: 'reinstall' | 'upgrade' | 'downgrade' | 'manual';
      newVersion: string;
      installedVersion: string;
    };

/**
 * A status object that may optionally contain data. It represents an OK/good status.
 */
type OkStatus<StatusType extends string, Data = void> = Data extends void
  ? {
      type: StatusType;
    }
  : {
      type: StatusType;
      data: Data;
    };

/**
 * A status object that contains an error message and optionally some context. It represents an ERROR/bad status.
 */
type ErrorStatus = {
  type: 'error';
  error: {
    message: string;
    context?: Record<string, unknown>;
  };
};

/**
 * A status object that may be either an OK status or an ERROR status.
 */
type Status<State extends string> = OkStatus<State> | ErrorStatus;

/**
 * The various states the main process can be in.
 */
export type MainProcessStatus = Status<'initializing' | 'idle' | 'exiting'>;

/**
 * The various states the install process can be in.
 */
export type InstallProcessStatus = Status<
  'uninitialized' | 'starting' | 'installing' | 'canceling' | 'exiting' | 'completed' | 'canceled'
>;

/**
 * The various states the invoke process can be in.
 */
export type InvokeProcessStatus =
  | Status<'uninitialized' | 'starting' | 'exiting' | 'exited'>
  | OkStatus<
      'running',
      {
        /**
         * The URL at which the server is running. The user can access the server from the host machine using this URL.
         */
        loopbackUrl: string;
        /**
         * The URL at which the server is running on the LAN. The user can access the server from other devices on the
         * same network using this URL. This field is only present if the server is accessible on the LAN.
         */
        lanUrl?: string;
        /**
         * The URL at which the server is running as reported by uvicorn. It may have 0.0.0.0 as the host.
         *
         * You probably want to use `loopbackUrl` instead.
         */
        url: string;
      }
    >
  | OkStatus<
      'window-crashed',
      {
        /**
         * The URL at which the server is still running. The process is alive but the window crashed.
         */
        loopbackUrl: string;
        lanUrl?: string;
        url: string;
        /**
         * The reason for the crash if available.
         */
        crashReason?: string;
      }
    >;

/**
 * A logging level.
 */
type LogLevel = 'debug' | 'info' | 'warn' | 'error';

/**
 * A log entry with a level and message.
 */
export type LogEntry = {
  level: LogLevel;
  message: string;
};

/**
 * A type that adds a timestamp to an object.
 */
export type WithTimestamp<T> = T & { timestamp: number };

/**
 * Store API. Main process handles these events, renderer process invokes them.
 */
type StoreIpcEvents = Namespaced<
  'store',
  {
    'get-key': <K extends keyof StoreData>(key: K) => StoreData[K];
    'set-key': <K extends keyof StoreData>(key: K, val: StoreData[K]) => void;
    get: () => StoreData;
    set: (data: StoreData) => void;
    reset: () => void;
  }
>;

/**
 * Main Process API. Main process handles these events, renderer process invokes them.
 */
type MainProcessIpcEvents = Namespaced<
  'main-process',
  {
    'get-status': () => WithTimestamp<MainProcessStatus>;
    exit: () => void;
    /**
     * Hide the launcher window to the system tray. A tray icon is shown, from which the launcher can be restored.
     */
    'hide-to-tray': () => void;
  }
>;

/**
 * Install Process API. Main process handles these events, renderer process invokes them.
 */
type InstallProcessIpcEvents = Namespaced<
  'install-process',
  {
    'get-status': () => WithTimestamp<InstallProcessStatus>;
    'start-install': (
      location: string,
      gpuType: GpuType,
      version: string,
      customTorchIndexUrl?: string,
      repair?: boolean
    ) => void;
    'cancel-install': () => void;
    resize: (cols: number, rows: number) => void;
  }
>;

/**
 * Invoke Process API. Main process handles these events, renderer process invokes them.
 */
type InvokeProcessIpcEvents = Namespaced<
  'invoke-process',
  {
    'get-status': () => WithTimestamp<InvokeProcessStatus>;
    'start-invoke': (location: string) => void;
    'exit-invoke': () => void;
    'reopen-window': () => void;
    'restart-window': () => void;
    resize: (cols: number, rows: number) => void;
  }
>;

/**
 * Utils API. Main process handles these events, renderer process invokes them.
 */
type UtilIpcEvents = Namespaced<
  'util',
  {
    'select-directory': (path?: string) => string | null;
    'get-home-directory': () => string;
    'get-is-directory': (path: string) => boolean;
    'get-is-file': (path: string) => boolean;
    'get-path-exists': (path: string) => boolean;
    'get-os': () => OperatingSystem;
    'get-arch': () => SystemArch;
    'get-is-windows-arm64-build': () => boolean;
    'get-dir-details': (path: string) => DirDetails;
    'get-default-install-dir': () => string;
    'open-directory': (path: string) => string;
    'get-launcher-version': () => string;
    'detect-gpu': () => GpuDetectionResult;
  }
>;

/**
 * Terminal API. Main process handles these events, renderer process invokes them.
 */
type TerminalIpcEvents = Namespaced<
  'terminal',
  {
    create: (cwd?: string) => string;
    list: () => string[];
    write: (id: string, data: string) => void;
    resize: (id: string, cols: number, rows: number) => void;
    dispose: (id: string) => void;
  }
>;

/**
 * An account of an Invoke installation (multiuser mode).
 */
export type InvokeAccount = {
  id: string;
  email: string;
  name: string;
  is_admin: boolean;
  is_active: boolean;
};

/**
 * The installation the account CLIs act on, as they report it. `root` can differ from the launcher's install dir when the
 * environment sets `INVOKEAI_ROOT`.
 */
export type InvokeInstallation = {
  root: string;
  /** Absolute path of the SQLite file, or the literal "external database". */
  database: string;
  /** Opaque id of that database; the reset passes it back so it only runs against the database that was shown. */
  databaseId: string;
  /** Environment variable that selects the database, if any. */
  databaseSetBy: string | null;
  /** Whether `root` is the launcher's install dir. */
  isInstallDir: boolean;
};

export type AccountsListing = { accounts: InvokeAccount[]; installation: InvokeInstallation };

/**
 * Outcome of an account operation. `not-supported` means the installed Invoke version lacks the CLI tool, `target-changed` that the configured database is no longer the one that was listed.
 */
export type AccountsResult<T> =
  | { ok: true; value: T }
  | { ok: false; reason: 'not-supported' | 'error' | 'target-changed'; message: string };

/**
 * Accounts API. Main process handles these events, renderer process invokes them.
 */
type AccountsIpcEvents = Namespaced<
  'accounts',
  {
    list: (installDir: string) => AccountsResult<AccountsListing>;
    'set-password': (installDir: string, email: string, password: string, databaseId: string) => AccountsResult<null>;
  }
>;

/**
 * Intersection of all the events that the renderer can invoke and main process can handle.
 */
export type IpcEvents = MainProcessIpcEvents &
  InstallProcessIpcEvents &
  InvokeProcessIpcEvents &
  UtilIpcEvents &
  TerminalIpcEvents &
  AccountsIpcEvents &
  StoreIpcEvents;

/**
 * Store events. Main process emits these events, renderer process listens to them.
 */
type StoreIpcRendererEvents = Namespaced<
  'store',
  {
    changed: [StoreData | undefined];
  }
>;

/**
 * Terminal events. Main process emits these events, renderer process listens to them.
 */
type TerminalIpcRendererEvents = Namespaced<
  'terminal',
  {
    output: [string, string];
    exited: [string, number];
  }
>;

/**
 * Main process events. Main process emits these events, renderer process listens to them.
 */
type MainProcessIpcRendererEvents = Namespaced<
  'main-process',
  {
    status: [WithTimestamp<MainProcessStatus>];
  }
>;

/**
 * Install process events. Main process emits these events, renderer process listens to them.
 */
type InstallProcessIpcRendererEvents = Namespaced<
  'install-process',
  {
    status: [WithTimestamp<InstallProcessStatus>];
    log: [WithTimestamp<LogEntry>];
    'raw-output': [string];
  }
>;

/**
 * Invoke process events. Main process emits these events, renderer process listens to them.
 */
type InvokeProcessIpcRendererEvents = Namespaced<
  'invoke-process',
  {
    status: [WithTimestamp<InvokeProcessStatus>];
    log: [WithTimestamp<LogEntry>];
    'clear-logs': [];
    'raw-output': [string];
  }
>;

/**
 * Dev events. Main process emits these events, renderer process listens to them.
 */
type DevIpcRendererEvents = Namespaced<
  'dev',
  {
    'console-log': [unknown];
  }
>;

/**
 * Intersection of all the events emitted by main process that the renderer can listen to.
 */
export type IpcRendererEvents = TerminalIpcRendererEvents &
  MainProcessIpcRendererEvents &
  InstallProcessIpcRendererEvents &
  InvokeProcessIpcRendererEvents &
  DevIpcRendererEvents &
  StoreIpcRendererEvents;
