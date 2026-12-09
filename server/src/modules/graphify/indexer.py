"""Build a symbol-only index of the deployed Ágora server. Run by the timer."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

root = Path("/data/agora")
store = Path("/data/agora-graphify")
target = store / "symbols.json"

with tempfile.TemporaryDirectory(dir=store) as tmp:
    work = Path(tmp)
    digest = hashlib.sha256()
    for path in sorted((root / "server/src").rglob("*.ts")):
        if path.resolve() != path or not path.is_file():
            continue
        rel = path.relative_to(root)
        data = path.read_bytes()
        digest.update(str(rel).encode() + b"\0" + hashlib.sha256(data).digest())
        dest = work / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(data)
    version = digest.hexdigest()
    if target.exists() and json.loads(target.read_text())["version"] == version:
        raise SystemExit(0)
    subprocess.run([str(store / "venv/bin/graphify"), "update", "server", "--no-cluster"],
                   cwd=work, check=True, timeout=600,
                   env={**os.environ, "GRAPHIFY_MAX_WORKERS": "1"})
    graph = json.loads((work / "server/graphify-out/graph.json").read_text())
    nodes = {}
    for node in graph["nodes"]:
        file = node.get("source_file", "")
        if file.startswith("src/"):
            file = "server/" + file
        if file.startswith("server/src/") and file.endswith(".ts") and (work / file).is_file():
            nodes[node["id"]] = dict(label=node["label"], file=file,
                                     line=node.get("source_location", ""), links=[])
    for edge in graph["links"]:
        a, b = nodes.get(edge["source"]), nodes.get(edge["target"])
        if a and b and edge.get("relation") == "calls":
            for source, other, relation in [(a,b,"llama a"), (b,a,"llamado por")]:
                link = f"{relation} {other['label']} ({other['file']}:{other['line']})"
                if len(source["links"]) < 8 and link not in source["links"]:
                    source["links"].append(link)
    if not nodes:
        raise RuntimeError("Graphify no extrajo símbolos del servidor")
    pending = work / "symbols.json"
    pending.write_text(json.dumps(dict(version=version, nodes=list(nodes.values())),ensure_ascii=False))
    os.replace(pending, target)
