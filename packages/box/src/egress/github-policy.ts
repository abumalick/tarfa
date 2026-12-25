/**
 * What the GitHub broker refuses whatever the role's token may do: approving a review, merging,
 * approving a deployment or a fork's workflow run, dispatching a workflow. A backstop, not the
 * boundary: the token's own permissions and the repository's rules are.
 */

/** Every repository route also answers under `/repositories/<id>`. */
const REPO = '/(?:repos/[^/]+/[^/]+|repositories/\\d+)';
const REVIEW_SUBMIT = new RegExp(`^${REPO}/pulls/\\d+/reviews(/\\d+/events)?$`);
const DENIED_ROUTES: { methods: 'any-write' | string; path: RegExp; what: string }[] = [
  { methods: 'any-write', path: new RegExp(`^${REPO}/pulls/\\d+/merge$`), what: 'merging a pull request' },
  { methods: 'POST', path: new RegExp(`^${REPO}/merges$`), what: 'merging a branch' },
  { methods: 'POST', path: new RegExp(`^${REPO}/actions/runs/\\d+/pending_deployments$`), what: 'approving a deployment' },
  { methods: 'POST', path: new RegExp(`^${REPO}/actions/runs/\\d+/deployment_protection_rule$`), what: 'approving a deployment' },
  { methods: 'POST', path: new RegExp(`^${REPO}/actions/runs/\\d+/approve$`), what: "approving a fork's workflow run" },
  { methods: 'POST', path: new RegExp(`^${REPO}/actions/workflows/[^/]+/dispatches$`), what: 'dispatching a workflow' },
  { methods: 'POST', path: new RegExp(`^${REPO}/dispatches$`), what: 'dispatching a workflow' },
];
const DENIED_MUTATIONS = /\b(mergePullRequest|enablePullRequestAutoMerge|enqueuePullRequest|mergeBranch|approveDeployments)\b/;
const REVIEW_MUTATIONS = /\b(addPullRequestReview|submitPullRequestReview)\b/;
/** The enum value in a GraphQL document: case-sensitive, as GraphQL is. */
const APPROVE_ENUM = /\bAPPROVE\b/;

interface Target {
  path: string;
  /** The query string's values, decoded. */
  query: string[];
}

/**
 * The path as GitHub routes it: percent-decoded, lower case, single slashes, no trailing one; or
 * undefined for a form the broker will not guess at (dot segments, `;`, a backslash).
 */
function target(raw: string): Target | undefined {
  const at = raw.indexOf('?');
  let path = at < 0 ? raw : raw.slice(0, at);
  const query = at < 0 ? [] : [...new URLSearchParams(raw.slice(at + 1)).entries()].flat();
  try {
    path = decodeURIComponent(path);
  } catch {
    return undefined;
  }
  if (/[;\\]/.test(path) || path.split('/').some((s) => s === '.' || s === '..')) return undefined;
  return { path: path.toLowerCase().replace(/\/{2,}/g, '/').replace(/(.)\/$/, '$1'), query };
}

/** The body this request must be read whole for, to decide it (a review event, a GraphQL document). */
export function policyNeedsBody(host: string, method: string, path: string): boolean {
  if (host !== 'api.github.com' || method !== 'POST') return false;
  const t = target(path);
  return t !== undefined && (t.path === '/graphql' || REVIEW_SUBMIT.test(t.path));
}

function parsed(body: Buffer): unknown {
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    return undefined;
  }
}

/** Every string in a parsed JSON value, escapes already decoded. */
function strings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const v of value) strings(v, out);
  else if (typeof value === 'object' && value !== null) for (const v of Object.values(value)) strings(v, out);
  return out;
}

const isApprove = (s: unknown) => typeof s === 'string' && s.trim().toUpperCase() === 'APPROVE';

/** Why the GraphQL documents (from a body or a query string) are refused, or undefined. */
function graphqlDenial(queries: string[], variables: string[]): string | undefined {
  const text = queries.join('\n');
  const mutation = DENIED_MUTATIONS.exec(text);
  if (mutation) return `the mutation ${mutation[1]}`;
  if (REVIEW_MUTATIONS.test(text) && (APPROVE_ENUM.test(text) || variables.some((v) => v === 'APPROVE'))) return 'approving a review';
  return undefined;
}

/** Why the broker refuses this request, or undefined. `body` is given when policyNeedsBody said so. */
export function githubDenial(host: string, method: string, path: string, body?: Buffer): string | undefined {
  if (host !== 'api.github.com') return undefined;
  const t = target(path);
  if (!t) return 'a path the broker does not route';
  for (const route of DENIED_ROUTES) {
    const applies = route.methods === 'any-write' ? method !== 'GET' && method !== 'HEAD' : route.methods === method;
    if (applies && route.path.test(t.path)) return route.what;
  }
  if (t.path === '/graphql') {
    const fromQuery = graphqlDenial(t.query, t.query);
    if (fromQuery) return fromQuery;
  }
  if (REVIEW_SUBMIT.test(t.path) && t.query.some(isApprove)) return 'approving a review';
  if (!policyNeedsBody(host, method, path)) return undefined;
  const json = body === undefined ? undefined : parsed(body);
  if (json === undefined || json === null || typeof json !== 'object') return 'a request the broker cannot read';
  if (t.path !== '/graphql') return isApprove((json as { event?: unknown }).event) ? 'approving a review' : undefined;
  const docs = (Array.isArray(json) ? json : [json]) as { query?: unknown; variables?: unknown }[];
  if (!docs.every((d) => typeof d === 'object' && d !== null && typeof d.query === 'string')) return 'a request the broker cannot read';
  return graphqlDenial(
    docs.map((d) => d.query as string),
    docs.flatMap((d) => strings(d.variables)),
  );
}
