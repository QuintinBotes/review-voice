/**
 * The one GitHub API root this installation talks to, and the web host that
 * goes with it (docs/adr/0002, amended for #545).
 *
 * It comes from `GITHUB_API_URL` and nowhere else: the Actions runner sets it
 * (and a step cannot override a `GITHUB_*` variable), and locally the operator
 * sets it. Nothing from a pull request or the repository under review can.
 * Unset, it is `https://api.github.com`, as before.
 */
export function apiBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const value = env['GITHUB_API_URL'];
  if (value === undefined || value === '') return 'https://api.github.com';
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('GITHUB_API_URL is not a URL.');
  }
  // The token is sent here: https only, with no credentials, query or fragment.
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    throw new Error(`GITHUB_API_URL must be a plain https URL such as https://ghe.example.com/api/v3.`);
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

/**
 * The web host for that API root: `github.com` for api.github.com, `<host>`
 * for Enterprise Server's `https://<host>/api/v3`, and `<sub>.ghe.com` for
 * `https://api.<sub>.ghe.com`.
 */
export function webHost(baseUrl: string = apiBaseUrl()): string {
  const url = new URL(baseUrl);
  if (url.hostname === 'api.github.com') return 'github.com';
  if (/^api\.[^.]+\.ghe\.com$/.test(url.hostname)) return url.host.slice('api.'.length);
  return url.host;
}

/** The host and owner/repo of a git remote URL, or null when it names neither. */
function parseRemote(url: string): { host: string; repository: string } | null {
  let authority: string;
  let path: string;
  if (url.includes('://')) {
    const remote = URL.parse(url);
    if (!remote || !['https:', 'http:', 'git:', 'ssh:'].includes(remote.protocol) || remote.search || remote.hash) return null;
    authority = remote.host;
    path = remote.pathname.slice(1);
  } else {
    const scp = /^(?:[\w.-]+@)?([\w.-]+):(.+)$/.exec(url);
    if (!scp) return null;
    authority = scp[1]!;
    path = scp[2]!;
  }
  const repository = /^([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(path)?.[1];
  return repository === undefined ? null : { host: authority.toLowerCase(), repository };
}

/** owner/repo of a git remote URL on that web host, or null. */
export function remoteRepository(url: string, host: string = webHost()): string | null {
  const remote = parseRemote(url);
  return remote?.host === host.toLowerCase() ? remote.repository : null;
}

/**
 * Why a remote on another host than the configured API's names no repository,
 * and the setting that would, or null when the remote is not on another host
 * (#620). `--repository` alone would send the token for this host to a
 * repository that lives on the other one.
 */
export function otherHostProblem(url: string, baseUrl: string = apiBaseUrl()): string | null {
  const remote = parseRemote(url);
  if (remote === null || remote.host === webHost(baseUrl).toLowerCase()) return null;
  // An ssh port is not the web host's.
  const host = url.startsWith('ssh://') ? remote.host.replace(/:\d+$/, '') : remote.host;
  const start = `origin is on ${host}, but GitHub requests go to ${baseUrl}.`;
  if (host === 'github.com') return `${start} Unset GITHUB_API_URL to review pull requests there.`;
  const api = /^[^.]+\.ghe\.com$/.test(host) ? `https://api.${host}` : `https://${host}/api/v3`;
  return `${start} If that is a GitHub Enterprise host, set GITHUB_API_URL=${api} to review pull requests there. Otherwise pass --repository <owner/repo>.`;
}
