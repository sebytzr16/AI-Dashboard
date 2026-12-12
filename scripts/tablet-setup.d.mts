export function adbArgs(serial: string, ...command: string[]): string[];
export function chromeNewTabUrl(page: string): string;
export function chromeInvitationCommand(origin: string, secret: string): {
  id: number; method: string; params: { expression: string };
};
export function connectedDevice(output: string, usbSerial?: string): string;
export function withChromeForward<T>(adb: (...args: string[]) => Promise<string>, serial: string,
  signal: AbortSignal, action: () => Promise<T>): Promise<T>;
