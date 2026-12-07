# Hugging Face model pack preparation

The models are published in four repositories, listed in
`scripts/model-components.json`:

| Repo (`--repo`) | Hub name | Components |
| --- | --- | --- |
| `legacy` | `autochart-models` | Fretformer v1, Fretformer 2, Fretformer 2 Inpaint, Fretformer 2 Lite |
| `audio` | `autochart-audio` | `melsplit-1`, `mel-80-1`, `md-beat-1`, `beat-this-ft4-1` |
| `f3` | `fretformer-3` | `f3-guitar-1`, `f3-bass-1`, `f3-drums-1` |
| `vocals` | `autochart-vocals` | `vocals-1.7b-1`, `vocals-0.6b-1`, `vocal-aligner-1` |

Each component is one folder named after its id; the version is part of the
id, so a changed file means a new component. Each repo's payload is generated
from the exact file lists of its components in `engine/catalog.json`. The
legacy repo is read from the app's models folder (`--source`, or
`AUTOCHART_MODELS_DIR`); the others from `engine/models-onnx` (or
`--source`). A payload includes the model card, licenses, large-file
attributes, and checksums. Preparation never publishes anything.

## Generate the catalog entries

The catalog entries of the newer components are generated, not hand-edited:
the script reads each component's `manifest.json` (graphs, device builds,
external `.data` files, tables, tokenizer), refuses a file in the folder that
no manifest references and any file over 2 GiB, and writes the files, sizes,
hashes, device tags, pack totals and generator requirements:

```bash
uv run scripts/prepare-huggingface.py --catalog
uv run scripts/prepare-huggingface.py --catalog --check   # fails if the catalog is out of date
```

After uploading a repo, pin it with `--catalog --revision audio=<commit sha>`
(one `--revision` per repo). A repo with no revision isn't downloadable.
`--hash-cache <file>` keeps hashes between runs.

## Prepare and audit

Install [uv](https://docs.astral.sh/uv/) for the isolated release-time Python
environment. This tooling uses ONNX's protobuf parser and checker to inspect
embedded graph metadata; Python is not an application runtime dependency.

Set `AUTOCHART_PUBLIC_DENY` locally to a comma-separated list of private names,
handles, hostnames, and other identifying strings. Do not put those values in
the model card or upload folder. The local OS username is included automatically.

```bash
uv run scripts/prepare-huggingface.py              # legacy repo
uv run scripts/prepare-huggingface.py --repo audio # or f3, vocals
```

The default upload folder is `release-onboarding/huggingface/<hub name>/`,
for example:

```text
release-onboarding/huggingface/autochart-models/
```

The script refuses to overwrite an existing folder. Use `--output` for a new
destination, or re-audit an existing payload:

```bash
uv run scripts/prepare-huggingface.py --verify-only
```

Every catalog file must match its pinned bytes. Development symlinks are
materialized as regular files. Unknown files, directories, symlinks, external
ONNX tensor data other than a graph's own listed `<graph>.onnx.data`,
unexpected NPZ contents, files over 2 GiB, and privacy findings fail the audit.
The ONNX checker's structural check passes graphs ONNX Runtime accepts but the
checker doesn't (nodes saved out of order, ONNX Runtime's own fused operators);
the report marks them. External `.data` files hold only tensor bytes and aren't
scanned for the configured identifiers (random weight bytes match a short term by chance); a language model's upstream
tokenizer files are checked for the configured identifiers but not against the
path and address patterns, which some of their word pieces resemble.
All ONNX string fields, including nested graph metadata and string attributes,
are checked. Numeric weights are preserved byte-for-byte. NPZ member names,
headers, archive comments, and metadata are inspected, and the arrays must have
the expected numeric-only layout.

The scan covers configured identifiers (UTF-8/UTF-16 bytes), local paths,
email addresses, IPv4/IPv6 literals, common credentials, private hostnames, and
unreviewed web URLs. It does not infer every possible personal identity or
inspect what a model might have learned. Review the model card as well.
Required upstream authors and institutional attribution remain intact.

A hash-bound audit report is written beside the upload folder, outside its
allowlist. It contains relative payload paths and checks, without private deny
values, local source paths, or machine details.

The synthetic regression probes exercise embedded metadata leaks, compressed
NPZ contents, external tensors, extra files, symlinks, and corrupted hashes:

```bash
uv run scripts/test-huggingface-privacy.py
```

## Create the Hub repository and upload

Use a public **model** repository named `autochart-models`, with gating disabled.
The model card supplies the Fretformer license tag and component-specific MIT
notices. Use a project-facing account/organization and review the publishing
account's public username, display name, profile, and affiliations: the Hub
exposes repository ownership and the authenticated commit author. An
organization alone does not hide the uploading account. Local file scanning
cannot anonymize that hosting identity.

After reviewing the staged payload and publishing identity:

```bash
hf auth login
hf auth whoami
hf upload PUBLIC_NAMESPACE/autochart-models \
  release-onboarding/huggingface/autochart-models . \
  --commit-message "Add Fretformer 2 ONNX model pack"
```

Upload only that folder. It contains no Git history or local audit logs.
The `hf` HTTP upload uses the authenticated Hub account, not the local Git
author configuration. The host can still see connection/account information;
this workflow is about keeping personal details out of the public payload.

## Pin and verify the public source

The current published pack and app default use:

```text
https://huggingface.co/Dvaro/autochart-models/resolve/8a88855d745f0b508f68ac606d7cbdac2878c87d
```

Run the clean-install generation smoke using the app's default:

```bash
npm run smoke:generate -- --wipe
```

For future packs, verify the new upload with `--asset-base-url` before changing
`DEFAULT_ASSET_BASE_URL` in `electron/assetInstaller.cjs`, then update the
installation/release documentation and run the release verification gates.
Model changes require new catalog hashes and a new pinned Hub revision. The
app never trusts a downloaded replacement catalog.
