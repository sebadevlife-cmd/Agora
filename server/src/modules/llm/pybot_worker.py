"""Pybot ya cargado: una línea JSON de entrada, una de salida. La memoria no se comparte entre turnos."""
import json
import sys

from bot import runtime


def reply(text: str) -> str:
    try:
        result = runtime.turn(text, {})
        line = " ".join(str(result.get("reply") or "").split())
    except Exception:
        line = ""
    return line or "No pude armar una respuesta."


def main() -> None:
    for raw in sys.stdin:
        raw = raw.strip()
        if not raw:
            continue
        try:
            message = json.loads(raw)
            text = str(message.get("text") or "")
        except Exception:
            text = raw
        sys.stdout.write(json.dumps({"text": reply(text)}, ensure_ascii=False) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
