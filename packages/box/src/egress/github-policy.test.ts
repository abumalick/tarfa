import { describe, expect, it } from 'vitest';
import { githubDenial, policyNeedsBody } from './github-policy';

const json = (v: unknown) => Buffer.from(JSON.stringify(v));

describe('githubDenial', () => {
  it.each([
    ['PUT', '/repos/acme-org/acme-app/pulls/12/merge', 'merging a pull request'],
    ['PUT', '/repos/acme-org/acme-app/pulls/12/merge/', 'merging a pull request'],
    ['PUT', '//repos/Acme-Org/acme-app/PULLS/12/merge?x=1', 'merging a pull request'],
    ['PUT', '/repos/acme-org/acme-app/pulls/12/%6derge', 'merging a pull request'],
    ['POST', '/repos/acme-org/acme-app/merges', 'merging a branch'],
    ['POST', '/repos/acme-org/acme-app/actions/runs/99/pending_deployments', 'approving a deployment'],
    ['POST', '/repos/acme-org/acme-app/actions/runs/99/deployment_protection_rule', 'approving a deployment'],
    ['POST', '/repos/acme-org/acme-app/actions/workflows/deploy.yml/dispatches', 'dispatching a workflow'],
    ['POST', '/repos/acme-org/acme-app/dispatches', 'dispatching a workflow'],
    ['POST', '/repos/acme-org/acme-app/pulls/12/merge', 'merging a pull request'],
    ['POST', '/repos/acme-org/acme-app/actions/runs/99/approve', "approving a fork's workflow run"],
    ['PUT', '/repositories/123/pulls/12/merge', 'merging a pull request'],
    ['POST', '/repositories/123/merges', 'merging a branch'],
    ['POST', '/repositories/123/actions/runs/9/pending_deployments', 'approving a deployment'],
    ['POST', '/repositories/123/dispatches', 'dispatching a workflow'],
    ['PUT', '/repos/acme-org/acme-app/pulls/12/x/../merge', 'a path the broker does not route'],
    ['PUT', '/repos/acme-org/acme-app/pulls/12/merge;x', 'a path the broker does not route'],
    ['PUT', '/repos/acme-org/acme-app/pulls/12/./merge', 'a path the broker does not route'],
    ['PUT', '/repos/acme-org/acme-app/pulls/12/%2e%2e/merge', 'a path the broker does not route'],
    ['GET', '/graphql?query=mutation%20%7B%20mergePullRequest(input%3A%7B%7D)%20%7B%20clientMutationId%20%7D%20%7D', 'the mutation mergePullRequest'],
    ['POST', '/repos/acme-org/acme-app/pulls/12/reviews?event=APPROVE', 'approving a review'],
  ])('refuses %s %s', (method, path, what) => {
    expect(githubDenial('api.github.com', method, path)).toBe(what);
  });

  it('lets the work of a developer through', () => {
    for (const [method, path] of [
      ['GET', '/repos/acme-org/acme-app/pulls/12'],
      ['POST', '/repos/acme-org/acme-app/pulls'],
      ['POST', '/repos/acme-org/acme-app/issues/12/comments'],
      ['GET', '/repos/acme-org/acme-app/pulls/12/merge'],
      ['GET', '/repos/acme-org/acme-app/actions/runs/99'],
    ]) expect(githubDenial('api.github.com', method!, path!), path).toBeUndefined();
    expect(githubDenial('github.com', 'PUT', '/repos/acme-org/acme-app/pulls/12/merge')).toBeUndefined();
  });

  it('refuses a review that approves, however the event is written, and lets a comment review through', () => {
    const path = '/repos/acme-org/acme-app/pulls/12/reviews';
    expect(policyNeedsBody('api.github.com', 'POST', path)).toBe(true);
    expect(githubDenial('api.github.com', 'POST', path, json({ event: 'APPROVE' }))).toBe('approving a review');
    expect(githubDenial('api.github.com', 'POST', path, Buffer.from('{"event":"\\u0041PPROVE"}'))).toBe('approving a review');
    expect(githubDenial('api.github.com', 'POST', `${path}/5/events`, json({ event: 'approve' }))).toBe('approving a review');
    expect(githubDenial('api.github.com', 'POST', path, json({ event: 'COMMENT', body: 'looks fine' }))).toBeUndefined();
    expect(githubDenial('api.github.com', 'POST', path, json({ event: 'COMMENT', body: 'I cannot approve this yet. APPROVE later.' }))).toBeUndefined();
    expect(policyNeedsBody('api.github.com', 'POST', '/repositories/123/pulls/12/reviews')).toBe(true);
    expect(githubDenial('api.github.com', 'POST', '/repositories/123/pulls/12/reviews', json({ event: 'APPROVE' }))).toBe('approving a review');
    expect(githubDenial('api.github.com', 'POST', path, Buffer.from('not json'))).toBe('a request the broker cannot read');
  });

  it('refuses the merge, deployment and approving review mutations, batched, aliased or in variables', () => {
    const gql = (body: unknown) => githubDenial('api.github.com', 'POST', '/graphql', json(body));
    expect(gql({ query: 'mutation { m: mergePullRequest(input: {pullRequestId: "x"}) { clientMutationId } }' })).toBe('the mutation mergePullRequest');
    expect(gql([{ query: 'query { viewer { login } }' }, { query: 'mutation { enablePullRequestAutoMerge(input: {}) { clientMutationId } }' }])).toBe('the mutation enablePullRequestAutoMerge');
    expect(gql({ query: 'mutation { approveDeployments(input: {}) { clientMutationId } }' })).toBe('the mutation approveDeployments');
    expect(gql({ query: 'mutation($e: PullRequestReviewEvent!) { addPullRequestReview(input: {event: $e}) { clientMutationId } }', variables: { e: 'APPROVE' } })).toBe('approving a review');
    expect(gql({ query: 'mutation { submitPullRequestReview(input: {event: APPROVE}) { clientMutationId } }' })).toBe('approving a review');
    expect(gql({ query: 'mutation { addPullRequestReview(input: {event: COMMENT, body: "nit"}) { clientMutationId } }' })).toBeUndefined();
    expect(gql({ query: 'query { repository(owner: "acme-org", name: "acme-app") { pullRequests(first: 5) { nodes { title } } } }' })).toBeUndefined();
    expect(gql({ query: 'mutation { createPullRequest(input: {}) { clientMutationId } }' })).toBeUndefined();
    expect(gql({ query: 'mutation($b: String!) { addPullRequestReview(input: {event: COMMENT, body: $b}) { clientMutationId } }', variables: { b: 'I approve of the approach, mergePullRequest later' } })).toBeUndefined();
    expect(gql({ query: 'mutation { addPullRequestReview(input: {event: COMMENT, body: "approve"}) { clientMutationId } }' })).toBeUndefined();
    expect(gql({ id: 'persisted-hash' })).toBe('a request the broker cannot read');
  });
});
