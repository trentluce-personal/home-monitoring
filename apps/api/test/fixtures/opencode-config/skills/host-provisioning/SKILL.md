---
name: host-provisioning
description: Use when installing, re-imaging, or bootstrapping a home-lab host (Debian/Ubuntu) and setting up SSH access. Covers the USB-carried one-time bootstrap script workflow.
---

# Host provisioning

Standard flow for a new or re-imaged home-lab host. It avoids typing a long
setup sequence at the console and keeps setup repeatable. The owner confirmed
this workflow on 2026-12-02.

Provisioning is **physical and owner-attended**. The agent may prepare the
USB-carried bootstrap script and runbook, but cannot write the installer USB,
move it to the host, or run the console bootstrap. Do not claim the agent can
provision a host. After the host is online and reachable, verify it through the
Forge host tools (`forge_host_inventory`, `forge_host_status`,
`forge_host_logs`); request restarts with `forge_host_restart_request` (owner
approval).

## When to use

- Installing Debian on a new host or re-imaging an existing one.
- Setting up SSH access and baseline packages on a host with no remote access.
- Not for routine package updates or app deploys.

## Workflow

1. Write the Debian netinst image to a USB and install the OS: hostname, admin
   user, SSH server, standard utilities; no desktop. Use the host's runbook.
2. Power off, move the USB to the admin machine.
3. Reformat the USB as FAT32/exFAT with a recognizable label (for example
   `AGENTBOOT`). Reformatting destroys the installer; that is expected.
4. Write the bootstrap script and a one-time bootstrap public key to the USB:
   - `/workspace/application-workbench/projects/<repo>/<work>/scripts/bootstrap-<host>.sh`
     (Workbench fallback: `projects/<repo>/<work>/scripts/bootstrap-<host>.sh`)
   - `agent-host-authorized_keys` (public keys only; never private keys)
   - Ensure LF line endings. CRLF breaks the script on Debian.
   - The USB is for first access only. Durable host login and deploy keys are
     stored in the Forge (`infra/prod`); install them after bootstrap and
     remove the bootstrap key.
5. Move the USB to the new host, mount it, and run the script as root.
6. Reboot if the network changed, then verify SSH from the admin machine.
7. Remove the USB and the script's temporary copy when done.

## Run command

```bash
lsblk -o NAME,SIZE,FSTYPE,LABEL
sudo mkdir -p /mnt/usb
sudo mount -L AGENTBOOT /mnt/usb
sudo bash /mnt/usb/bootstrap-agent-host.sh
```

If the label differs, mount the device directly (`/dev/sdX1`). The script copies
itself to `/root/agent-host-bootstrap/` before making changes, so the USB can be
removed once it starts.

## Script expectations

- Idempotent; safe to re-run.
- Logs to `/var/log/agent-host-bootstrap.log`.
- Sets hostname, timezone, network, SSH key plus hardening, UFW, Docker,
  mise/Node, the service user, and the data directory.
- Never formats a data disk unless `FORMAT_DATA_DISK=1` and `DATA_DISK` are
  explicitly set.
- Never disables password SSH unless a valid public key was installed.
- Keeps the console as the recovery path and warns before network/SSH changes.

## Safety

- Reformatting the USB destroys the Debian installer.
- `dd` and `mkfs` target whole devices; confirm with `lsblk` first.
- Only public keys go on the USB. No passwords, private keys, or tokens.
- If the host is remote, keep a console session open until SSH is verified.

## Verification

After the host is online, use `forge_host_inventory` to confirm it is managed,
`forge_host_status` to check its units, and `forge_host_logs` for recent logs.
Use `forge_host_restart_request` only when a restart is needed; it is
owner-approved. If the Forge host tools are unavailable, fall back to the
read-only checks below from the admin machine.

From the admin machine:

```bash
ssh <admin>@<host> true
ssh -o PreferredAuthentications=password -o PubkeyAuthentication=no \
  -o BatchMode=yes <admin>@<host> true   # must fail
```

On the host: `hostnamectl`, `ip -brief addr`, `getent hosts deb.debian.org`,
`sudo docker run --rm hello-world`, `sudo ufw status verbose`.
