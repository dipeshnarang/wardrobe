export function parseGitHubRepository(remoteUrl: string): string | null {
  const trimmed = remoteUrl.trim().replace(/\.git$/, "");
  const ssh = /^git@github\.com:([^/\s]+)\/([^/\s]+)$/.exec(trimmed);
  if (ssh) return `${ssh[1]}/${ssh[2]}`;
  const https = /^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+)$/.exec(trimmed);
  if (https) return `${https[1]}/${https[2]}`;
  return null;
}

export function repositoryAllowed(identity: string | null, allowlist: string[]): boolean {
  if (!identity) return false;
  return allowlist.some((entry) => entry.toLowerCase() === identity.toLowerCase());
}
