# Docker Event Action

[![Dependabot Updates](https://github.com/echoCTF/docker-event-action/actions/workflows/dependabot/dependabot-updates/badge.svg)](https://github.com/echoCTF/docker-event-action/actions/workflows/dependabot/dependabot-updates)
[![CodeQL](https://github.com/echoCTF/docker-event-action/actions/workflows/github-code-scanning/codeql/badge.svg)](https://github.com/echoCTF/docker-event-action/actions/workflows/github-code-scanning/codeql)

Monitor Docker container events and perform automated actions when containers start. This daemon can run directly on your Docker host.

For each container that starts, the script:

* Inspects container metadata and labels.
* Handles "treasures" encoded in container labels (base64 → JSON) to perform file system operations.
* Moves or replaces files inside the container root filesystem. Symlinks are resolved against the container root, so they cannot reach files of the host.
* Applies firewall rules (`iptables`) inside the container namespace.
* Logs container information and optionally executes `ctables` for further network configuration.

The behavior is fully customizable via container labels, making it easy to extend for your own automation needs.

## Features

* File operations inside container (`mv` / `sed`).
* Dynamic firewall rule injection per container.
* Supports container metadata labels for structured actions.
* Logs to console and file (configurable with `DEBUG` and `LOG_FILE`).

## Quick Install

```bash
# Move project to /opt
mv docker-event-action/ /opt/
cd /opt/docker-event-action/

# Install Node.js
curl -fsSL https://deb.nodesource.com/setup_16.x | bash -
apt-get install -y nodejs

# Install ctables helper
install -o root -m 0555 ctables /usr/local/bin/ctables

# Install project dependencies
npm install

# Install and configure PM2 for daemon management
npm install -g pm2
pm2 startup
pm2 start /opt/docker-event-action/docker-events.js
```

## Usage

Containers can include special labels to trigger actions:

```text
dynamic_treasures=true
treasures_0=<base64_json>
player_id=123
team_id=abc
```

JSON in `treasures_*` can define:

```json
{
  "fs": {
    "mv": [{"src": "path/in/container", "dest": "new/path"}],
    "sed": [{"file": "file/path", "src": "old", "dest": "new"}]
  },
  "firewall": [
    {"chain": "INPUT", "action": "ACCEPT", "source": "1.2.3.4"}
  ]
}
```

Logs show container name, PID, applied file/firewall changes, and execution of `ctables`.

## Masked treasures

A treasure that is stored masked in the image (the player has to unmask the flag) cannot be replaced with a plain `sed`, because the static code is not in the file as is. For these treasures the image carries a spec file, and the application applies the mask itself.

The spec file is `/usr/local/lib/.masks.json` inside the container. It is written at image build time (by `autoregister.yml` of [echoCTF.RED](https://github.com/echoCTF/echoCTF.RED)) and holds one entry per masked treasure, without the flag codes:

```json
[
  {
    "file": "/var/www/html/ETSCTF.html",
    "form": "ETSCTF:%s",
    "mask": "xor",
    "key": "k3y",
    "src": "",
    "dst": "",
    "pad": "|"
  }
]
```

On every container start the application:

1. Reads the spec file and deletes it, for every container, with or without `dynamic_treasures`.
2. For each `fs.sed` entry, takes the spec entries whose `file` is equal to the `file` of the entry, builds the masked form of `src` (the static code) and of `dest` (the player code), and replaces the first with the second in the file.
3. Falls back to the plain `sed` replace when there is no spec entry for the file or the masked static flag is not in it.

`fs.mv` entries are not affected.

Supported `mask` values (implemented in `masks.js`, `form` is the flag form with `%s` for the code, default `ETSCTF_%s`):

1. `plain`: the form as is. Not written to the spec, it uses the plain `sed` replace.
2. `b64`: `b64:` and the base64 of the form.
3. `2b64`: `2b64:` and the base64 of the base64 of the form.
4. `hex`: `hex:` and the hex of the form.
5. `dec`: `dec:` and the ASCII codes of the form separated by commas.
6. `bin`: `bin:` and the ASCII codes of the form as 8 digit binary numbers.
7. `rev`: `rev:` and the form reversed.
8. `sub`: the form with each character of the code replaced by the character at the same position of `dst` (for the characters of `src`).
9. `xor`: `xor:` and the hex of the form bytes xored with the repeated `key` (default `k`).
10. `explode`: every character of the form on its own line.
11. `pad`: every character of the form followed by `pad` (default `|`).

`masks.js` has to produce the same output as the mask expressions in `autoregister.yml`, otherwise the masked static flag is not found in the file.
