const linuxDisplayVariables = [
  'DISPLAY',
  'XAUTHORITY',
  'XDG_RUNTIME_DIR',
  'DBUS_SESSION_BUS_ADDRESS',
] as const;

export function linuxDisplayEnvironment(
  platform = process.platform,
  env = process.env,
): Record<string, string> {
  const display: Record<string, string> = {};
  if (platform === 'linux') {
    // With no WAYLAND_DISPLAY, Gecko selects X11 in a headed context.
    for (const name of linuxDisplayVariables) {
      if (env[name]) {
        display[name] = env[name];
      }
    }
  }
  return display;
}

export function supportsDesktopStart(platform: NodeJS.Platform) {
  return platform === 'darwin' || platform === 'linux';
}

export const LINUX_DISPLAY_HINT =
  'Start Stelz in the logged-in desktop session. Check DISPLAY and XAUTHORITY.';

export function isLinuxDisplayError(error: unknown) {
  return (
    process.platform === 'linux' &&
    error instanceof Error &&
    /(?:cannot open display:|no DISPLAY environment variable specified|Failed to init Gtk, missing display\?|Authorization required, but no authorization protocol specified|Invalid MIT-MAGIC-COOKIE-1 key)/i.test(
      error.message,
    )
  );
}
