#!/usr/bin/env python3
# /// script
# requires-python = ">=3.10"
# dependencies = ["onnx==1.22.0"]
# ///
"""Build or audit the exact public model payloads; never contacts the Hub.

Repos and components are listed in scripts/model-components.json. With
--catalog, the catalog entries of its components are generated from each
component's manifest.json (graphs, device builds, external .data files, tables,
tokenizer) and written into engine/catalog.json. --repo <name> stages (or with
--verify-only audits) one repo's upload folder from those pins."""

import argparse
import ast
import hashlib
import ipaddress
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import struct
import tempfile
from urllib.parse import urlsplit
import zipfile

import onnx
from google.protobuf.descriptor import FieldDescriptor

ROOT = Path(__file__).resolve().parents[1]
SPEC_PATH = ROOT / "scripts/model-components.json"
CATALOG_PATH = ROOT / "engine/catalog.json"
OUTPUT_ROOT = ROOT / "release-onboarding/huggingface"
DEFAULT_OUTPUT = OUTPUT_ROOT / "autochart-models"
# The component folders of the newer repos (the dev checkout's, by default).
DEFAULT_COMPONENT_SOURCE = ROOT / "engine/models-onnx"
LEGACY_REPO = "legacy"
# Larger responses are refused by the app's downloader (assetInstaller.cjs).
MAX_FILE_BYTES = 2 * 1024 * 1024 * 1024
# Devices a graph can name in deviceFiles; a file loaded on only some of them
# is tagged with those, so a browser fetches only what it will run.
KNOWN_DEVICES = ("cpu", "webgpu")
# Where the model folders are read from: the app's models folder on Linux, or
# AUTOCHART_MODELS_DIR / --source.
DEFAULT_SOURCE = Path(os.environ.get("AUTOCHART_MODELS_DIR") or Path.home() / ".local/share/autochart/models")
# Hugging Face counts a download when one of a few top-level files (config.json,
# meta.yaml, ...) is requested; the model folders have none. The app asks for
# this one once after each model download (electron/assetInstaller.cjs).
COUNT_FILE = "meta.yaml"
def count_text(name="autochart-models"):
    return ("# Autochart asks for this file once after each model download, so Hugging Face\n"
            "# counts it. The app doesn't use its contents.\n"
            f"name: {name}\n")


COUNT_TEXT = count_text()
ATTRIBUTES = ("*.onnx filter=lfs diff=lfs merge=lfs -text\n*.npz filter=lfs diff=lfs merge=lfs -text\n"
              "*.data filter=lfs diff=lfs merge=lfs -text\n")
ALLOWED_URLS = (
    "https://github.com/facebookresearch/demucs",
    "https://github.com/CPJKU/beat_this",
    "https://github.com/fosfrancesco/md_beat_this",
    "https://arxiv.org/abs/2608.04624",
    "https://huggingface.co/Qwen",
    "https://huggingface.co/Dvaro/autochart-audio/blob/main/LICENSE-MODELS.md",
    "https://huggingface.co/Dvaro/fretformer-3/blob/main/LICENSE-MODELS.md",
    "https://huggingface.co/Dvaro/autochart-vocals/blob/main/LICENSE-MODELS.md",
    "https://creativecommons.org/",
    "http://creativecommons.org/",
    "https://github.com/dvar0/autochart",
    "https://www.apache.org/licenses/",
    "http://www.apache.org/licenses/",
    "https://github.com/ZFTurbo/Music-Source-Separation-Training",
    "https://github.com/QwenLM/Qwen3-ASR",
)


def require(condition, message):
    if not condition:
        raise ValueError(message)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def deny_terms():
    # Keep personal identifiers in local environment variables, never in the payload.
    terms = os.environ.get("AUTOCHART_PUBLIC_DENY", "").split(",")
    terms += [os.environ.get("USER", ""), os.environ.get("USERNAME", ""), Path.home().name]
    return sorted({s.strip().casefold() for s in terms if len(s.strip()) >= 3
                   and s.strip().casefold() not in {"root", "user", "runner"}})


def audit_text(text, label, terms):
    require(not any(t in text.casefold() for t in terms), f"{label}: blocked identity")
    patterns = {
        "local path": r"(?i)/(?:home|users|mnt|media|tmp|private|root|workspace|workspaces|var|opt)/|(?<![a-z0-9])[a-z]:[\\/]|\\\\[a-z0-9_.-]+\\|~/",
        "email": r"[\w.+%-]+@[\w.-]+\.[a-zA-Z]{2,}",
        "credential": r"\b(?:hf_|ghp_|github_pat_|sk-)[A-Za-z0-9_-]{16,}|-----BEGIN (?:RSA |OPENSSH |EC )?PRIVATE KEY-----",
        "local host": r"(?i)\blocalhost\b|\b[a-z0-9-]+\.(?:local|lan|internal)\b",
        "validation metric": r"(?i)\bval(?:idation)?[ _-]?(?:beat|loss|f1|f-?score|acc(?:uracy)?)\b|\bF1?\s*=\s*\d?\.\d{2,}",
        # Our models go by their public names; how they were trained stays out.
        "training name": r"(?i)student",
    }
    for kind, pattern in patterns.items():
        require(not re.search(pattern, text), f"{label}: {kind}")
    for candidate in re.findall(r"(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?![\w.])|(?<![\w:])[0-9a-fA-F:]*:[0-9a-fA-F:]+(?:%[\w.-]+)?(?![\w:])", text):
        try:
            ipaddress.ip_address(candidate)
        except ValueError:
            continue
        raise ValueError(f"{label}: IP address")
    for url in re.findall(r"https?://[^\s<>\"')]+", text):
        if url.endswith("."):
            # A sentence's full stop after a bare host, not part of the URL.
            url = url[:-1]
        parsed = urlsplit(url)
        require(not parsed.username and not parsed.password and not parsed.query,
                f"{label}: URL credentials or query")
        require(any(url.startswith(prefix) if prefix.endswith("/") else
                    url == prefix or url.startswith(prefix + "/") or url.startswith(prefix + "#")
                    for prefix in ALLOWED_URLS),
                f"{label}: unreviewed URL")


def audit_identity_bytes(data, label, terms):
    lowered = data.lower()
    for encoding in ("utf-8", "utf-16-le", "utf-16-be"):
        require(not any(term.encode(encoding) in lowered for term in terms),
                f"{label}: blocked identity bytes")


def onnx_external_files(file):
    """The external data files an ONNX graph's tensors name (location keys)."""
    model = onnx.load(str(file), load_external_data=False)
    found = set()

    def walk(message):
        for field, value in message.ListFields():
            if field.type == FieldDescriptor.TYPE_MESSAGE:
                for item in (value if field.is_repeated else [value]):
                    walk(item)
        if isinstance(message, onnx.TensorProto) and message.data_location == onnx.TensorProto.EXTERNAL:
            location = {entry.key: entry.value for entry in message.external_data}.get("location", "")
            found.add(location)

    walk(model)
    return found


def audit_onnx(file, terms, allowed_external=frozenset()):
    """allowed_external: external data files the graph may use (its listed
    sibling `<name>.data`); any other external reference fails."""
    model = onnx.load(str(file), load_external_data=False)
    counts = {"textFields": 0, "tensorPayloads": 0}

    def walk(message):
        for field, value in message.ListFields():
            values = value if field.is_repeated else [value]
            for item in values:
                if field.type == FieldDescriptor.TYPE_MESSAGE:
                    walk(item)
                elif field.type == FieldDescriptor.TYPE_STRING:
                    audit_text(item, file.name, terms)
                    counts["textFields"] += 1
                elif field.type == FieldDescriptor.TYPE_BYTES:
                    if field.name == "raw_data":
                        counts["tensorPayloads"] += 1
                    else:
                        audit_text(item.decode("utf-8", errors="strict"), file.name, terms)
                        counts["textFields"] += 1
        if isinstance(message, onnx.TensorProto):
            if message.data_location == onnx.TensorProto.EXTERNAL or message.external_data:
                location = {entry.key: entry.value for entry in message.external_data}.get("location", "")
                require(location in allowed_external, f"{file.name}: external tensor data")
                counts["externalTensors"] = counts.get("externalTensors", 0) + 1

    walk(model)
    # Validate the graph without rewriting or re-exporting its bytes. A graph
    # with external data is checked by path, so its .data sibling is found
    # next to it (and looked at as a regular file there).
    try:
        onnx.checker.check_model(str(file) if counts.get("externalTensors") else model)
    except onnx.checker.ValidationError as error:
        # Two things ONNX Runtime accepts that the checker doesn't: nodes saved
        # out of order (it sorts a graph itself; a float16 pass appends its
        # casts) and its own fused operators (SimplifiedLayerNormalization,
        # MatMulNBits...). The checker stops at the first, so what it would
        # say after that isn't known; any other structural error fails.
        message = str(error)
        tolerated = {"must be topologically sorted": "unsortedNodes", "No Op registered for": "runtimeOnlyOps"}
        kind = next((v for k, v in tolerated.items() if k in message), None)
        require(kind is not None, f"{file.name}: {message}")
        counts[kind] = True
    return counts


NPY_DTYPES = {"<f4": 4, "<f2": 2, "<f8": 8, "<i8": 8, "<i4": 4, "<i2": 2, "|i1": 1, "|u1": 1, "|b1": 1}
NPZ_LAYOUTS = {
    # Fretformer 1/2 prefix tables: exactly five 8x512 float arrays.
    "prefix_tables.npz": {f"descriptor_embedding_{i}.npy" for i in range(5)},
}


def audit_npz(file, terms):
    """Numeric-only arrays: plain member names, NPY 1.0 headers with a numeric
    dtype, payloads exactly their shape's size, no archive metadata."""
    expected = NPZ_LAYOUTS.get(file.name)
    with zipfile.ZipFile(file) as archive:
        names = archive.namelist()
        require(len(set(names)) == len(names) == len(archive.infolist()) and names,
                f"{file.name}: unexpected or duplicate archive members")
        if expected is not None:
            require(set(names) == expected, f"{file.name}: unexpected or duplicate archive members")
        require(not archive.comment, f"{file.name}: archive comment")
        for entry in archive.infolist():
            require(re.fullmatch(r"[a-z0-9_]{1,64}\.npy", entry.filename) is not None,
                    f"{file.name}: unexpected or duplicate archive members")
            require(not entry.comment and not entry.extra, f"{file.name}: archive metadata")
            require(entry.date_time == (1980, 1, 1, 0, 0, 0), f"{file.name}: non-neutral archive timestamp")
            require(entry.file_size < 16 * 1024 * 1024, f"{file.name}: oversized member")
            data = archive.read(entry)
            audit_identity_bytes(data, file.name, terms)
            require(data[:8] == b"\x93NUMPY\x01\x00", f"{file.name}: unexpected NPY format")
            size = struct.unpack_from("<H", data, 8)[0]
            header = data[10:10 + size].decode("ascii")
            audit_text(header, file.name, terms)
            fields = ast.literal_eval(header)
            require(isinstance(fields, dict) and set(fields) == {"descr", "fortran_order", "shape"}
                    and fields["descr"] in NPY_DTYPES and fields["fortran_order"] is False
                    and isinstance(fields["shape"], tuple) and all(isinstance(d, int) and d >= 0 for d in fields["shape"]),
                    f"{file.name}: unexpected array header")
            if file.name == "prefix_tables.npz":
                require(fields == {"descr": "<f4", "fortran_order": False, "shape": (8, 512)},
                        f"{file.name}: unexpected array header")
            count = 1
            for d in fields["shape"]:
                count *= d
            require(len(data) == 10 + size + count * NPY_DTYPES[fields["descr"]], f"{file.name}: unexpected array payload")
    return {"numericArrays": len(names)}


def load_spec():
    return json.loads(SPEC_PATH.read_text())


def component_repo(component):
    return component.get("repo") or LEGACY_REPO


def closure(components, ids, key="requires"):
    """ids and everything they require, in install order (requirements first)."""
    order, seen = [], set()

    def visit(cid, path=()):
        require(cid in components, f"Unknown component {cid}")
        require(cid not in path, f"Component requirement cycle at {cid}")
        if cid in seen:
            return
        for dep in components[cid].get(key) or []:
            visit(dep, path + (cid,))
        seen.add(cid)
        order.append(cid)

    for cid in ids:
        visit(cid)
    return order


def check_catalog_path(entry):
    relative = PurePosixPath(entry["path"])
    require(not relative.is_absolute() and ".." not in relative.parts and "\\" not in entry["path"]
            and str(relative) == entry["path"] and len(relative.parts) >= 2, "Unsafe catalog path")
    require(entry["source"] in {"remote", "bundled-license"}, "Unexpected catalog source")
    return relative


def catalog_files(repo=LEGACY_REPO, catalog=None):
    """Every file pinned by the catalog components of one repo; a file shared
    by several components (license texts) appears once and must carry the
    same pin. Checks every pack's totals on the way."""
    catalog = catalog or json.loads(CATALOG_PATH.read_text())
    files = {}
    components = {c["id"]: c for c in catalog["components"]}
    for component in catalog["components"]:
        if component_repo(component) != repo:
            continue
        folders = set()
        for entry in component["files"]:
            relative = check_catalog_path(entry)
            if entry["source"] == "remote":
                folders.add(relative.parts[0])
                require(entry["size"] <= MAX_FILE_BYTES, f"{entry['path']}: over the 2 GiB per-file limit")
            else:
                require(relative.parts[0] == "licenses" and len(relative.parts) == 2, "Unexpected catalog directory")
            if entry["path"] in files:
                require(files[entry["path"]] == entry, "Conflicting pins for a shared catalog path")
            files[entry["path"]] = entry
        require(len(folders) == 1, "A component's model files must share one folder")
        if repo != LEGACY_REPO:
            require(folders == {component["id"]}, f"{component['id']}: files must sit in a folder named after it")
    for pack in catalog["packs"]:
        # A pack downloads each distinct file of its closure once.
        unique = {f["sha256"]: f["size"] for cid in closure(components, pack["components"])
                  for f in components[cid]["files"] if f["source"] == "remote"}
        require(pack["downloadBytes"] == sum(unique.values())
                and pack["downloadFileCount"] == len(unique), "Catalog totals mismatch")
    require(files, f"No catalog components in repo {repo}")
    return list(files.values())


def checksum_text(records):
    return "".join(f"{records[name]['sha256']}  {name}\n" for name in sorted(records))


def file_digest(file):
    hash_ = hashlib.sha256()
    size = 0
    with open(file, "rb") as handle:
        while chunk := handle.read(8 << 20):
            hash_.update(chunk)
            size += len(chunk)
    return {"size": size, "sha256": hash_.hexdigest()}


def audit_identity_file(file, label, terms):
    """audit_identity_bytes over a large file, in overlapping chunks."""
    overlap = max([len(t.encode("utf-16-le")) for t in terms] + [1])
    tail = b""
    with open(file, "rb") as handle:
        while chunk := handle.read(64 << 20):
            audit_identity_bytes(tail + chunk, label, terms)
            tail = chunk[-overlap:]


def audit_folder(folder, files, terms, count_name="autochart-models", root_files=()):
    require(folder.is_dir() and not folder.is_symlink(), "Payload must be a real directory")
    root_files = tuple(root_files)
    for name in root_files:
        require(PurePosixPath(name).as_posix() == name and "/" not in name and name not in ("", ".", ".."),
                f"Unsafe root file {name}")
    expected = {f["path"] for f in files} | {"README.md", ".gitattributes", "SHA256SUMS.txt", COUNT_FILE} | set(root_files)
    directories = {str(parent) for name in expected for parent in PurePosixPath(name).parents
                   if str(parent) != "."}
    actual = set()
    for file in folder.rglob("*"):
        name = file.relative_to(folder).as_posix()
        require(not file.is_symlink(), "Payload contains a symlink")
        if file.is_dir():
            require(name in directories, "Payload contains an unexpected directory")
        else:
            require(file.is_file(), "Payload contains a special file")
            actual.add(name)
    require(actual == expected, "Payload file allowlist mismatch")
    pins = {f["path"]: f for f in files}
    records = {}
    for name in sorted(expected):
        file = folder / name
        audit_text(name, "filename", terms)
        record = file_digest(file)
        require(record["size"] <= MAX_FILE_BYTES, f"{name}: over the 2 GiB per-file limit")
        if name in pins:
            require(record == {k: pins[name][k] for k in ("size", "sha256")}, f"{name}: catalog mismatch")
        if file.suffix != ".data":
            # An external .data file is only tensor payload (as an ONNX file's
            # raw_data): random bytes, where a short term turns up by chance
            # (about once per 300 MB for four letters). Its graph's text fields
            # are audited with the graph.
            audit_identity_file(file, name, terms)
        if name == COUNT_FILE:
            require(file.read_text("utf-8") == count_text(count_name), f"{name}: unexpected contents")
        if file.suffix == ".onnx":
            # A graph may keep its weights only in its own listed sibling.
            sibling = f"{file.name}.data"
            allowed = {sibling} if f"{name}.data" in expected else set()
            record.update(audit_onnx(file, terms, allowed))
        elif file.suffix == ".npz":
            record.update(audit_npz(file, terms))
        elif file.suffix == ".data":
            require(name[:-len(".data")] in expected and name.endswith(".onnx.data"),
                    f"{name}: external data without its graph")
        elif "tokenizer" in PurePosixPath(name).parts[1:-1]:
            # A language model's upstream vocabulary: 150k word pieces, some of
            # which look like paths, hosts or addresses. Checked for the deny
            # terms (above) and as UTF-8, not against the patterns.
            file.read_bytes().decode("utf-8", errors="strict")
            record["upstreamVocabulary"] = True
        else:
            audit_text(file.read_bytes().decode("utf-8", errors="strict"), name, terms)
        if name != "SHA256SUMS.txt":
            records[name] = record
    require((folder / "SHA256SUMS.txt").read_text() == checksum_text(records), "Checksum list mismatch")
    return {"status": "passed", "fileCount": len(expected), "files": records,
            "checks": ["exact-file-allowlist", "no-symlinks", "catalog-pins", "identity-bytes-utf8-utf16",
                       "onnx-all-text-fields", "onnx-structure", "onnx-external-data-siblings-only",
                       "npz-members-and-headers", "2gib-per-file",
                       "local-paths", "email-addresses", "ipv4-ipv6", "credentials", "reviewed-urls",
                       "training-names"],
            "scope": "Payload files and serialized metadata; excludes hosting account and commit identity."}


def prepare(output, files, terms, source_root, card=None, count_name="autochart-models", root_files=()):
    require(not output.exists() and not output.is_symlink(), "Output exists; use --verify-only or a new --output")
    output.parent.mkdir(parents=True, exist_ok=True)
    staging = Path(tempfile.mkdtemp(prefix=".model-pack-", dir=output.parent))
    try:
        for entry in files:
            source = (source_root if entry["source"] == "remote" else ROOT / "engine") / entry["path"]
            destination = staging / entry["path"]
            destination.parent.mkdir(parents=True, exist_ok=True)
            # Materialize symlinks, never copy them; check the bytes copied.
            shutil.copyfile(source, destination, follow_symlinks=True)
            require(file_digest(destination) == {"size": entry["size"], "sha256": entry["sha256"]},
                    f"{entry['path']}: source catalog mismatch")
        for name in root_files:
            # A repo's root files (LICENSE-MODELS.md, NOTICE) ship at the
            # upload root next to README.md.
            shutil.copyfile(ROOT / name, staging / name, follow_symlinks=True)
        (staging / "README.md").write_bytes((card or ROOT / "docs/huggingface-model-card.md").read_bytes())
        (staging / ".gitattributes").write_text(ATTRIBUTES)
        (staging / COUNT_FILE).write_text(count_text(count_name))
        records = {p.relative_to(staging).as_posix(): file_digest(p) for p in staging.rglob("*") if p.is_file()}
        (staging / "SHA256SUMS.txt").write_text(checksum_text(records))
        report = audit_folder(staging, files, terms, count_name, root_files)
        for p in staging.rglob("*"):
            p.chmod(0o755 if p.is_dir() else 0o644)
            os.utime(p, (315532800, 315532800))
        staging.chmod(0o755)
        staging.rename(output)
        return report
    finally:
        if staging.exists():
            shutil.rmtree(staging)


# ----- generated catalog entries -----

class HashCache:
    """sha256 of large files, kept between runs by path, size and mtime."""

    def __init__(self, path):
        self.path = path
        self.entries = {}
        if path and path.exists():
            self.entries = json.loads(path.read_text())

    def record(self, file):
        real = os.path.realpath(file)
        stat = os.stat(real)
        key = f"{real}:{stat.st_size}:{stat.st_mtime_ns}"
        if key not in self.entries:
            self.entries[key] = file_digest(real)
            if self.path:
                self.path.write_text(json.dumps(self.entries, indent=1))
        return dict(self.entries[key])


def manifest_files(folder, manifest):
    """Every file a component manifest makes the app read, relative to its
    folder, with the devices it is read on (None: every device)."""
    files = {"manifest.json": None}

    def add(name, devices=None):
        name = str(name or "").strip()
        if not name:
            return
        require(PurePosixPath(name).as_posix() == name and ".." not in PurePosixPath(name).parts
                and not PurePosixPath(name).is_absolute(), f"Unsafe manifest path {name}")
        if name in files:
            old = files[name]
            files[name] = None if old is None or devices is None else sorted(set(old) | set(devices))
        else:
            files[name] = None if devices is None else sorted(devices)

    for graph in (manifest.get("graphs") or {}).values():
        device_files = graph.get("deviceFiles") or {}
        require(set(device_files) <= set(KNOWN_DEVICES), f"Unknown device in deviceFiles: {sorted(device_files)}")
        chosen = {}
        for device in KNOWN_DEVICES:
            chosen.setdefault(device_files.get(device) or graph["file"], []).append(device)
        for name, devices in chosen.items():
            add(name, None if len(devices) == len(KNOWN_DEVICES) else devices)

    def walk_stage(value, key=""):
        if isinstance(value, dict):
            for k, v in value.items():
                if k == "file" and isinstance(v, str):
                    add(v)
                elif key == "tokenizer" or k == "tokenizer":
                    if isinstance(v, str):
                        add(v)
                    else:
                        walk_stage(v, "tokenizer")
                else:
                    walk_stage(v, k)
        elif isinstance(value, list):
            for item in value:
                walk_stage(item, key)

    walk_stage(manifest.get("stages") or {})
    # External tensor data each graph names.
    for name, devices in list(files.items()):
        if name.endswith(".onnx"):
            for location in onnx_external_files(folder / name):
                require(location == f"{PurePosixPath(name).name}.data",
                        f"{name}: external data must be its sibling {PurePosixPath(name).name}.data, not {location}")
                add(str(PurePosixPath(name).parent / location) if "/" in name else location, devices)
    return files


def folder_files(folder):
    out = set()
    for file in folder.rglob("*"):
        if file.is_dir() and not file.is_symlink():
            continue
        out.add(file.relative_to(folder).as_posix())
    return out


def license_entry(path, cache):
    record = cache.record(ROOT / "engine" / path)
    return {"path": path, "size": record["size"], "sha256": record["sha256"], "source": "bundled-license"}


def component_entry(spec, source, cache):
    cid = spec["id"]
    folder = source / cid
    require(folder.is_dir(), f"{cid}: no component folder in the source")
    manifest = json.loads((folder / "manifest.json").read_text())
    require(manifest.get("component") in (None, cid), f"{cid}: manifest names another component")
    wanted = manifest_files(folder, manifest)
    unreferenced = sorted(folder_files(folder) - set(wanted))
    require(not unreferenced, f"{cid}: files no manifest references: {', '.join(unreferenced)}")
    files = []
    for name in sorted(wanted):
        require((folder / name).is_file(), f"{cid}: {name} is missing")
        record = cache.record(folder / name)
        require(record["size"] <= MAX_FILE_BYTES, f"{cid}/{name}: over the 2 GiB per-file limit")
        entry = {"path": f"{cid}/{name}", "size": record["size"], "sha256": record["sha256"], "source": "remote"}
        if wanted[name] is not None:
            entry["devices"] = wanted[name]
        files.append(entry)
    files += [license_entry(path, cache) for path in spec["licenseFiles"]]
    declared = {
        "required": sorted(manifest.get("components") or []),
        "optional": sorted(manifest.get("optionalComponents") or []),
    }
    require(declared == {"required": sorted(spec.get("requires") or []), "optional": sorted(spec.get("optionalRequires") or [])},
            f"{cid}: manifest components differ from scripts/model-components.json")
    version = spec["version"]
    attribution = {
        "title": spec["title"],
        "creator": spec.get("creator") or "Autochart contributors",
        "source": f"Autochart engine catalog component {cid}, version {version}",
        "license": spec["license"],
    }
    if spec.get("licenseUri"):
        attribution["licenseUri"] = spec["licenseUri"]
    attribution["modified"] = (spec.get("modified")
                               or "Exported and adapted to Autochart's local ONNX Runtime graph/session format.")
    entry = {
        "id": cid,
        "repo": spec["repo"],
        "kind": spec["kind"],
        "label": spec["label"],
        "version": version,
        "channel": spec.get("channel", "stable"),
        "license": spec["license"],
        "source": "autochart",
        "attribution": attribution,
    }
    for key in ("generatorIds", "requires", "optionalRequires"):
        if spec.get(key):
            entry[key] = spec[key]
    entry["licenseNotice"] = f"engine/{spec['licenseFiles'][0]}"
    entry["licenseFiles"] = spec["licenseFiles"]
    entry["files"] = files
    return entry


def build_catalog(source, cache, revisions):
    """engine/catalog.json with the spec's components, packs and repos
    regenerated; the legacy components are kept as they are."""
    spec = load_spec()
    catalog = json.loads(CATALOG_PATH.read_text())
    legacy_ids = set(spec["legacyComponents"])
    generated_ids = {c["id"] for c in spec["components"]}
    kept = []
    for component in catalog["components"]:
        if component["id"] in generated_ids:
            continue
        require(component["id"] in legacy_ids, f"Catalog component {component['id']} is in no spec list")
        kept.append({**component, "repo": LEGACY_REPO} if "repo" not in component else component)
    components = kept + [component_entry(c, source, cache) for c in spec["components"]]
    by_id = {c["id"]: c for c in components}
    for component in components:
        closure(by_id, [component["id"]])
        for dep in component.get("optionalRequires") or []:
            require(dep in by_id, f"{component['id']}: unknown optional component {dep}")
    repos = {}
    old_repos = catalog.get("repos") or {}
    for name, repo in spec["repos"].items():
        revision = revisions.get(name, (old_repos.get(name) or {}).get("revision", ""))
        repos[name] = {"hub": repo["hub"], "revision": revision}
    generated_packs = []
    for pack in spec["packs"]:
        unique = {f["sha256"]: f["size"] for cid in closure(by_id, pack["components"])
                  for f in by_id[cid]["files"] if f["source"] == "remote"}
        entry = {k: v for k, v in pack.items() if k != "components"}
        entry.update({"downloadBytes": sum(unique.values()), "downloadFileCount": len(unique),
                      "components": pack["components"]})
        generated_packs.append(entry)
    pack_ids = {p["id"] for p in generated_packs}
    packs = [p for p in catalog["packs"] if p["id"] not in pack_ids] + generated_packs
    # Old generator IDs that pointed at a generated component (renamed with
    # it) are dropped; only the legacy components' mappings are kept.
    requirements = {key: value for key, value in (catalog.get("generatorRequirements") or {}).items()
                    if not set(value) & generated_ids}
    for component in spec["components"]:
        for generator_id in component.get("generatorIds") or []:
            requirements[generator_id] = [component["id"]]
    out = {}
    for key in ("schemaVersion", "updatedAt", "channel", "defaults"):
        out[key] = catalog[key]
    out["repos"] = repos
    out["components"] = components
    out["packs"] = packs
    for key, value in catalog.items():
        if key not in out and key != "generatorRequirements":
            out[key] = value
    out["generatorRequirements"] = requirements
    return out


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", default=LEGACY_REPO,
                        help="which repo to stage or audit (scripts/model-components.json; default: legacy)")
    parser.add_argument("--output", type=Path, help="upload folder (default: release-onboarding/huggingface/<repo name>)")
    parser.add_argument("--verify-only", action="store_true")
    parser.add_argument("--source", type=Path,
                        help="folder holding the component folders (default: the app's models folder for the legacy "
                             "repo, engine/models-onnx for the others)")
    parser.add_argument("--catalog", action="store_true",
                        help="generate the spec's catalog entries from their component folders into engine/catalog.json")
    parser.add_argument("--check", action="store_true", help="with --catalog: fail if engine/catalog.json would change")
    parser.add_argument("--revision", action="append", default=[], metavar="REPO=SHA",
                        help="with --catalog: pin a repo's published revision")
    parser.add_argument("--hash-cache", type=Path, help="file to keep sha256 results in between runs")
    args = parser.parse_args()
    spec = load_spec()
    require(args.repo in spec["repos"], f"Unknown repo {args.repo}")
    cache = HashCache(args.hash_cache)

    if args.catalog:
        revisions = dict(item.split("=", 1) for item in args.revision)
        require(set(revisions) <= set(spec["repos"]), "Unknown repo in --revision")
        catalog = build_catalog(args.source or DEFAULT_COMPONENT_SOURCE, cache, revisions)
        for name in spec["repos"]:
            if any(component_repo(c) == name for c in catalog["components"]):
                catalog_files(name, catalog)
        text = json.dumps(catalog, indent=2, ensure_ascii=False) + "\n"
        terms = deny_terms()
        audit_text(text, "engine/catalog.json", terms)
        if args.check:
            require(CATALOG_PATH.read_text() == text, "engine/catalog.json is out of date; run with --catalog")
            print("PASS: engine/catalog.json matches the component folders.")
            return
        CATALOG_PATH.write_text(text)
        generated = [c for c in catalog["components"] if c["id"] in {s["id"] for s in spec["components"]}]
        print(f"Wrote engine/catalog.json: {len(generated)} generated components, "
              f"{sum(len(c['files']) for c in generated)} files.")
        return

    repo = spec["repos"][args.repo]
    root_files = tuple(repo.get("rootFiles") or ())
    files = catalog_files(args.repo)
    terms = deny_terms()
    require(bool(os.environ.get("AUTOCHART_PUBLIC_DENY", "").strip()),
            "Set AUTOCHART_PUBLIC_DENY to a comma-separated list of private names/handles")
    output = args.output or OUTPUT_ROOT / repo["name"]
    source = args.source or (DEFAULT_SOURCE if args.repo == LEGACY_REPO else DEFAULT_COMPONENT_SOURCE)
    card = ROOT / repo["card"]
    if args.verify_only:
        report = audit_folder(output, files, terms, repo["name"], root_files)
    else:
        report = prepare(output, files, terms, source, card, repo["name"], root_files)
    # Keep the local audit report outside the upload directory; never include source paths or deny values.
    (output.parent / f"{output.name}-privacy-report.json").write_text(json.dumps(report, indent=2) + "\n")
    print(f"PASS: {report['fileCount']} upload files; catalog integrity and privacy audit passed.")


if __name__ == "__main__":
    main()
