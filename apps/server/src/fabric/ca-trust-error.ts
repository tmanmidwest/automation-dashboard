/**
 * Turn the raw error an agent sends back from a failed SSH CA trust install into words an
 * operator can act on. The agent validates sshd_config with `sshd -t` and reverts on failure,
 * so the raw text is usually an sshd message that doesn't say what to do.
 */
export function friendlyCaTrustError(raw: string | null | undefined, os: string | null | undefined): string {
  const err = (raw ?? '').trim();
  const isMac = (os ?? '').toLowerCase() === 'darwin';
  // sshd has never been started on this box, so it has no host keys yet. On macOS that means
  // Remote Login (System Settings → General → Sharing) has never been turned on.
  if (/no hostkeys available/i.test(err)) {
    return isMac
      ? 'SSH (Remote Login) is off on this Mac, so there is nothing to trust yet. Turn on System Settings → General → Sharing → Remote Login, then click the shield again.'
      : 'SSH is not set up on this machine (it has no SSH host keys). Install or start the SSH server, then click the shield again.';
  }
  if (/read \/etc\/ssh\/sshd_config|no such file/i.test(err)) {
    return isMac
      ? 'This Mac has no SSH server config. Turn on System Settings → General → Sharing → Remote Login, then click the shield again.'
      : 'This machine has no SSH server config (sshd_config). Install the SSH server, then click the shield again.';
  }
  return err ? `SSH CA trust failed: ${err}` : 'SSH CA trust failed on this machine.';
}
