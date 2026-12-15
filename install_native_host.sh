#!/bin/sh
set -eu

HOST_NAME="com.xiaoyuzhou.desktop"
DEFAULT_EXTENSION_ID="jgcegnegoifbcokpipkogolkmodkcceb"
EXTENSION_ID="${1:-$DEFAULT_EXTENSION_ID}"
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
SOURCE_HOST_SCRIPT="$SCRIPT_DIR/native_host.py"
SOURCE_LOCAL_WORKER="$SCRIPT_DIR/local_asr_worker.py"
INSTALL_DIR="$HOME/Library/Application Support/Xiaoyuzhou Desktop Native Host"
HOST_SCRIPT="$INSTALL_DIR/native_host.py"
LOCAL_WORKER="$INSTALL_DIR/local_asr_worker.py"
HOST_LAUNCHER="$INSTALL_DIR/native-host"
MANIFEST_DIR="$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts"
MANIFEST_PATH="$MANIFEST_DIR/$HOST_NAME.json"

case "$EXTENSION_ID" in
  *[!a-p]*|"")
    echo "无效的 Chrome 扩展 ID：$EXTENSION_ID" >&2
    exit 1
    ;;
esac

mkdir -p "$INSTALL_DIR"
cp "$SOURCE_HOST_SCRIPT" "$HOST_SCRIPT"
cp "$SCRIPT_DIR/processing_tools.py" "$INSTALL_DIR/processing_tools.py"
chmod +x "$HOST_SCRIPT"
if [ -f "$SOURCE_LOCAL_WORKER" ]; then
  cp "$SOURCE_LOCAL_WORKER" "$LOCAL_WORKER"
  chmod +x "$LOCAL_WORKER"
fi

cat > "$HOST_LAUNCHER" <<EOF
#!/bin/sh
exec /usr/bin/python3 -B "$HOST_SCRIPT"
EOF
chmod +x "$HOST_LAUNCHER"
mkdir -p "$MANIFEST_DIR"

/usr/bin/python3 - "$MANIFEST_PATH" "$HOST_LAUNCHER" "$DEFAULT_EXTENSION_ID" "$EXTENSION_ID" <<'PY'
import json
import re
import sys
from pathlib import Path

manifest_path, host_launcher, default_extension_id, extension_id = sys.argv[1:]
allowed_origins = {
    f"chrome-extension://{default_extension_id}/",
    f"chrome-extension://{extension_id}/",
}
path = Path(manifest_path)
if path.is_file():
    try:
        current = json.loads(path.read_text(encoding="utf-8"))
        allowed_origins.update(
            origin
            for origin in current.get("allowed_origins", [])
            if re.fullmatch(r"chrome-extension://[a-p]{32}/", str(origin))
        )
    except (OSError, ValueError, TypeError):
        pass
manifest = {
    "name": "com.xiaoyuzhou.desktop",
    "description": "Xiaoyuzhou Desktop local file and ASR helper",
    "path": host_launcher,
    "type": "stdio",
    "allowed_origins": sorted(allowed_origins),
}
with path.open("w", encoding="utf-8") as file:
    json.dump(manifest, file, ensure_ascii=False, indent=2)
    file.write("\n")
PY

echo "本地助手已安装：$MANIFEST_PATH"
echo "已加入扩展 ID：$EXTENSION_ID"
