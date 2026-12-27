"""Create a dedicated Grafana Editor token without printing credentials."""
import base64
import json
import os
from pathlib import Path
import urllib.request


CONFIG = Path("/etc/x99-observability")
TOKEN = CONFIG / "grafana-annotation-token"
ACCOUNT = "x99-release-annotations"
BASE = "http://127.0.0.1:13000"


def request(path, credential, data=None):
    body = json.dumps(data).encode("utf8") if data is not None else None
    req = urllib.request.Request(
        BASE + path, data=body,
        headers={"Authorization": credential, "Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=6) as response:
        return json.load(response)


def main():
    if os.getuid() != 0:
        raise PermissionError("Run on X99 as root")
    os.umask(0o077)
    if TOKEN.is_file():
        credential = "Bearer " + TOKEN.read_text().strip()
        request("/api/annotations?tags=x99-release&limit=1", credential)
        print("Existing annotation token accepted")
        return

    basic = "admin:" + (CONFIG / "grafana-admin").read_text().strip()
    credential = "Basic " + base64.b64encode(basic.encode()).decode()
    accounts = request("/api/serviceaccounts/search?query=" + ACCOUNT, credential)["serviceAccounts"]
    matches = [account for account in accounts if account["name"] == ACCOUNT]
    if matches:
        account = matches[0]
        if account["role"] != "Editor" or account["isDisabled"]:
            raise ValueError("Unexpected Grafana service account role")
    else:
        account = request("/api/serviceaccounts", credential, {"name": ACCOUNT, "role": "Editor", "isDisabled": False})
    token = request(f"/api/serviceaccounts/{account['id']}/tokens", credential, {"name": ACCOUNT, "secondsToLive": 0})
    with TOKEN.open("x") as file:
        file.write(token["key"] + "\n")
    print("Grafana annotation token provisioned")


if __name__ == "__main__":
    main()
