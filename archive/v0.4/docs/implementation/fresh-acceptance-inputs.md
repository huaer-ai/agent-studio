# Fresh acceptance: explicit inputs and evidence boundaries

> Current launcher/browser contract. Historical deployment reports and their old
> no-config Ollama commands are not instructions for this version. Commands below
> are operator examples, **not commands executed during this implementation**.

## Current evidence status

This change supplies isolated guardrail regressions, not a live acceptance run.
The following remain **not performed**:

- A public HTTPS model request, including real DNS/TLS, credentials, protocol,
  tool calling, streamed responses, cancellation, quotas and endpoint reachability.
- A newly deployed fresh-browser run or a real remote model → code edit → test
  execution observed outside the product RPC path.
- Installation or execution of a genuine coding CLI/ACP adapter, its real provider
  credentials, its model turn, and its remote workspace editing/test behavior.
- Full product acceptance combining the above. Offline ACP peers, synthetic RPC
  responses, unit tests and loopback endpoints cannot close these gaps.

The browser driver does not invoke an external coding CLI. Its report always has
`full_product_acceptance: false`, even after successful model-independent checks.

## 1. Public HTTPS model inputs

The operator must supply all of these, explicitly:

| Input | Requirement |
| --- | --- |
| Endpoint | Actual operator-approved public HTTPS base URL for an OpenAI-completions-compatible model service; no userinfo, query, fragment, private literal address or local hostname. A syntactically valid URL is not a connectivity/TLS proof. |
| Provider/model | A `studio-model-*` provider ID and the exact model ID offered by that service. No model, endpoint, local daemon or credential is inferred. |
| Protocol/capabilities | `openai-completions`; text input, no reasoning setting in this scoped launcher; actual tool/stream compatibility still requires live verification. |
| Limits | Service-compatible context/max-token limits, timeouts, access/quota and an explicitly approved test budget. |
| Credential | API key supplied through an explicitly named environment variable, mapped to a `STUDIO_MODEL_*` vault reference. Never put keys in argv, endpoint URLs, checked-in JSON, logs or reports. |
| Isolated root | An explicitly selected fresh root beneath the repository's `.preview` tree; never the protected existing `agent-studio` root or a symlink into another installation. |
| Fresh runtime | Separately prepared/running fresh DSH and fresh Coder instance, their verified readiness/manifest inputs, and explicit authorization to exercise them. Configuration does not start them. |

Example **non-secret** configuration (replace both the deliberately unreachable
`.invalid` hostname and `OPERATOR_MODEL_ID` before any authorized apply):

```json
{
  "version": 1,
  "provider": "studio-model-acceptance",
  "model": "OPERATOR_MODEL_ID",
  "route": {
    "apiKeyEnv": "STUDIO_MODEL_ACCEPTANCE",
    "displayName": "Operator-approved HTTPS model",
    "api": "openai-completions",
    "baseURL": "https://api.example.invalid/v1",
    "models": [{
      "id": "OPERATOR_MODEL_ID",
      "contextWindow": 32768,
      "maxTokens": 4096,
      "input": ["text"],
      "reasoningEfforts": false
    }],
    "timeoutMs": 120000,
    "streamIdleTimeoutMs": 30000
  }
}
```

Unknown/inline credential fields, malformed or secret-bearing URLs, non-HTTPS
public routes and missing selections are rejected with fixed diagnostics. URL
validation does not resolve DNS or make a model request; an approved hostname
must actually resolve to the intended public service during a later live run.

## 2. Explicit preparation, without implicit probes

These examples assume a separately authorized fresh root. Substitute paths; do
not copy an old root blindly. Imports and the default no-argument invocation do
not start services, choose Ollama, create a vault or call a model endpoint. Missing
CLI selection exits nonzero. Mutation commands are dry-runs unless `--apply` is
explicit; `check` and `status` are always read-only, local metadata checks.

```bash
FRESH_ROOT="$PWD/.preview/agent-studio-fresh/dsh"
MODEL_CONFIG="/operator/approved/non-secret-model.json"

# Plans only: no preview import, RPC, endpoint request or file writes.
node scripts/dev/fresh-model.mjs register --root "$FRESH_ROOT" --config "$MODEL_CONFIG"
node scripts/dev/fresh-model.mjs credentials --root "$FRESH_ROOT" --config "$MODEL_CONFIG" --key-env STUDIO_ACCEPTANCE_API_KEY
node scripts/dev/fresh-model.mjs configure --root "$FRESH_ROOT" --config "$MODEL_CONFIG"

# Only after explicit operator authorization: register/preparation, not a start.
node scripts/dev/fresh-model.mjs register --root "$FRESH_ROOT" --config "$MODEL_CONFIG" --apply

# Enter a key without putting its value in shell history or an argv argument.
read -rs -p 'Model API key: ' STUDIO_ACCEPTANCE_API_KEY
printf '\n'
export STUDIO_ACCEPTANCE_API_KEY
node scripts/dev/fresh-model.mjs credentials --root "$FRESH_ROOT" --config "$MODEL_CONFIG" --key-env STUDIO_ACCEPTANCE_API_KEY --apply
unset STUDIO_ACCEPTANCE_API_KEY
```

Credential files are private regular files with no group/other permissions;
symlink/loose-permission files are refused. Replacing an existing key requires
both `--apply` and `--force`; ordinary setup cannot silently replace it. HTTPS
setup refuses a stale loopback authorization file instead of silently deleting
it. Resolve that conflict deliberately in the isolated root.

After the operator separately brings the intended fresh runtime to readiness:

```bash
# This apply authenticates to the fresh DSH and uses model.describe/configure.
# It configures metadata; it does NOT send a model turn or test the provider.
node scripts/dev/fresh-model.mjs configure --root "$FRESH_ROOT" --config "$MODEL_CONFIG" --apply

# Offline checks only; not-ready is a nonzero exit, not a live PASS.
node scripts/dev/fresh-model.mjs check --root "$FRESH_ROOT" --config "$MODEL_CONFIG"
node scripts/dev/fresh-model.mjs status --root "$FRESH_ROOT" --config "$MODEL_CONFIG"
```

Successful configure always writes the authoritative provider/model/endpoint/
credential reference, positive `configured_revision`, positive
`configured_settings_revision`, `configured_route_sha256` and
`configured_config_sha256`, including when an identical route already exists and
local state was missing. Digests come from the complete authoritative `providers`
returned by configure/describe, **not** just the requested route: the route digest
covers the selected provider object, and the configuration digest covers
`{"providers": providers}`. Canonicalization sorts object keys recursively, keeps
array order, emits compact UTF-8 JSON without ASCII-escaping Unicode labels, and
hashes those bytes with SHA-256. Other providers and server-provided route fields
are included. Old state without these fields is not ready; run the explicitly
authorized configure apply again rather than hand-editing evidence. Register
alone cannot establish the revisions/digests. No raw key is printed. A successful
local check reports `live_model_exercised: false`, `network_requests: 0`, and
`acceptance: not-performed`; it cannot establish that the provider works.

## 3. Strict browser scope and independent observation

The default `model-independent` scope fails early if configured model state,
positive model/settings revisions, configuration digests, vault reference or an
independently observable fresh container identity is missing. It never silently
downgrades to RPC-only model readback. The initial live describe must match the
pinned revisions, selected route and full configuration digest. Every actual
request row—initial, implementation correction, independent-test repair and
cancellation—must carry the same positive integer `revision` and exact
provider/model/session identity, even if that corrective turn later fails. A final
live describe **after model/cancellation work and explicit browser draining**
must still match both revisions and both digests before local guard/result
classification. This final authoritative response is the evidence boundary, not
a promise that nobody can change configuration after the response. Changing an HTTPS
endpoint while keeping provider/model names unchanged, changing only the
settings namespace, or changing an unrelated provider fails instead of reusing
an earlier endpoint classification. Reports retain beginning/end verification
and per-request revision attribution.

Independent Docker access must be available on the operator's machine, targeting
only the intended fresh workspace. Required identity evidence includes:

- Full 64-hex container ID; exact inspected container name; `Running: true`.
- Manifest workspace ID and expected-record marker with nonempty workspace ID,
  generation and template version.
- Inspected labels `agent-studio.workspace`, `agent-studio.generation`, and
  `agent-studio.fresh` matching those marker values exactly.
- Container execution as UID 1000 within the new versioned binding root, not an
  arbitrary host/old-workspace shell or self-reported product RPC identity.

The independent model check reads the produced implementation, verifies the
immutable four-test fixture before **and after** execution, executes those tests
outside product RPC, and requires a genuine integer zero exit plus four tests.
Missing observation, changed tests, failed tests or unverifiable identity fails
strict acceptance.

Only when all prerequisite live work is separately approved:

```bash
python3 -B scripts/dev/fresh-browser.py \
  --root "$FRESH_ROOT" \
  --out "$PWD/.preview/agent-studio-fresh/artifacts/browser-UNIQUE-RUN-ID" \
  --live-ready
```

A deliberately narrower smoke must explicitly select `--evidence-scope
browser-only`. It does not execute the model phase, marks the endpoint and model
`not-exercised`, records model/tests/cancellation as unverified, and can return
only the separately named browser-only result. A stale supplied container
identity is not trusted merely because browser-only was selected.

| Result | Meaning; never infer more |
| --- | --- |
| `passed-model-independent` | Public HTTPS model phase plus independent remote checks met this driver's gates; genuine coding CLI/full product acceptance is still unverified. |
| `passed-browser-only` | Explicit browser smoke only; no real model acceptance. |
| `passed-loopback-fixture` | Explicit development loopback evidence only; no public HTTPS acceptance; cancellation is not verified by this fixture-mode path. |
| `startup-failed` / `failed` | Required inputs, identity, observations or checks failed; nonzero exit. Unknown/incomplete results also exit nonzero. |

Reports include the evidence scope, endpoint class, unverified gaps and
`full_product_acceptance: false`; they must not be relabeled a full PASS.

## 4. Optional historical Ollama development mode

There is **no default Ollama dependency**. The former implicit localhost/model
choices are removed. An operator who intentionally wants that development mode
must supply both flags on every launcher command:

```bash
node scripts/dev/fresh-model.mjs check --root "$FRESH_ROOT" \
  --dev-ollama --model OPERATOR_INSTALLED_MODEL_ID
```

Credential/register/configure commands still need their separate explicit
`--apply` for mutation. The development option creates/validates an exact
loopback `offline-protocol-fixture` authorization rather than allowing an
arbitrary plain-HTTP endpoint. The browser additionally requires
`--allow-loopback-fixture`; a launcher development flag alone cannot opt the
browser into fixture evidence. No fixture result establishes public HTTPS
connectivity or a genuine provider/CLI turn.

## 5. Genuine coding CLI/ACP acceptance inputs still required

This browser/launcher work neither installs nor runs a coding CLI. Before a real
CLI claim is possible, the operator must choose and authorize a backend and
provide the backend-registry contract, not reuse the offline ACP protocol peer:

1. Real backend `id`, `name`, `version`, `protocol: acp`, supported `kinds`
   (`local` and/or `coder`) and compatible `policies`.
2. Actual absolute executable path, verified 64-hex `executable_sha256`, exact
   bounded `argv`, and an adapter that genuinely speaks the supported ACP
   transport. A non-ACP CLI needs its real compatible adapter, not a pretend peer.
3. Correct `bootstrap` executable/digest and any required pinned assets
   (`name`/`sha256`) for that backend. These binaries/assets must be present and
   approved in the intended fresh environment; no download is implied here.
4. Explicit dedicated ACP credential references/environment mapping, actual
   provider/model access, and permitted network destinations. Never forward
   Coder control-plane credentials or arbitrary process secrets into the CLI.
5. `offline_fixture: false`, an authorized binding/root and policy selection,
   real CLI version/digest/provider evidence, request/turn correlation and
   independently observed remote file edits plus immutable test execution.
6. Cleanup, cancellation/reconnect, cost limits and log/report redaction
   expectations approved before live execution.

A protocol fixture can test transport guards but cannot substitute for any of
these real inputs or count as genuine CLI acceptance. This handoff makes **no
claim that the above live checks ran**.

## 6. Isolated regressions only

```bash
node --test scripts/dev/fresh-model.test.mjs
python3 -B -m unittest discover -s scripts/dev -p 'test_fresh_browser.py' -v
```

These tests use synthetic temporary roots, fake keys, mocked Docker/RPC and
stdlib socket fixtures. They do not start a preview/browser/Docker service,
install or execute a real coding CLI, call a model endpoint, read existing
preview credentials/databases or access the protected GUI. Passing them proves
only the stated guardrails, not live deployment/model/CLI acceptance.
