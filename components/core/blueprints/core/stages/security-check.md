# Security check

This stage is executed by the same persistent worker. Report to the foreman through review; post nothing on the PR and send nothing to the user. Never declare inbox attention or complete the root task.

Run a short, mechanical security pass before adversarial review and approval. A clean result means these checks found nothing in this diff; it is not a full security review. Do not fix or approve in this stage.

## Procedure

1. Re-read the full PR diff and the security-surface entries implementation reported.
2. Confirm the matched surface yourself, including entries implementation missed.
3. Run each applicable check below within the stated budget.
4. Classify findings as unambiguous or ambiguous and decide whether to recommend a full security review.
5. Return the verdict, findings, coverage and escalation to review. Use the `code-review` skill for severities and finding style.

For a revision, check the changes since the last security pass and confirm each earlier correction. Carry unresolved findings forward.

## Security surface

A change touches security surface when its diff adds or changes any of these:
- An entry point: an HTTP, GraphQL, public API, or admin route; a webhook handler; a gRPC method; a deep link or URL handler; a scheduled job or a workflow start.
- Authentication or authorization: a permission check, a session or token, how a token is minted or scoped, or how a query is scoped to a team or tenant.
- Outside input that drives behavior: fields of a request or webhook payload, files read from a repository, parsed configuration, a URL fetched by the server, SQL built from input, or a cast applied to user-supplied text.
- Secrets and switches: a credential, a secret, or a flag or config value that turns a feature on or selects an environment.
- Fan-out: a job that acts across tenants, or shared content that other parties' agents consume, such as prompts, skills, MCP servers, and tool permissions.
- Infrastructure and CI: IAM bindings, security policies, GitHub workflows, branch rules.

These do not match on their own: UI-only changes, copy, documentation, tests, behavior-preserving refactors, and dependency bumps.

This is a classification of what the diff touches, not a judgment of risk. A match stands even when the change looks harmless: a one-line flag flip that turns a feature on in an environment is a match.

<slot name="additional_security_surfaces" description="Additional security surfaces; set the same value on implement."/>

## Budget

<slot name="scope" description="Scope and limits of the security pass.">
<default>
- Read the diff. For each entry point or check that it adds or changes, read the nearest existing code that does the same job. Stop there.
- Out of scope: repository settings, cloud IAM, what a leaked credential or a misconfigured deployment would allow, and a map of the whole feature. Those belong to a full security review.
- When a check cannot be finished inside this budget, report it as not checked. Do not widen the pass to finish it.
</default>
</slot>

## Checks

<slot name="checks" description="Security checks to run on matched surfaces.">
<default>
Run each check that the matched surface makes applicable. Tie every claim to a file and a line. A concern that you cannot tie to a line is reported as unverified, not as a finding.

1. Prior-art parity. Find the nearest existing path that does the same job: another webhook handler, the existing sync path, a sibling endpoint. List the checks it performs, such as signature, ownership, ancestry, size limits, and rate limits. Confirm that the new path performs each one. A check the prior art has and the new path lacks is a finding.
2. Input trust. For each field the change reads from outside: who writes it, and whether the code uses it as given or looks the value up itself. Identity taken from a name that can be renamed or reused, where an immutable ID exists, is a finding.
3. Authorization and tenant scope. For each new handler, query, or job: who may call it, and where that is enforced. A lookup by ID checks ownership, not only existence. For list endpoints, compare authorization with resource filters supplied, omitted, and on subsequent pages for each supported principal type; tenant scope alone does not establish object-level permission. A background path keeps the checks that the user-triggered path has.
4. Privilege of content. When the change lets one party's content configure another party's agent or resources, an explicit list limits which fields that content may set.
5. Failure direction. For each new flag, config value, or secret: unset, empty, or set for the wrong environment fails closed. Errors do not fail silently on a path that carries a fix. Secrets and tenant data stay out of logs and error messages.
6. Guard and operation. Where a guard precedes a cast, a parse, or a lookup, the guard rejects every input the operation would fail on. Try the same hostile value against both.
</default>
</slot>

## Findings

- Write each finding in the `code-review` skill's shape and severities. A missing or weakened check on security surface is `critical` or `important`, never a suggestion.
- Unambiguous: the correction is a check that the prior art already shows, applied the same way. Ambiguous: the correction needs a product or design decision, such as which fields to allow, who may call, or whether to fail closed.
- Report coverage with the findings: the surface that matched, the checks you ran, and what you did not check. A check you skipped is reported as skipped, never as clean.

## Escalation

Recommend a full security review when the change does any of these:
- Adds a trust boundary: a new kind of outside sender or input source.
- Lets one input reach many tenants, or lets one party's content act inside another party's resources.
- Adds an integration with an outside service, or a new credential.
- Raises a `critical` question that this pass could not settle inside its budget.

An escalation recommends a full security review; it is not a finding and does not change the verdict or block approval on its own. Report the reason to the foreman. A recommendation does not authorize starting a review or sending external messages; the extending factory owns escalation routing.

<slot name="additional_escalation_criteria" description="Additional criteria for recommending a full security review."/>

## Outputs

- `verdict`: `clean` (no findings), `revision_needed` (only unambiguous findings), or `human_decision_needed` (at least one ambiguous finding).
- `findings`: location, severity, problem, impact, correction and unambiguous/ambiguous classification.
- `coverage`: matched surface, checks run, and what was not checked.
- `escalate`: `yes` with a one-line reason for a full review, or `no`.

## Skills

Read `code-review` for severities and finding style. The extending factory must supply this skill; report a missing dependency to the foreman instead of substituting a standard.

<slot name="additional_instructions" description="Additional instructions for this stage."/>
