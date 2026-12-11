# Release setup

What a person with access to the organization's GitHub and npm does once, for
`.github/workflows/release.yml` to publish. The workflow mirrors the one in
`code-sherpas/pharos-tokens`, whose `docs/release-setup.md` explains the reasons at length.

## 1. The repository (done on 2026-12-08)

```sh
gh repo create code-sherpas/event-exchange --public \
  --description "Events between applications, without a broker: record in the same transaction, deliver in order, keep a copy that converges." \
  --source . --remote origin
```

Then, in its settings: allow auto-merge off, merge queue on through the ruleset below.

### The ruleset of `main`

The same as `identity-web-service`'s «Protect main branch»: the merge queue, the one required
check `quality_checks` from GitHub Actions, every review thread resolved, no deletion, no
creation and no force-push, with the organization admins as the only bypass.

```sh
gh api -X POST repos/code-sherpas/event-exchange/rulesets --input - <<'JSON'
{
  "name": "Protect main branch",
  "target": "branch",
  "enforcement": "active",
  "conditions": { "ref_name": { "include": ["~DEFAULT_BRANCH"], "exclude": [] } },
  "bypass_actors": [{ "actor_id": null, "actor_type": "OrganizationAdmin", "bypass_mode": "always" }],
  "rules": [
    { "type": "deletion" },
    { "type": "non_fast_forward" },
    { "type": "creation" },
    {
      "type": "required_status_checks",
      "parameters": {
        "do_not_enforce_on_create": false,
        "strict_required_status_checks_policy": false,
        "required_status_checks": [{ "context": "quality_checks", "integration_id": 15368 }]
      }
    },
    {
      "type": "merge_queue",
      "parameters": {
        "check_response_timeout_minutes": 60,
        "grouping_strategy": "HEADGREEN",
        "max_entries_to_build": 2,
        "max_entries_to_merge": 5,
        "merge_method": "REBASE",
        "min_entries_to_merge": 1,
        "min_entries_to_merge_wait_minutes": 5
      }
    },
    {
      "type": "pull_request",
      "parameters": {
        "allowed_merge_methods": ["merge", "squash", "rebase"],
        "dismiss_stale_reviews_on_push": false,
        "require_code_owner_review": false,
        "require_last_push_approval": false,
        "required_approving_review_count": 0,
        "required_review_thread_resolution": true
      }
    }
  ]
}
JSON
```

## 2. The release app

The organization's release GitHub App, `code-sherpas-releases`, is installed for every
repository of the organization. `release.yml` names it by its client id,
`Iv23lieM49a0M6cNMdHW`, as `pharos-react` does: a public identifier, not a credential. Its
private key is the organization secret `RELEASE_APP_PRIVATE_KEY`, which every repository
already sees: there is nothing to add here. It is what lets the «Version packages» pull
request run the checks the merge queue needs.

## 3. npm

The four packages are published under the `@code-sherpas` scope with Trusted Publishing: no
token is stored anywhere.

1. **First publish of each package.** npm lets a trusted publisher be configured only on a
   package that already exists, so each one is published once by hand, by an owner of the
   `@code-sherpas` organization on npm, from a clean checkout of `main`:

   ```sh
   pnpm install --frozen-lockfile && pnpm build
   for package in event-exchange event-exchange-postgres event-exchange-oauth2 event-exchange-heartbeat; do
     (cd packages/$package && pnpm publish --access public --no-git-checks)
   done
   ```

   This publishes `0.0.0`. A package added later — `event-exchange-heartbeat`, on 2026-12-11 —
   is published once the same way, on its own (`cd packages/event-exchange-heartbeat && pnpm
publish --access public --no-git-checks`), before merging the «Version packages» pull request
   that first includes it. Check first whether npm has started accepting a trusted publisher
   for a package that does not exist yet; if it has, skip this step.

2. **Trusted publisher of each package**, at
   `https://www.npmjs.com/package/@code-sherpas/<package>/access`: «Add trusted publisher» →
   GitHub Actions, organization `code-sherpas`, repository `event-exchange`, workflow
   `release.yml`, no environment.

## 4. Check

Merge a pull request with a changeset. The release workflow opens «chore: version packages»,
authored by the release app, and the checks run on it. Merging it publishes the new versions,
each with a provenance attestation: `npm view @code-sherpas/event-exchange --json | jq .dist.attestations`.
