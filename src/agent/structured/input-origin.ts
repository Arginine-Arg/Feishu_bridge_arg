export const BRIDGE_CODEX_INPUT_PREFIX = 'arg-bridge-';
export const TERMINAL_RECOVERY_INPUT_PREFIX = 'arg-bridge-recovery-terminal-';

export function isTerminalInput(clientId: unknown): boolean {
  return typeof clientId !== 'string' || clientId.startsWith(TERMINAL_RECOVERY_INPUT_PREFIX) ||
    (!clientId.startsWith(BRIDGE_CODEX_INPUT_PREFIX) && !clientId.startsWith('om_'));
}
