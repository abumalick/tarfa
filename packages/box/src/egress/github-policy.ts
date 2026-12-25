/**
 * What the GitHub broker refuses whatever the role's token may do: approving a review, merging,
 * approving a deployment, dispatching a workflow. A backstop, not the boundary: the token's own
 * permissions and the repository's rules are.
 */

/** The body this request must be read whole for, to decide it (a review event, a GraphQL document). */
export function policyNeedsBody(host: string, method: string, path: string): boolean {
  if (host !== 'api.github.com' || method !== 'POST') return false;
  const p = normalize(path);
  return p === '/graphql' || REVIEW_SUBMIT.test(p);
}

const REPO = '/repos/[^/]+/[^/]+';
const REVIEW_SUBMIT = new RegExp(`^${REPO}/pulls/\\d+/reviews(/\\d+/events)?$`);
const DENIED_ROUTES: { method: string; path: RegExp; what: string }[] = [
  { method: 'PUT', path: new RegExp(`^${REPO}/pulls/\\d+/merge$`), what: 'merging a pull request' },
  { method: 'POST', path: new RegExp(`^${REPO}/merges$`), what: 'merging a branch' },
  { method: 'POST', path: new RegExp(`^${REPO}/actions/runs/\\d+/pending_deployments$`), what: 'approving a deployment' },
  { method: 'POST', path: new RegExp(`^${REPO}/actions/runs/\\d+/deployment_protection_rule$`), what: 'approving a deployment' },
  { method: 'POST', path: new RegExp(`^${REPO}/actions/workflows/[^/]+/dispatches$`), what: 'dispatching a workflow' },
  { method: 'POST', path: new RegExp(`^${REPO}/dispatches$`), what: 'dispatching a workflow' },
];
const DENIED_MUTATIONS = /\b(mergePullRequest|enablePullRequestAutoMerge|enqueuePullRequest|mergeBranch|approveDeployments)\b/;
const REVIEW_MUTATIONS = /\b(addPullRequestReview|submitPullRequestReview)\b/;

/** The path as GitHub routes it: no query, percent-decoded, lower case, single slashes, no trailing one. */
function normalize(path: string): string {
  let p = path.split('?')[0]!;
  try {
    p = decodeURIComponent(p);
  } catch {
    // A path that does not decode is matched as sent.
  }
  return p.toLowerCase().replace(/\/{2,}/g, '/').replace(/(.)\/$/, '$1');
}

/** Every string in a parsed JSON value, escapes already decoded. */
function strings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const v of value) strings(v, out);
  else if (typeof value === 'object' && value !== null) for (const v of Object.values(value)) strings(v, out);
  return out;
}

function parsed(body: Buffer): unknown {
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    return undefined;
  }
}

/** Why the broker refuses this request, or undefined. `body` is given when policyNeedsBody said so. */
export function githubDenial(host: string, method: string, path: string, body?: Buffer): string | undefined {
  if (host !== 'api.github.com') return undefined;
  const p = normalize(path);
  for (const route of DENIED_ROUTES) if (route.method === method && route.path.test(p)) return route.what;
  if (!policyNeedsBody(host, method, path)) return undefined;
  const json = body === undefined ? undefined : parsed(body);
  if (json === undefined) return 'a request the broker cannot read';
  const all = strings(json);
  const approves = all.some((s) => /\bAPPROVE\b/i.test(s));
  if (p !== '/graphql') return approves ? 'approving a review' : undefined;
  // Batched documents, aliases and fragments still name the field; an APPROVE in the document or
  // in its variables makes a review submit an approval.
  const text = all.join('\n');
  if (DENIED_MUTATIONS.test(text)) return `the mutation ${DENIED_MUTATIONS.exec(text)![1]}`;
  if (REVIEW_MUTATIONS.test(text) && approves) return 'approving a review';
  return undefined;
}
